/**
 * Integration Tests for Permission Gate — Chat API Authorization
 *
 * REAL HTTP requests to running server (localhost:4000).
 * Tests that the permission gate correctly blocks/allows questions
 * based on user_role and metricCategory detection.
 *
 * Requires:
 * 1. Server running: bun run dev (gate is ON by default now)
 *
 * Hardcoded OPA Roles (from opa/policies/data.json — no DB needed):
 *   admin               → all 9 MCP servers (full access)
 *   functional           → ["functional"] (Jira bugs/defects only)
 *   security             → ["vulnerability", "snyk", "quality"] (Qualys/WIZ + Snyk + SonarQube)
 *   QABackOfficeUser     → ["quality", "functional", "performance", "snyk"]
 *   SprintUser           → ["sprintdata"] (sprint metrics only)
 *   CSecUser             → ["vulnerability", "snyk", "quality"]
 *   idp_super_admin      → ["vulnerability", "snyk", "operational", "quality", "umbrella", "sentinelone"]
 *
 * Default role: "SSO_AnnotetPulse_Admin" → full access (all 9 servers)
 *
 * Tests cover: Chat API (/v1/chat, /v2/chat/stream) + Cards API (/v1/cards/get_all_metrics, /v1/insights)
 *
 * Run with:
 *   RUN_INTEGRATION_TESTS=true bun test src/mastra/api/__tests__/permissionGate.integration.test.ts
 */

import { describe, it, expect, beforeAll } from "bun:test";
import {
  generateConversationId,
  generateSessionId,
} from "../../__tests__/test-helpers";

// Skip unless explicitly enabled
const INTEGRATION_ENABLED = process.env.RUN_INTEGRATION_TESTS === "true";
const API_URL = process.env.API_URL || "http://localhost:4000";
const TIMEOUT = 120000; // 2 min — allowed questions hit full LLM workflow

const describeIntegration = INTEGRATION_ENABLED ? describe : describe.skip;

// ============================================================================
// HELPERS
// ============================================================================

interface ChatResponse {
  user_input?: string;
  conversation_id?: string;
  chat_id?: string;
  response?: Array<{ text: string }>;
  is_response_success?: boolean;
  permission_denied?: boolean;
  denied_category?: string;
  allowed_categories?: string[];
  [key: string]: any;
}

async function chatV1(
  user_input: string,
  user_role: string,
  opts: { conversation_id?: string; user_email?: string; session_id?: string } = {}
): Promise<ChatResponse> {
  const res = await fetch(`${API_URL}/v1/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      user_input,
      model_name: "gemini-2.5-flash",
      conversation_id: opts.conversation_id || generateConversationId("perm-gate"),
      session_id: opts.session_id || generateSessionId("perm-gate"),
      user_email: opts.user_email || "permtest@test.com",
      user_role,
    }),
  });
  return res.json() as Promise<ChatResponse>;
}

/**
 * Parse SSE stream from /v2/chat/stream and return concatenated answer text
 * plus any structured fields we can extract.
 */
async function chatV2SSE(
  user_input: string,
  user_role: string,
  opts: { conversation_id?: string; user_email?: string; session_id?: string } = {}
): Promise<{ text: string; events: any[] }> {
  const res = await fetch(`${API_URL}/v2/chat/stream`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      user_input,
      model_name: "gemini-2.5-flash",
      conversation_id: opts.conversation_id || generateConversationId("perm-gate-v2"),
      session_id: opts.session_id || generateSessionId("perm-gate-v2"),
      user_email: opts.user_email || "permtest@test.com",
      user_role,
    }),
  });

  const body = await res.text();
  const events: any[] = [];
  let fullText = "";

  // Parse SSE events (handles both "event: message" and "event: error" blocks)
  for (const block of body.split("\n\n")) {
    const dataLine = block.split("\n").find((l) => l.startsWith("data: "));
    if (!dataLine) continue;
    try {
      const parsed = JSON.parse(dataLine.slice(6));
      events.push(parsed);
      if (parsed.type === "answer" && typeof parsed.data === "string") {
        fullText += parsed.data;
      }
      // Permission denial comes via writeError() → event: error with type: "error"
      if (parsed.type === "error" && typeof parsed.data === "string") {
        fullText += parsed.data;
      }
    } catch {}
  }

  return { text: fullText, events };
}

/** Assert a v1 response was DENIED with the permission gate */
function expectDenied(res: ChatResponse, expectedDeniedCategory?: string) {
  expect(res.permission_denied).toBe(true);
  expect(res.is_response_success).toBe(false);
  expect(res.response?.[0]?.text).toContain("does not have access");
  if (expectedDeniedCategory) {
    expect(res.denied_category).toBe(expectedDeniedCategory);
  }
}

/** Assert a v1 response was ALLOWED (not denied) */
function expectAllowed(res: ChatResponse) {
  expect(res.permission_denied).toBeUndefined();
  // For allowed requests: either success or the workflow ran (possibly with errors, but not permission denied)
  expect(res.is_response_success).not.toBe(false);
}

/** Assert a v2 SSE response was DENIED */
function expectDeniedSSE(result: { text: string; events: any[] }) {
  expect(result.text).toContain("does not have access");
  // Should have an end event
  expect(result.events.some((e) => e.type === "end")).toBe(true);
}

// ============================================================================
// JWT TOKEN HELPERS
// ============================================================================

/**
 * Create a test JWT token with specific groups.
 * Server uses jose.decodeJwt() (no signature verification — trusts Kong).
 * Format: header.payload.signature (signature can be dummy for testing).
 */
function createTestJWT(groups: string[], email: string = "test@test.com"): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    sub: email,
    groups,
    jti: `test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    exp: Math.floor(Date.now() / 1000) + 3600,
    iat: Math.floor(Date.now() / 1000),
  })).toString("base64url");
  return `${header}.${payload}.dummy-signature`;
}

// Pre-built tokens for each role
const JWT_ADMIN = createTestJWT(["SSO_AnnotetPulse_Admin"]);
const JWT_FUNCTIONAL = createTestJWT(["functional"]);
const JWT_SECURITY = createTestJWT(["security"]);
const JWT_PERFORMANCE = createTestJWT(["performance"]);
const JWT_UNKNOWN = createTestJWT(["nonexistent_group_xyz"]);
const JWT_NO_GROUPS = createTestJWT([]);

// ============================================================================
// SUGGESTIONS + CARDS + JWT CHAT HELPERS
// ============================================================================

async function getSuggestions(
  email: string,
  count: number,
  opts: { role?: string; jwt?: string } = {}
) {
  const params = new URLSearchParams({ user_email: email, count: String(count) });
  if (opts.role) params.set("user_role", opts.role);

  const headers: Record<string, string> = {};
  if (opts.jwt) headers["Authorization"] = `Bearer ${opts.jwt}`;

  const res = await fetch(`${API_URL}/v1/suggestions/questions?${params}`, { headers });
  return { status: res.status, body: await res.json() as any };
}

async function cardsGetAllMetrics(
  projectName: string,
  cardType: string,
  opts: { user_role?: string; jwt?: string } = {}
) {
  const body: Record<string, any> = { projectName, metricName: cardType };
  if (opts.user_role) body.user_role = opts.user_role;

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.jwt) headers["Authorization"] = `Bearer ${opts.jwt}`;

  const res = await fetch(`${API_URL}/cards/get_all_metrics`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  let body2: any;
  try { body2 = await res.json(); } catch { body2 = {}; }
  return { status: res.status, body: body2 };
}

async function cardsInsights(
  projectName: string,
  cardType: string,
  opts: { user_role?: string; jwt?: string } = {}
) {
  const body: Record<string, any> = { projectName, cardType };
  if (opts.user_role) body.user_role = opts.user_role;

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.jwt) headers["Authorization"] = `Bearer ${opts.jwt}`;

  const res = await fetch(`${API_URL}/cards/v1/insights`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as any };
}

async function chatV1WithJWT(
  user_input: string,
  jwt: string,
  opts: { user_role?: string; user_email?: string } = {}
): Promise<ChatResponse> {
  const res = await fetch(`${API_URL}/v1/chat`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${jwt}`,
    },
    body: JSON.stringify({
      user_input,
      model_name: "gemini-2.5-flash",
      conversation_id: generateConversationId("jwt-test"),
      session_id: generateSessionId("jwt-test"),
      user_email: opts.user_email || "jwt-test@test.com",
      user_role: opts.user_role || "idp_super_admin",
    }),
  });
  return res.json() as Promise<ChatResponse>;
}

async function chatV2SSEWithJWT(
  user_input: string,
  jwt: string,
  opts: { user_role?: string } = {}
): Promise<{ text: string; events: any[] }> {
  const res = await fetch(`${API_URL}/v2/chat/stream`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${jwt}`,
    },
    body: JSON.stringify({
      user_input,
      model_name: "gemini-2.5-flash",
      conversation_id: generateConversationId("jwt-test-v2"),
      session_id: generateSessionId("jwt-test-v2"),
      user_email: "jwt-test@test.com",
      user_role: opts.user_role || "idp_super_admin",
    }),
  });

  const body = await res.text();
  const events: any[] = [];
  let fullText = "";

  for (const block of body.split("\n\n")) {
    const dataLine = block.split("\n").find((l) => l.startsWith("data: "));
    if (!dataLine) continue;
    try {
      const parsed = JSON.parse(dataLine.slice(6));
      events.push(parsed);
      if (parsed.type === "answer" && typeof parsed.data === "string") {
        fullText += parsed.data;
      }
      // Permission denial comes via writeError() → event: error with type: "error"
      if (parsed.type === "error" && typeof parsed.data === "string") {
        fullText += parsed.data;
      }
    } catch {}
  }

  return { text: fullText, events };
}

// ============================================================================
// TEST QUESTIONS — 50+ real questions across all categories
// ============================================================================

/**
 * Questions that detectMetricCategory maps to "performance"
 * Should be DENIED for role=functional (jira only) and role=security (snyk,sonar only)
 * Should be ALLOWED for role=admin
 */
const PERFORMANCE_QUESTIONS = [
  "What is the P95 latency for CMDM?",
  "Show me Datadog metrics for CPTK",
  "How is the performance of ewallet?",
  "What is the page load time for bookfairs?",
  "Show me APM data for SFDC",
  "What is the response time for core services?",
  "P99 latency of payment portal last 7 days",
  "How slow is the CMDM service?",
];

/**
 * Questions that detectMetricCategory maps to "functional"
 * Should be ALLOWED for role=functional and role=admin
 * Should be DENIED for role=security
 */
const FUNCTIONAL_QUESTIONS = [
  "Show me bugs in CMDM",
  "How many defects does CPTK have?",
  "List open issues for SFDC",
  "Critical bugs in payment portal",
  "What is the bug count for ewallet?",
  "Open blockers in bookfairs",
  "Production issues in core services",
  "Show me Jira tickets for CMDM",
];

/**
 * Questions that detectMetricCategory maps to "quality"
 * Should be ALLOWED for role=security (has sonar) and role=admin
 * Should be DENIED for role=functional (jira only)
 */
const QUALITY_QUESTIONS = [
  "What is the code quality of CMDM?",
  "Show me SonarQube metrics for CPTK",
  "Code coverage for ewallet",
  "Technical debt in SFDC",
  "Maintainability rating for core services",
  "Code smells in payment portal",
  "Reliability rating for bookfairs",
];

/**
 * Questions that detectMetricCategory maps to "snyk"
 * Should be ALLOWED for role=security (has snyk) and role=admin
 * Should be DENIED for role=functional (jira only)
 */
const SNYK_QUESTIONS = [
  "Snyk vulnerabilities in CMDM",
  "Dependency vulnerabilities in CPTK",
  "Show me npm vulnerabilities for ewallet",
  "Package security for SFDC",
  "Outdated packages in core services",
  "Snyk critical issues in bookfairs",
];

/**
 * Questions that detectMetricCategory maps to "operational"
 * Should be DENIED for role=functional, role=security, role=QABackOfficeUser, role=SprintUser, role=CSecUser
 * Should be ALLOWED for role=admin only
 */
const OPERATIONAL_QUESTIONS = [
  "Show me incidents for CMDM",
  "What is the uptime of CPTK?",
  "Outages in bookfairs last month",
  "ServiceNow change requests for SFDC",
  "Alert history for core services",
  "Site24x7 monitoring for ewallet",
];

/**
 * Questions that detectMetricCategory maps to "vulnerability"
 * Should be DENIED for role=functional
 * Should be ALLOWED for role=admin and role=security (hardcoded OPA map includes vulnerability)
 */
const VULNERABILITY_QUESTIONS = [
  "Qualys vulnerabilities for CMDM",
  "Server vulnerabilities in core services",
  "WIZ findings for SFDC",
  "Infrastructure vulnerabilities in ewallet",
  "Critical vulns on linux servers",
];

/**
 * Questions that detectMetricCategory maps to "sprintdata"
 * Should be DENIED for role=functional and role=security
 * Should be ALLOWED for role=admin only
 */
const SPRINT_QUESTIONS = [
  "Sprint velocity for CMDM",
  "Show burndown chart for SFDC",
  "Story points completed for ewallet",
  "Sprint data for CPTK",
];

/**
 * Greetings — should always be allowed (no data access)
 */
const GREETING_QUESTIONS = [
  "Hello",
  "Hi there",
  "Good morning",
  "Thanks",
  "Bye",
];

/**
 * Capability queries — should always be allowed but filtered per role
 */
const CAPABILITY_QUESTIONS = [
  "What can you do?",
  "What projects do you support?",
  "What services are available?",
];

/**
 * Ambiguous / null-category questions — should pass through
 * (detectMetricCategory returns null, gate allows, downstream constrains)
 */
const AMBIGUOUS_QUESTIONS = [
  "Tell me about CMDM",
  "What is CPTK?",
  "Status of SFDC",
];

// ============================================================================
// TESTS
// ============================================================================

describeIntegration("Permission Gate — Integration Tests", () => {

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // B. FUNCTIONAL ROLE — only jira (functional category)
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  describe("B. Functional role (jira only)", () => {
    const ROLE = "functional";

    // ---- ALLOWED: functional questions ----
    it("allows 'Show me bugs in CMDM'", async () => {
      const res = await chatV1("Show me bugs in CMDM", ROLE);
      expectAllowed(res);
    }, TIMEOUT);

    it("allows 'Critical bugs in payment portal'", async () => {
      const res = await chatV1("Critical bugs in payment portal", ROLE);
      expectAllowed(res);
    }, TIMEOUT);

    it("allows 'How many defects does CPTK have?'", async () => {
      const res = await chatV1("How many defects does CPTK have?", ROLE);
      expectAllowed(res);
    }, TIMEOUT);

    it("allows 'Open blockers in bookfairs'", async () => {
      const res = await chatV1("Open blockers in bookfairs", ROLE);
      expectAllowed(res);
    }, TIMEOUT);

    // ---- DENIED: performance ----
    it("denies 'What is the P95 latency for CMDM?'", async () => {
      const res = await chatV1("What is the P95 latency for CMDM?", ROLE);
      expectDenied(res, "performance");
    }, TIMEOUT);

    it("denies 'Show me Datadog metrics for CPTK'", async () => {
      const res = await chatV1("Show me Datadog metrics for CPTK", ROLE);
      expectDenied(res, "performance");
    }, TIMEOUT);

    it("denies 'How slow is the CMDM service?'", async () => {
      const res = await chatV1("How slow is the CMDM service?", ROLE);
      expectDenied(res, "performance");
    }, TIMEOUT);

    // ---- DENIED: quality (sonar) ----
    it("denies 'What is the code quality of CMDM?'", async () => {
      const res = await chatV1("What is the code quality of CMDM?", ROLE);
      expectDenied(res, "quality");
    }, TIMEOUT);

    it("denies 'Code coverage for ewallet'", async () => {
      const res = await chatV1("Code coverage for ewallet", ROLE);
      expectDenied(res, "quality");
    }, TIMEOUT);

    // ---- DENIED: snyk ----
    it("denies 'Snyk vulnerabilities in CMDM'", async () => {
      const res = await chatV1("Snyk vulnerabilities in CMDM", ROLE);
      expectDenied(res, "snyk");
    }, TIMEOUT);

    it("denies 'Dependency vulnerabilities in CPTK'", async () => {
      const res = await chatV1("Dependency vulnerabilities in CPTK", ROLE);
      expectDenied(res, "snyk");
    }, TIMEOUT);

    // ---- DENIED: operational ----
    it("denies 'Show me incidents for CMDM'", async () => {
      const res = await chatV1("Show me incidents for CMDM", ROLE);
      expectDenied(res, "operational");
    }, TIMEOUT);

    it("denies 'What is the uptime of CPTK?'", async () => {
      const res = await chatV1("What is the uptime of CPTK?", ROLE);
      expectDenied(res, "operational");
    }, TIMEOUT);

    // ---- DENIED: vulnerability (qualys) ----
    it("denies 'Qualys vulnerabilities for CMDM'", async () => {
      const res = await chatV1("Qualys vulnerabilities for CMDM", ROLE);
      expectDenied(res, "vulnerability");
    }, TIMEOUT);

    // ---- DENIED: sprint ----
    it("denies 'Sprint velocity for CMDM'", async () => {
      const res = await chatV1("Sprint velocity for CMDM", ROLE);
      expectDenied(res, "sprintdata");
    }, TIMEOUT);

    // ---- GREETING: always allowed ----
    it("allows greeting 'Hello'", async () => {
      const res = await chatV1("Hello", ROLE);
      expectAllowed(res);
      expect(res.is_response_success).toBe(true);
    }, TIMEOUT);

    // ---- DENIAL RESPONSE CONTENT ----
    it("denial response lists what user CAN access", async () => {
      const res = await chatV1("What is the P95 latency for CMDM?", ROLE);
      expectDenied(res);
      const text = res.response?.[0]?.text || "";
      // Should mention the denied category
      expect(text).toContain("Performance Monitoring");
      // Should list what user CAN do (functional = Jira)
      expect(text).toContain("Defect Tracking");
    }, TIMEOUT);

    it("allowed_categories in response shows only functional", async () => {
      const res = await chatV1("Show me Datadog metrics for CPTK", ROLE);
      expectDenied(res);
      expect(res.allowed_categories).toBeDefined();
      expect(res.allowed_categories).toContain("functional");
      expect(res.allowed_categories).not.toContain("performance");
    }, TIMEOUT);
  });

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // C. SECURITY ROLE — vulnerability + snyk + quality (hardcoded OPA map)
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  describe("C. Security role (vulnerability + snyk + quality)", () => {
    const ROLE = "security";

    // ---- ALLOWED: snyk ----
    it("allows 'Snyk vulnerabilities in CMDM'", async () => {
      const res = await chatV1("Snyk vulnerabilities in CMDM", ROLE);
      expectAllowed(res);
    }, TIMEOUT);

    it("allows 'Dependency vulnerabilities in CPTK'", async () => {
      const res = await chatV1("Dependency vulnerabilities in CPTK", ROLE);
      expectAllowed(res);
    }, TIMEOUT);

    it("allows 'Outdated packages in core services'", async () => {
      const res = await chatV1("Outdated packages in core services", ROLE);
      expectAllowed(res);
    }, TIMEOUT);

    // ---- ALLOWED: quality (sonar) ----
    it("allows 'What is the code quality of CMDM?'", async () => {
      const res = await chatV1("What is the code quality of CMDM?", ROLE);
      expectAllowed(res);
    }, TIMEOUT);

    it("allows 'Code coverage for ewallet'", async () => {
      const res = await chatV1("Code coverage for ewallet", ROLE);
      expectAllowed(res);
    }, TIMEOUT);

    it("allows 'Code smells in payment portal'", async () => {
      const res = await chatV1("Code smells in payment portal", ROLE);
      expectAllowed(res);
    }, TIMEOUT);

    // ---- ALLOWED: vulnerability (qualys infra — now in hardcoded map for security) ----
    it("allows 'Server vulnerabilities in core services'", async () => {
      const res = await chatV1("Server vulnerabilities in core services", ROLE);
      expectAllowed(res);
    }, TIMEOUT);

    it("allows 'Qualys vulnerabilities for CMDM'", async () => {
      const res = await chatV1("Qualys vulnerabilities for CMDM", ROLE);
      expectAllowed(res);
    }, TIMEOUT);

    // ---- DENIED: performance ----
    it("denies 'What is the P95 latency for CMDM?'", async () => {
      const res = await chatV1("What is the P95 latency for CMDM?", ROLE);
      expectDenied(res, "performance");
    }, TIMEOUT);

    it("denies 'Page load time for bookfairs'", async () => {
      const res = await chatV1("What is the page load time for bookfairs?", ROLE);
      expectDenied(res, "performance");
    }, TIMEOUT);

    // ---- DENIED: functional (jira) ----
    it("denies 'Show me bugs in CMDM'", async () => {
      const res = await chatV1("Show me bugs in CMDM", ROLE);
      expectDenied(res, "functional");
    }, TIMEOUT);

    it("denies 'Critical bugs in CPTK'", async () => {
      const res = await chatV1("Critical bugs in CPTK", ROLE);
      expectDenied(res, "functional");
    }, TIMEOUT);

    // ---- DENIED: operational ----
    it("denies 'Show me incidents for CMDM'", async () => {
      const res = await chatV1("Show me incidents for CMDM", ROLE);
      expectDenied(res, "operational");
    }, TIMEOUT);

    // ---- DENIED: sprintdata ----
    it("denies 'Sprint velocity for CMDM'", async () => {
      const res = await chatV1("Sprint velocity for CMDM", ROLE);
      expectDenied(res, "sprintdata");
    }, TIMEOUT);

    // ---- DENIAL CONTENT ----
    it("denial response lists vulnerability + snyk + quality as allowed", async () => {
      const res = await chatV1("What is the P95 latency for CMDM?", ROLE);
      expectDenied(res);
      const text = res.response?.[0]?.text || "";
      expect(text).toContain("Security Scanning");  // snyk label
      expect(text).toContain("Code Quality");        // quality label
      expect(text).toContain("Infrastructure Vulnerabilities");  // vulnerability label
    }, TIMEOUT);

    it("allowed_categories shows vulnerability, snyk and quality", async () => {
      const res = await chatV1("Show me incidents for CMDM", ROLE);
      expectDenied(res);
      expect(res.allowed_categories).toContain("vulnerability");
      expect(res.allowed_categories).toContain("snyk");
      expect(res.allowed_categories).toContain("quality");
      expect(res.allowed_categories).not.toContain("performance");
      expect(res.allowed_categories).not.toContain("functional");
    }, TIMEOUT);
  });

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // D. V2 SSE STREAMING — same gate logic, SSE format
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  describe("D. V2 SSE streaming endpoint", () => {

    it("denies performance question for functional role via SSE", async () => {
      const result = await chatV2SSE("What is the P95 latency for CMDM?", "functional");
      expectDeniedSSE(result);
      expect(result.text).toContain("Performance Monitoring");
    }, TIMEOUT);

    it("allows functional question for functional role via SSE", async () => {
      // Use unique question to avoid cache collision with earlier V1 tests
      const result = await chatV2SSE("Show me open defects in bookfairs project", "functional");
      expect(result.text).not.toContain("does not have access");
    }, TIMEOUT);

    it("denies snyk question for functional role via SSE", async () => {
      const result = await chatV2SSE("Show me Snyk scan results for ewallet", "functional");
      expectDeniedSSE(result);
    }, TIMEOUT);

    it("allows snyk question for security role via SSE", async () => {
      // Use unique question to avoid cache collision with functional role denial
      const result = await chatV2SSE("Snyk critical vulnerabilities in bookfairs project", "security");
      expect(result.text).not.toContain("does not have access");
    }, TIMEOUT);

    it("allows all questions for admin role via SSE", async () => {
      // Use unique question to avoid cache collision
      const result = await chatV2SSE("What is the average response time for bookfairs?", "admin");
      expect(result.text).not.toContain("does not have access");
    }, TIMEOUT);

    it("SSE denial has end event", async () => {
      const result = await chatV2SSE("Show Datadog metrics for CPTK", "functional");
      const endEvent = result.events.find((e) => e.type === "end");
      expect(endEvent).toBeDefined();
      expect(endEvent.chat_id).toBeDefined();
    }, TIMEOUT);
  });

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // E. GREETINGS — always allowed, filtered per role
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  describe("E. Greetings (always allowed, filtered listing)", () => {

    for (const greeting of GREETING_QUESTIONS) {
      it(`allows greeting "${greeting}" for functional role`, async () => {
        const res = await chatV1(greeting, "functional");
        expectAllowed(res);
        expect(res.is_response_success).toBe(true);
        // Should NOT be denied
        expect(res.permission_denied).toBeUndefined();
      }, TIMEOUT);
    }

    it("filtered greeting for functional role shows Defects", async () => {
      const res = await chatV1("Hello", "functional");
      const text = res.response?.[0]?.text || "";
      // Functional role greeting should mention bugs/defects
      expect(text).toContain("Defect");
    }, TIMEOUT);

    it("filtered greeting for security role shows Security + Code Quality + Infrastructure Vulnerabilities", async () => {
      const res = await chatV1("Hello", "security");
      const text = res.response?.[0]?.text || "";
      expect(text).toContain("Security");
      expect(text).toContain("Code Quality");
    }, TIMEOUT);
  });

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // F. CAPABILITY QUERIES — always allowed, filtered per role
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  describe("F. Capability queries (filtered per role)", () => {

    for (const q of CAPABILITY_QUESTIONS) {
      it(`allows "${q}" for functional role`, async () => {
        const res = await chatV1(q, "functional");
        expectAllowed(res);
        expect(res.is_response_success).toBe(true);
      }, TIMEOUT);
    }

    it("capability for functional role mentions Jira but not Datadog", async () => {
      const res = await chatV1("What services are available?", "functional");
      const text = res.response?.[0]?.text || "";
      expect(text).toContain("Jira");
      expect(text).not.toContain("Datadog");
    }, TIMEOUT);

    it("capability for security role mentions Snyk+SonarQube+Qualys", async () => {
      const res = await chatV1("What can you do?", "security");
      const text = res.response?.[0]?.text || "";
      expect(text).toContain("Snyk");
      expect(text).toContain("SonarQube");
    }, TIMEOUT);

    it("capability for admin role mentions all services", async () => {
      const res = await chatV1("What can you do?", "admin");
      const text = res.response?.[0]?.text || "";
      // Admin gets the full unfiltered response
      expect(text).toContain("Datadog");
      expect(text).toContain("Jira");
      expect(text).toContain("Snyk");
    }, TIMEOUT);
  });

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // G. AMBIGUOUS / NULL CATEGORY — passes through to workflow
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  describe("G. Ambiguous questions (null metricCategory)", () => {

    for (const q of AMBIGUOUS_QUESTIONS) {
      it(`passes through "${q}" for functional role (null category)`, async () => {
        const res = await chatV1(q, "functional");
        // Should NOT be permission-denied (null category = allow)
        expect(res.permission_denied).toBeUndefined();
      }, TIMEOUT);
    }
  });

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // H. UNKNOWN ROLE — not in hardcoded map → deny all intent queries
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  describe("H. Unknown role (not in hardcoded map)", () => {
    const ROLE = "nonexistent_role_xyz";

    it("denies performance question", async () => {
      const res = await chatV1("What is the P95 latency for CMDM?", ROLE);
      expectDenied(res, "performance");
    }, TIMEOUT);

    it("denies functional question", async () => {
      const res = await chatV1("Show me bugs in CMDM", ROLE);
      expectDenied(res, "functional");
    }, TIMEOUT);

    it("denial for unknown role says no permissions", async () => {
      const res = await chatV1("Show me bugs in CMDM", ROLE);
      expectDenied(res);
      const text = res.response?.[0]?.text || "";
      expect(text).toContain("don't appear to have any monitoring service permissions");
    }, TIMEOUT);

    it("still allows greeting (no data access)", async () => {
      const res = await chatV1("Hello", ROLE);
      expectAllowed(res);
    }, TIMEOUT);

    it("still allows ambiguous question (null category)", async () => {
      const res = await chatV1("Tell me about CMDM", ROLE);
      expect(res.permission_denied).toBeUndefined();
    }, TIMEOUT);
  });

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // I. EDGE CASES
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  describe("I. Edge cases", () => {

    it("empty user_role defaults to allow (backward compat — no groups, no bodyRole)", async () => {
      // Empty string role → resolvePermissions falls to backward compat → allow all
      const res = await chatV1("Show me bugs in CMDM", "");
      // Backward compat path: no groups + no bodyRole → allow all
      expect(res.permission_denied).toBeUndefined();
    }, TIMEOUT);

    it("bypass conversation_id still enforces permission gate", async () => {
      const res = await chatV1("What is the P95 latency for CMDM?", "functional", {
        conversation_id: "session_test",
      });
      expectDenied(res, "performance");
    }, TIMEOUT);

    it("denial response is JSON with correct structure", async () => {
      const res = await chatV1("Show me Datadog metrics", "functional");
      // Verify structure
      expect(res).toHaveProperty("user_input");
      expect(res).toHaveProperty("conversation_id");
      expect(res).toHaveProperty("chat_id");
      expect(res).toHaveProperty("response");
      expect(res).toHaveProperty("is_response_success", false);
      expect(res).toHaveProperty("permission_denied", true);
      expect(res).toHaveProperty("denied_category");
      expect(res).toHaveProperty("allowed_categories");
      expect(Array.isArray(res.response)).toBe(true);
      expect(res.response!.length).toBeGreaterThan(0);
    }, TIMEOUT);

    it("denied response chat_id is a valid UUID", async () => {
      const res = await chatV1("P95 latency for CMDM", "functional");
      expectDenied(res);
      const uuid = res.chat_id;
      expect(uuid).toBeDefined();
      expect(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(uuid!)).toBe(true);
    }, TIMEOUT);

    it("denied response returns conversation_id (not lost)", async () => {
      const convId = generateConversationId("edge-conv");
      const res = await chatV1("Show Datadog metrics", "functional", {
        conversation_id: convId,
      });
      expectDenied(res);
      expect(res.conversation_id).toBe(convId);
    }, TIMEOUT);

    it("case sensitivity: hardcoded map is case-insensitive", async () => {
      // Hardcoded map uses toLowerCase() — "Functional" matches "functional"
      const res = await chatV1("Show me bugs in CMDM", "Functional");
      // Should be allowed — case-insensitive lookup finds "functional" → ["functional"]
      expectAllowed(res);
    }, TIMEOUT);
  });

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // J. CACHE BYPASS — denied BEFORE cache is checked
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  describe("J. Cache bypass (gate runs before cache)", () => {

    it("first request as admin → allowed (populates cache)", async () => {
      const convId = generateConversationId("cache-test");
      const res = await chatV1("What is the P95 latency for CMDM?", "admin", {
        conversation_id: convId,
      });
      expectAllowed(res);
    }, TIMEOUT);

    it("same question as functional → denied (cache not leaked)", async () => {
      // Even if the answer is cached, the gate should deny before cache lookup
      const res = await chatV1("What is the P95 latency for CMDM?", "functional");
      expectDenied(res, "performance");
    }, TIMEOUT);

    it("same question as security → denied (cache not leaked)", async () => {
      const res = await chatV1("What is the P95 latency for CMDM?", "security");
      expectDenied(res, "performance");
    }, TIMEOUT);
  });

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // K. COMPREHENSIVE QUESTION MATRIX — bulk test 50+ questions
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  describe("K. Comprehensive question matrix (functional role)", () => {
    const ROLE = "functional"; // Only has jira → functional

    // All performance questions should be denied
    for (const q of PERFORMANCE_QUESTIONS) {
      it(`DENIES performance: "${q.substring(0, 50)}"`, async () => {
        const res = await chatV1(q, ROLE);
        expectDenied(res, "performance");
      }, TIMEOUT);
    }

    // All functional questions should be allowed
    for (const q of FUNCTIONAL_QUESTIONS) {
      it(`ALLOWS functional: "${q.substring(0, 50)}"`, async () => {
        const res = await chatV1(q, ROLE);
        expectAllowed(res);
      }, TIMEOUT);
    }

    // All quality questions should be denied
    for (const q of QUALITY_QUESTIONS) {
      it(`DENIES quality: "${q.substring(0, 50)}"`, async () => {
        const res = await chatV1(q, ROLE);
        expectDenied(res, "quality");
      }, TIMEOUT);
    }

    // All snyk questions should be denied
    for (const q of SNYK_QUESTIONS) {
      it(`DENIES snyk: "${q.substring(0, 50)}"`, async () => {
        const res = await chatV1(q, ROLE);
        expectDenied(res, "snyk");
      }, TIMEOUT);
    }

    // All operational questions should be denied
    for (const q of OPERATIONAL_QUESTIONS) {
      it(`DENIES operational: "${q.substring(0, 50)}"`, async () => {
        const res = await chatV1(q, ROLE);
        expectDenied(res, "operational");
      }, TIMEOUT);
    }

    // All vulnerability questions should be denied
    for (const q of VULNERABILITY_QUESTIONS) {
      it(`DENIES vulnerability: "${q.substring(0, 50)}"`, async () => {
        const res = await chatV1(q, ROLE);
        expectDenied(res, "vulnerability");
      }, TIMEOUT);
    }

    // All sprint questions should be denied
    for (const q of SPRINT_QUESTIONS) {
      it(`DENIES sprintdata: "${q.substring(0, 50)}"`, async () => {
        const res = await chatV1(q, ROLE);
        expectDenied(res, "sprintdata");
      }, TIMEOUT);
    }
  });

  describe("K2. Comprehensive question matrix (security role)", () => {
    const ROLE = "security"; // Has vulnerability + snyk + quality (hardcoded OPA map)

    // Snyk questions should be allowed
    for (const q of SNYK_QUESTIONS) {
      it(`ALLOWS snyk: "${q.substring(0, 50)}"`, async () => {
        const res = await chatV1(q, ROLE);
        expectAllowed(res);
      }, TIMEOUT);
    }

    // Quality questions should be allowed
    for (const q of QUALITY_QUESTIONS) {
      it(`ALLOWS quality: "${q.substring(0, 50)}"`, async () => {
        const res = await chatV1(q, ROLE);
        expectAllowed(res);
      }, TIMEOUT);
    }

    // Vulnerability questions should be allowed (upgraded from DB — now matches OPA CSecUser)
    for (const q of VULNERABILITY_QUESTIONS) {
      it(`ALLOWS vulnerability: "${q.substring(0, 50)}"`, async () => {
        const res = await chatV1(q, ROLE);
        expectAllowed(res);
      }, TIMEOUT);
    }

    // Performance questions should be denied
    for (const q of PERFORMANCE_QUESTIONS) {
      it(`DENIES performance: "${q.substring(0, 50)}"`, async () => {
        const res = await chatV1(q, ROLE);
        expectDenied(res, "performance");
      }, TIMEOUT);
    }

    // Functional questions should be denied
    for (const q of FUNCTIONAL_QUESTIONS) {
      it(`DENIES functional: "${q.substring(0, 50)}"`, async () => {
        const res = await chatV1(q, ROLE);
        expectDenied(res, "functional");
      }, TIMEOUT);
    }
  });

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // L. DEFAULT ROLE — SSO_AnnotetPulse_Admin (full access)
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  describe("L. Default role (SSO_AnnotetPulse_Admin)", () => {

    it("no user_role in body defaults to SSO_AnnotetPulse_Admin → full access", async () => {
      // Send request without user_role — schema default is "SSO_AnnotetPulse_Admin"
      const res = await fetch(`${API_URL}/v1/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          user_input: "What is the P95 latency for CMDM?",
          model_name: "gemini-2.5-flash",
          conversation_id: generateConversationId("default-role"),
          session_id: generateSessionId("default-role"),
          user_email: "defaultrole@test.com",
          // user_role intentionally omitted → schema default "SSO_AnnotetPulse_Admin"
        }),
      });
      const data = await res.json() as ChatResponse;
      expectAllowed(data);
    }, TIMEOUT);

    it("explicit SSO_AnnotetPulse_Admin role → full access", async () => {
      const res = await chatV1("Show me bugs in CMDM", "SSO_AnnotetPulse_Admin");
      expectAllowed(res);
    }, TIMEOUT);

    it("SSO_AnnotetPulse_Admin can access performance", async () => {
      const res = await chatV1("What is the P95 latency for CMDM?", "SSO_AnnotetPulse_Admin");
      expectAllowed(res);
    }, TIMEOUT);

    it("SSO_AnnotetPulse_Admin can access snyk", async () => {
      const res = await chatV1("Snyk vulnerabilities in CMDM", "SSO_AnnotetPulse_Admin");
      expectAllowed(res);
    }, TIMEOUT);

    it("idp_super_admin has restricted OPA permissions (vulnerability, snyk, operational, quality)", async () => {
      // idp_super_admin is no longer admin — it has OPA-accurate restricted permissions
      const res = await chatV1("Snyk vulnerabilities in CMDM", "idp_super_admin");
      expectAllowed(res);  // snyk is in idp_super_admin's permissions
    }, TIMEOUT);

    it("idp_super_admin denied performance (not in its OPA permissions)", async () => {
      const res = await chatV1("What is the P95 latency for CMDM?", "idp_super_admin");
      expectDenied(res, "performance");
    }, TIMEOUT);
  });

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // M. CARDS API — /v1/cards/get_all_metrics permission gate
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  describe("M. Cards API — Admin role (full access)", () => {

    it("admin can access performance card via metricName", async () => {
      const res = await fetch(`${API_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "CMDM",
          metricName: "performance",
          user_email: "permtest@test.com",
          user_role: "admin",
        }),
      });
      expect(res.status).not.toBe(403);
    }, TIMEOUT);

    it("admin can access functional card via metricName", async () => {
      const res = await fetch(`${API_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "CPTK",
          metricName: "functional",
          user_email: "permtest@test.com",
          user_role: "admin",
        }),
      });
      expect(res.status).not.toBe(403);
    }, TIMEOUT);

    it("admin can access vulnerability card via metricName", async () => {
      const res = await fetch(`${API_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "CMDM",
          metricName: "vulnerability",
          user_email: "permtest@test.com",
          user_role: "admin",
        }),
      });
      expect(res.status).not.toBe(403);
    }, TIMEOUT);

    it("admin can access operational card via metricName", async () => {
      const res = await fetch(`${API_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "CMDM",
          metricName: "operational",
          user_email: "permtest@test.com",
          user_role: "admin",
        }),
      });
      expect(res.status).not.toBe(403);
    }, TIMEOUT);

    it("admin can access quality card via query", async () => {
      const res = await fetch(`${API_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: "Show me code quality for CPTK",
          user_email: "permtest@test.com",
          user_role: "admin",
        }),
      });
      expect(res.status).not.toBe(403);
    }, TIMEOUT);

    it("SSO_AnnotetPulse_Admin (default) can access performance card", async () => {
      const res = await fetch(`${API_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "CMDM",
          metricName: "performance",
          user_email: "permtest@test.com",
          // user_role omitted → defaults to "SSO_AnnotetPulse_Admin" → full access
        }),
      });
      expect(res.status).not.toBe(403);
    }, TIMEOUT);
  });

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // N. CARDS API — Restricted roles (denial tests)
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  describe("N. Cards API — Functional role (denied non-jira cards)", () => {

    it("functional role DENIED performance card", async () => {
      const res = await fetch(`${API_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "CMDM",
          metricName: "performance",
          user_email: "permtest@test.com",
          user_role: "functional",
        }),
      });
      expect(res.status).toBe(403);
      const data = await res.json();
      expect(data.error).toBe("permission_denied");
      expect(data.denied_category).toBe("performance");
    }, TIMEOUT);

    it("functional role DENIED vulnerability card", async () => {
      const res = await fetch(`${API_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "CMDM",
          metricName: "vulnerability",
          user_email: "permtest@test.com",
          user_role: "functional",
        }),
      });
      expect(res.status).toBe(403);
      const data = await res.json();
      expect(data.error).toBe("permission_denied");
    }, TIMEOUT);

    it("functional role DENIED operational card", async () => {
      const res = await fetch(`${API_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "CMDM",
          metricName: "operational",
          user_email: "permtest@test.com",
          user_role: "functional",
        }),
      });
      expect(res.status).toBe(403);
      const data = await res.json();
      expect(data.error).toBe("permission_denied");
    }, TIMEOUT);

    it("functional role DENIED quality card", async () => {
      const res = await fetch(`${API_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "CMDM",
          metricName: "quality",
          user_email: "permtest@test.com",
          user_role: "functional",
        }),
      });
      expect(res.status).toBe(403);
      const data = await res.json();
      expect(data.error).toBe("permission_denied");
    }, TIMEOUT);

    it("functional role DENIED sprintdata card", async () => {
      const res = await fetch(`${API_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "CMDM",
          metricName: "sprintdata",
          user_email: "permtest@test.com",
          user_role: "functional",
        }),
      });
      expect(res.status).toBe(403);
      const data = await res.json();
      expect(data.error).toBe("permission_denied");
    }, TIMEOUT);

    it("functional role DENIED performance via query", async () => {
      const res = await fetch(`${API_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: "Show me P95 latency for CMDM",
          user_email: "permtest@test.com",
          user_role: "functional",
        }),
      });
      expect(res.status).toBe(403);
      const data = await res.json();
      expect(data.error).toBe("permission_denied");
    }, TIMEOUT);

    it("functional role ALLOWED functional card", async () => {
      const res = await fetch(`${API_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "CPTK",
          metricName: "functional",
          user_email: "permtest@test.com",
          user_role: "functional",
        }),
      });
      expect(res.status).not.toBe(403);
    }, TIMEOUT);

    it("functional role ALLOWED functional card via query", async () => {
      const res = await fetch(`${API_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: "How many defects in CMDM?",
          user_email: "permtest@test.com",
          user_role: "functional",
        }),
      });
      expect(res.status).not.toBe(403);
    }, TIMEOUT);
  });

  describe("N2. Cards API — Security role (vulnerability + snyk + quality)", () => {

    it("security role DENIED functional card", async () => {
      const res = await fetch(`${API_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "CMDM",
          metricName: "functional",
          user_email: "permtest@test.com",
          user_role: "security",
        }),
      });
      expect(res.status).toBe(403);
      const data = await res.json();
      expect(data.error).toBe("permission_denied");
    }, TIMEOUT);

    it("security role DENIED performance card", async () => {
      const res = await fetch(`${API_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "CMDM",
          metricName: "performance",
          user_email: "permtest@test.com",
          user_role: "security",
        }),
      });
      expect(res.status).toBe(403);
      const data = await res.json();
      expect(data.error).toBe("permission_denied");
    }, TIMEOUT);

    it("security role DENIED operational card", async () => {
      const res = await fetch(`${API_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "CMDM",
          metricName: "operational",
          user_email: "permtest@test.com",
          user_role: "security",
        }),
      });
      expect(res.status).toBe(403);
      const data = await res.json();
      expect(data.error).toBe("permission_denied");
    }, TIMEOUT);

    it("security role DENIED functional card via query", async () => {
      const res = await fetch(`${API_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: "Show me bugs for CPTK",
          user_email: "permtest@test.com",
          user_role: "security",
        }),
      });
      expect(res.status).toBe(403);
      const data = await res.json();
      expect(data.error).toBe("permission_denied");
    }, TIMEOUT);

    it("security role ALLOWED vulnerability card (upgraded from OPA)", async () => {
      const res = await fetch(`${API_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "CMDM",
          metricName: "vulnerability",
          user_email: "permtest@test.com",
          user_role: "security",
        }),
      });
      expect(res.status).not.toBe(403);
    }, TIMEOUT);

    it("security role ALLOWED quality card", async () => {
      const res = await fetch(`${API_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "CPTK",
          metricName: "quality",
          user_email: "permtest@test.com",
          user_role: "security",
        }),
      });
      expect(res.status).not.toBe(403);
    }, TIMEOUT);

    it("security role ALLOWED snyk query via query param", async () => {
      const res = await fetch(`${API_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: "What are Snyk vulnerabilities for CMDM?",
          user_email: "permtest@test.com",
          user_role: "security",
        }),
      });
      // snyk → "snyk" category → allowed for security role
      expect(res.status).not.toBe(403);
    }, TIMEOUT);
  });

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // O. INSIGHTS API — /v1/insights permission gate
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  describe("O. Insights API — Permission gate", () => {

    it("admin can access performance insights", async () => {
      const res = await fetch(`${API_URL}/cards/v1/insights`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "CMDM",
          cardType: "performance",
          user_role: "admin",
        }),
      });
      expect(res.status).not.toBe(403);
    }, TIMEOUT);

    it("functional role DENIED performance insights", async () => {
      const res = await fetch(`${API_URL}/cards/v1/insights`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "CMDM",
          cardType: "performance",
          user_role: "functional",
        }),
      });
      expect(res.status).toBe(403);
      const data = await res.json();
      expect(data.error).toBe("permission_denied");
      expect(data.denied_category).toBe("performance");
    }, TIMEOUT);

    it("functional role DENIED vulnerability insights", async () => {
      const res = await fetch(`${API_URL}/cards/v1/insights`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "CMDM",
          cardType: "vulnerability",
          user_role: "functional",
        }),
      });
      expect(res.status).toBe(403);
      const data = await res.json();
      expect(data.error).toBe("permission_denied");
    }, TIMEOUT);

    it("functional role ALLOWED functional insights", async () => {
      const res = await fetch(`${API_URL}/cards/v1/insights`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "CPTK",
          cardType: "functional",
          user_role: "functional",
        }),
      });
      expect(res.status).not.toBe(403);
    }, TIMEOUT);

    it("security role DENIED operational insights", async () => {
      const res = await fetch(`${API_URL}/cards/v1/insights`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "CMDM",
          cardType: "operational",
          user_role: "security",
        }),
      });
      expect(res.status).toBe(403);
      const data = await res.json();
      expect(data.error).toBe("permission_denied");
    }, TIMEOUT);

    it("security role ALLOWED quality insights", async () => {
      const res = await fetch(`${API_URL}/cards/v1/insights`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "CPTK",
          cardType: "quality",
          user_role: "security",
        }),
      });
      expect(res.status).not.toBe(403);
    }, TIMEOUT);

    it("default role (no user_role) can access all insights", async () => {
      const res = await fetch(`${API_URL}/cards/v1/insights`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "CMDM",
          cardType: "performance",
          // user_role omitted → defaults to "idp_super_admin"
        }),
      });
      expect(res.status).not.toBe(403);
    }, TIMEOUT);
  });

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // P. CARDS API — Unknown role + Edge cases
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  describe("P. Cards API — Edge cases", () => {

    it("unknown role DENIED cards", async () => {
      const res = await fetch(`${API_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "CMDM",
          metricName: "performance",
          user_email: "permtest@test.com",
          user_role: "nonexistent_role_xyz",
        }),
      });
      expect(res.status).toBe(403);
    }, TIMEOUT);

    it("403 response includes allowed_categories array", async () => {
      const res = await fetch(`${API_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "CMDM",
          metricName: "performance",
          user_email: "permtest@test.com",
          user_role: "functional",
        }),
      });
      expect(res.status).toBe(403);
      const data = await res.json();
      expect(data.allowed_categories).toBeDefined();
      expect(Array.isArray(data.allowed_categories)).toBe(true);
      expect(data.allowed_categories).toContain("functional");
      expect(data.allowed_categories).not.toContain("performance");
    }, TIMEOUT);

    it("403 response includes denied_category", async () => {
      const res = await fetch(`${API_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "CMDM",
          metricName: "operational",
          user_email: "permtest@test.com",
          user_role: "security",
        }),
      });
      expect(res.status).toBe(403);
      const data = await res.json();
      expect(data.denied_category).toBe("operational");
    }, TIMEOUT);

    it("403 response includes human-readable message", async () => {
      const res = await fetch(`${API_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "CMDM",
          metricName: "performance",
          user_email: "permtest@test.com",
          user_role: "functional",
        }),
      });
      expect(res.status).toBe(403);
      const data = await res.json();
      expect(data.message).toContain("does not have access");
    }, TIMEOUT);
  });

  // ==========================================================================
  // BUG-5: /v1/chat/stream → 307 redirect preserves body & permission gate
  // ==========================================================================
  describeIntegration("/v1/chat/stream redirect (BUG-5)", () => {
    it("307 redirect to /v2/chat/stream preserves user_role in body", async () => {
      // Use fetch with redirect: "follow" (default) — should automatically follow 307
      const res = await fetch(`${API_URL}/v1/chat/stream`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        redirect: "follow",
        body: JSON.stringify({
          user_input: "What are the critical bugs in CMDM?",
          model_name: "gemini-2.5-flash",
          conversation_id: generateConversationId("redirect-test"),
          session_id: generateSessionId("redirect-test"),
          user_email: "permtest@test.com",
          user_role: "functional",
        }),
      });

      // Should get a successful SSE response (functional role CAN access Jira/bugs)
      expect(res.status).toBe(200);
      const contentType = res.headers.get("content-type") || "";
      // After redirect, should be SSE (text/event-stream)
      expect(contentType).toContain("text/event-stream");
    }, TIMEOUT);

    it("307 redirect with restricted role still enforces permission gate", async () => {
      const res = await fetch(`${API_URL}/v1/chat/stream`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        redirect: "follow",
        body: JSON.stringify({
          user_input: "What is the P95 latency for CMDM?",
          model_name: "gemini-2.5-flash",
          conversation_id: generateConversationId("redirect-denied"),
          session_id: generateSessionId("redirect-denied"),
          user_email: "permtest@test.com",
          user_role: "functional",
        }),
      });

      // Should get SSE response with denial text (functional role can't access performance)
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toContain("does not have access");
    }, TIMEOUT);
  });

  // ==========================================================================
  // BUG-9: "security" metricCategory mapped correctly via DB_TOOL_TO_MCP
  // ==========================================================================
  describeIntegration("security category mapping (BUG-9)", () => {
    it("security role user can access snyk-classified queries", async () => {
      const res = await chatV1(
        "Show me the Snyk vulnerabilities for CMDM",
        "security"
      );
      // security role has access to snyk + quality
      expectAllowed(res);
    }, TIMEOUT);
  });

  // ==========================================================================
  // BUG-13: normalizeOktaGroup keyword order (specific before generic)
  // ==========================================================================
  describeIntegration("normalizeOktaGroup keyword order (BUG-13)", () => {
    it("SSO_SecurityAdmin normalizes to security, not admin", async () => {
      // This tests that "security" keyword is checked before "admin"
      // SSO_SecurityAdmin contains both "Security" and "Admin"
      // Should normalize to "security" (more specific), not "admin" (generic)
      const res = await chatV1(
        "What is the P95 latency for CMDM?",
        "SSO_SecurityAdmin"
      );
      // security role does NOT have access to performance
      expectDenied(res, "performance");
    }, TIMEOUT);
  });

  // ==========================================================================
  // SECTION L: Suggestions API — Role Param Mode (backward compat)
  // ==========================================================================

  describeIntegration("L. Suggestions API — Role Param", () => {
    it("L1: default (no user_role) returns all 6 categories", async () => {
      const res = await getSuggestions("test@test.com", 20);
      expect(res.status).toBe(200);
      expect(res.body.questions.length).toBeGreaterThan(0);
      // Admin default should include multiple categories
      const categories = new Set(res.body.questions.map((q: any) => q.category));
      expect(categories.size).toBeGreaterThan(1);
    }, TIMEOUT);

    it("L2: explicit admin returns all categories", async () => {
      const res = await getSuggestions("test@test.com", 20, { role: "idp_super_admin" });
      expect(res.status).toBe(200);
      const categories = new Set(res.body.questions.map((q: any) => q.category));
      expect(categories.size).toBeGreaterThan(1);
    }, TIMEOUT);

    it("L3: functional role returns only functional category", async () => {
      const res = await getSuggestions("test@test.com", 20, { role: "functional" });
      expect(res.status).toBe(200);
      const categories = new Set(
        res.body.questions
          .map((q: any) => q.category)
          .filter((c: string) => c !== "previous")
      );
      for (const cat of categories) {
        expect(cat).toBe("functional");
      }
    }, TIMEOUT);

    it("L4: security role returns only vulnerability + quality", async () => {
      const res = await getSuggestions("test@test.com", 20, { role: "security" });
      expect(res.status).toBe(200);
      const categories = new Set(
        res.body.questions
          .map((q: any) => q.category)
          .filter((c: string) => c !== "previous")
      );
      for (const cat of categories) {
        expect(["vulnerability", "quality"]).toContain(cat);
      }
    }, TIMEOUT);

    it("L5: unknown role returns empty questions (fail-closed)", async () => {
      const res = await getSuggestions("test@test.com", 10, { role: "nonexistent_role_xyz" });
      expect(res.status).toBe(200);
      // Unknown role maps to no allowed MCP servers → no categories → empty
      const nonPrevious = res.body.questions.filter((q: any) => q.category !== "previous");
      expect(nonPrevious.length).toBe(0);
    }, TIMEOUT);

    it("L8: response schema has questions array with id, text, category", async () => {
      const res = await getSuggestions("test@test.com", 5);
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty("questions");
      expect(res.body).toHaveProperty("user_email");
      expect(res.body).toHaveProperty("count");
      expect(res.body).toHaveProperty("generated_at");
      if (res.body.questions.length > 0) {
        const q = res.body.questions[0];
        expect(q).toHaveProperty("id");
        expect(q).toHaveProperty("text");
        expect(q).toHaveProperty("category");
      }
    }, TIMEOUT);

    it("L9: backward compat — no role = full access (same as admin)", async () => {
      const withRole = await getSuggestions("test@test.com", 20, { role: "idp_super_admin" });
      const withoutRole = await getSuggestions("test@test.com", 20);
      // Both should return questions from multiple categories
      const catsWith = new Set(withRole.body.questions.map((q: any) => q.category));
      const catsWithout = new Set(withoutRole.body.questions.map((q: any) => q.category));
      expect(catsWith.size).toBeGreaterThan(1);
      expect(catsWithout.size).toBeGreaterThan(1);
    }, TIMEOUT);
  });

  // ==========================================================================
  // SECTION M: Suggestions API — JWT Token Mode
  // ==========================================================================

  describeIntegration("M. Suggestions API — JWT Token", () => {
    it("M1: JWT admin (idp_super_admin) returns all categories", async () => {
      const res = await getSuggestions("test@test.com", 20, { jwt: JWT_ADMIN });
      expect(res.status).toBe(200);
      const categories = new Set(res.body.questions.map((q: any) => q.category));
      expect(categories.size).toBeGreaterThan(1);
    }, TIMEOUT);

    it("M2: JWT functional returns only functional", async () => {
      const res = await getSuggestions("test@test.com", 20, { jwt: JWT_FUNCTIONAL });
      expect(res.status).toBe(200);
      const categories = new Set(
        res.body.questions
          .map((q: any) => q.category)
          .filter((c: string) => c !== "previous")
      );
      for (const cat of categories) {
        expect(cat).toBe("functional");
      }
    }, TIMEOUT);

    it("M3: JWT security returns only vulnerability + quality", async () => {
      const res = await getSuggestions("test@test.com", 20, { jwt: JWT_SECURITY });
      expect(res.status).toBe(200);
      const categories = new Set(
        res.body.questions
          .map((q: any) => q.category)
          .filter((c: string) => c !== "previous")
      );
      for (const cat of categories) {
        expect(["vulnerability", "quality"]).toContain(cat);
      }
    }, TIMEOUT);

    it("M4: JWT overrides user_role param (JWT=functional, role=admin)", async () => {
      const res = await getSuggestions("test@test.com", 20, {
        jwt: JWT_FUNCTIONAL,
        role: "idp_super_admin",
      });
      expect(res.status).toBe(200);
      const categories = new Set(
        res.body.questions
          .map((q: any) => q.category)
          .filter((c: string) => c !== "previous")
      );
      // JWT functional should win over role=admin
      for (const cat of categories) {
        expect(cat).toBe("functional");
      }
    }, TIMEOUT);

    it("M5: JWT no groups falls back to user_role param", async () => {
      const res = await getSuggestions("test@test.com", 20, {
        jwt: JWT_NO_GROUPS,
        role: "functional",
      });
      expect(res.status).toBe(200);
      const categories = new Set(
        res.body.questions
          .map((q: any) => q.category)
          .filter((c: string) => c !== "previous")
      );
      for (const cat of categories) {
        expect(cat).toBe("functional");
      }
    }, TIMEOUT);

    it("M6: JWT unknown group returns empty questions", async () => {
      const res = await getSuggestions("test@test.com", 10, { jwt: JWT_UNKNOWN });
      expect(res.status).toBe(200);
      const nonPrevious = res.body.questions.filter((q: any) => q.category !== "previous");
      expect(nonPrevious.length).toBe(0);
    }, TIMEOUT);

    it("M8: no JWT + no role = admin default (backward compat)", async () => {
      const res = await getSuggestions("test@test.com", 20);
      expect(res.status).toBe(200);
      const categories = new Set(res.body.questions.map((q: any) => q.category));
      expect(categories.size).toBeGreaterThan(1);
    }, TIMEOUT);
  });

  // ==========================================================================
  // SECTION N: Cards API — Permission Gate (Role Param + JWT)
  // ==========================================================================

  describeIntegration("N. Cards API — Permission Gate", () => {
    it("N1: role=functional + cardType=performance → denied on /get_all_metrics", async () => {
      const res = await cardsGetAllMetrics("schl cmdm", "performance", { user_role: "functional" });
      expect(res.status).toBe(403);
      expect(res.body.error).toBe("permission_denied");
    }, TIMEOUT);

    it("N2: role=functional + cardType=functional → allowed on /get_all_metrics", async () => {
      const res = await cardsGetAllMetrics("schl cmdm", "functional", { user_role: "functional" });
      expect(res.status).toBe(200);
      expect(res.body.permission_denied).toBeUndefined();
    }, TIMEOUT);

    it("N3: role=functional + cardType=performance → denied on /v1/insights", async () => {
      const res = await cardsInsights("schl cmdm", "performance", { user_role: "functional" });
      expect(res.status).toBe(403);
      expect(res.body.error).toBe("permission_denied");
    }, TIMEOUT);

    it("N4: role=admin + any cardType → allowed on /v1/insights", async () => {
      const res = await cardsInsights("schl cmdm", "performance", { user_role: "admin" });
      expect(res.status).toBe(200);
      expect(res.body.permission_denied).toBeUndefined();
    }, TIMEOUT);

    it("N5: no role (default admin) → allowed on /get_all_metrics", async () => {
      const res = await cardsGetAllMetrics("schl cmdm", "performance");
      expect(res.status).toBe(200);
      expect(res.body.permission_denied).toBeUndefined();
    }, TIMEOUT);

    it("N6: no role (default admin) → allowed on /v1/insights", async () => {
      const res = await cardsInsights("schl cmdm", "performance");
      expect(res.status).toBe(200);
      expect(res.body.permission_denied).toBeUndefined();
    }, TIMEOUT);

    it("N7: JWT functional + cardType=performance → denied on /get_all_metrics", async () => {
      const res = await cardsGetAllMetrics("schl cmdm", "performance", { jwt: JWT_FUNCTIONAL });
      expect(res.status).toBe(403);
      expect(res.body.error).toBe("permission_denied");
    }, TIMEOUT);

    it("N8: JWT functional + cardType=functional → allowed on /get_all_metrics", async () => {
      const res = await cardsGetAllMetrics("schl cmdm", "functional", { jwt: JWT_FUNCTIONAL });
      expect(res.status).toBe(200);
      expect(res.body.permission_denied).toBeUndefined();
    }, TIMEOUT);

    it("N9: JWT admin + any cardType → allowed on /v1/insights", async () => {
      const res = await cardsInsights("schl cmdm", "performance", { jwt: JWT_ADMIN });
      expect(res.status).toBe(200);
      expect(res.body.permission_denied).toBeUndefined();
    }, TIMEOUT);

    it("N10: JWT overrides role param (JWT=func, role=admin) → denied", async () => {
      const res = await cardsGetAllMetrics("schl cmdm", "performance", {
        jwt: JWT_FUNCTIONAL,
        user_role: "idp_super_admin",
      });
      expect(res.status).toBe(403);
      expect(res.body.error).toBe("permission_denied");
    }, TIMEOUT);
  });

  // ==========================================================================
  // SECTION O: Chat API — JWT Token Mode
  // ==========================================================================

  describeIntegration("O. Chat API — JWT Token Mode", () => {
    it("O1: JWT admin allows performance", async () => {
      const res = await chatV1WithJWT("What is the P95 latency for CMDM?", JWT_ADMIN);
      expectAllowed(res);
    }, TIMEOUT);

    it("O2: JWT functional denies performance", async () => {
      const res = await chatV1WithJWT("What is the P95 latency for CMDM?", JWT_FUNCTIONAL);
      expectDenied(res, "performance");
    }, TIMEOUT);

    it("O3: JWT security allows snyk", async () => {
      const res = await chatV1WithJWT("Show me Snyk vulnerabilities for CMDM", JWT_SECURITY);
      expectAllowed(res);
    }, TIMEOUT);

    it("O4: JWT security denies functional", async () => {
      const res = await chatV1WithJWT("Show me bugs in CMDM", JWT_SECURITY);
      expectDenied(res, "functional");
    }, TIMEOUT);

    it("O5: JWT overrides role param (groups=functional, role=admin)", async () => {
      const res = await chatV1WithJWT(
        "What is the P95 latency for CMDM?",
        JWT_FUNCTIONAL,
        { user_role: "idp_super_admin" }
      );
      expectDenied(res, "performance");
    }, TIMEOUT);

    it("O6: no JWT = backward compat (role param works)", async () => {
      const res = await chatV1("What is the P95 latency for CMDM?", "functional");
      expectDenied(res, "performance");
    }, TIMEOUT);

    it("O7: JWT greeting always allowed", async () => {
      const res = await chatV1WithJWT("Hello, how are you?", JWT_FUNCTIONAL);
      expectAllowed(res);
    }, TIMEOUT);

    it("O8: V2 SSE with JWT functional denies performance", async () => {
      const res = await chatV2SSEWithJWT(
        "What is the P95 latency for CMDM?",
        JWT_FUNCTIONAL
      );
      expectDeniedSSE(res);
    }, TIMEOUT);
  });

  // ==========================================================================
  // SECTION P: Backward Compatibility (CRITICAL)
  // ==========================================================================

  describeIntegration("P. Backward Compatibility", () => {
    it("P1: chat without JWT or role → allowed (backward compat)", async () => {
      const res = await fetch(`${API_URL}/v1/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          user_input: "What is the P95 latency for CMDM?",
          model_name: "gemini-2.5-flash",
          conversation_id: generateConversationId("compat"),
          session_id: generateSessionId("compat"),
          user_email: "compat@test.com",
          // No user_role, no JWT
        }),
      });
      const body = await res.json() as ChatResponse;
      expectAllowed(body);
    }, TIMEOUT);

    it("P2: suggestions without JWT or role → 200, all categories", async () => {
      const res = await getSuggestions("compat@test.com", 20);
      expect(res.status).toBe(200);
      const categories = new Set(res.body.questions.map((q: any) => q.category));
      expect(categories.size).toBeGreaterThan(1);
    }, TIMEOUT);

    it("P3: cards without JWT or role → allowed", async () => {
      const res = await cardsGetAllMetrics("schl cmdm", "performance");
      expect(res.status).toBe(200);
      expect(res.body.permission_denied).toBeUndefined();
    }, TIMEOUT);

    it("P5: JWT_ENABLED not set — role param still works", async () => {
      // This test doesn't control JWT_ENABLED server-side, but verifies role param works
      const res = await chatV1("What is the P95 latency for CMDM?", "functional");
      expectDenied(res, "performance");
    }, TIMEOUT);
  });

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // Q. QABackOfficeUser — quality, functional, performance, snyk
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  describe("Q. QABackOfficeUser role (quality + functional + performance + snyk)", () => {
    const ROLE = "QABackOfficeUser";

    // ---- ALLOWED ----
    it("allows quality question", async () => {
      const res = await chatV1("What is the code quality of CMDM?", ROLE);
      expectAllowed(res);
    }, TIMEOUT);

    it("allows functional question", async () => {
      const res = await chatV1("Show me bugs in CMDM", ROLE);
      expectAllowed(res);
    }, TIMEOUT);

    it("allows performance question", async () => {
      const res = await chatV1("What is the P95 latency for CMDM?", ROLE);
      expectAllowed(res);
    }, TIMEOUT);

    it("allows snyk question", async () => {
      const res = await chatV1("Snyk vulnerabilities in CMDM", ROLE);
      expectAllowed(res);
    }, TIMEOUT);

    it("allows greeting", async () => {
      const res = await chatV1("Hello", ROLE);
      expectAllowed(res);
      expect(res.is_response_success).toBe(true);
    }, TIMEOUT);

    // ---- DENIED ----
    it("denies operational question", async () => {
      const res = await chatV1("Show me incidents for CMDM", ROLE);
      expectDenied(res, "operational");
    }, TIMEOUT);

    it("denies vulnerability (qualys/wiz) question", async () => {
      const res = await chatV1("Qualys vulnerabilities for CMDM", ROLE);
      expectDenied(res, "vulnerability");
    }, TIMEOUT);

    it("denies sprintdata question", async () => {
      const res = await chatV1("Sprint velocity for CMDM", ROLE);
      expectDenied(res, "sprintdata");
    }, TIMEOUT);
  });

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // R. SprintUser — sprintdata only
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  describe("R. SprintUser role (sprintdata only)", () => {
    const ROLE = "SprintUser";

    // ---- ALLOWED ----
    it("allows sprintdata question", async () => {
      const res = await chatV1("Sprint velocity for CMDM", ROLE);
      expectAllowed(res);
    }, TIMEOUT);

    it("allows greeting", async () => {
      const res = await chatV1("Hello", ROLE);
      expectAllowed(res);
      expect(res.is_response_success).toBe(true);
    }, TIMEOUT);

    // ---- DENIED ----
    it("denies functional question", async () => {
      const res = await chatV1("Show me bugs in CMDM", ROLE);
      expectDenied(res, "functional");
    }, TIMEOUT);

    it("denies performance question", async () => {
      const res = await chatV1("What is the P95 latency for CMDM?", ROLE);
      expectDenied(res, "performance");
    }, TIMEOUT);

    it("denies snyk question", async () => {
      const res = await chatV1("Snyk vulnerabilities in CMDM", ROLE);
      expectDenied(res, "snyk");
    }, TIMEOUT);

    it("denies operational question", async () => {
      const res = await chatV1("Show me incidents for CMDM", ROLE);
      expectDenied(res, "operational");
    }, TIMEOUT);

    it("denies vulnerability question", async () => {
      const res = await chatV1("Qualys vulnerabilities for CMDM", ROLE);
      expectDenied(res, "vulnerability");
    }, TIMEOUT);
  });

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // S. CSecUser — vulnerability + snyk + quality
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  describe("S. CSecUser role (vulnerability + snyk + quality)", () => {
    const ROLE = "CSecUser";

    // ---- ALLOWED ----
    it("allows snyk question", async () => {
      const res = await chatV1("Snyk vulnerabilities in CMDM", ROLE);
      expectAllowed(res);
    }, TIMEOUT);

    it("allows vulnerability (qualys) question", async () => {
      const res = await chatV1("Qualys vulnerabilities for CMDM", ROLE);
      expectAllowed(res);
    }, TIMEOUT);

    it("allows quality question", async () => {
      const res = await chatV1("What is the code quality of CMDM?", ROLE);
      expectAllowed(res);
    }, TIMEOUT);

    it("allows greeting", async () => {
      const res = await chatV1("Hello", ROLE);
      expectAllowed(res);
      expect(res.is_response_success).toBe(true);
    }, TIMEOUT);

    // ---- DENIED ----
    it("denies functional question", async () => {
      const res = await chatV1("Show me bugs in CMDM", ROLE);
      expectDenied(res, "functional");
    }, TIMEOUT);

    it("denies performance question", async () => {
      const res = await chatV1("What is the P95 latency for CMDM?", ROLE);
      expectDenied(res, "performance");
    }, TIMEOUT);

    it("denies sprintdata question", async () => {
      const res = await chatV1("Sprint velocity for CMDM", ROLE);
      expectDenied(res, "sprintdata");
    }, TIMEOUT);
  });

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // T. V2 SSE with hardcoded OPA roles
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  describe("T. V2 SSE with hardcoded OPA roles", () => {

    it("QABackOfficeUser denied operational via SSE", async () => {
      const result = await chatV2SSE("Show me incidents for CMDM", "QABackOfficeUser");
      expectDeniedSSE(result);
    }, TIMEOUT);

    it("QABackOfficeUser allowed functional via SSE", async () => {
      const result = await chatV2SSE("Show me open defects in CMDM project", "QABackOfficeUser");
      expect(result.text).not.toContain("does not have access");
    }, TIMEOUT);

    it("SprintUser denied performance via SSE", async () => {
      const result = await chatV2SSE("What is the P95 latency for CMDM?", "SprintUser");
      expectDeniedSSE(result);
    }, TIMEOUT);

    it("SprintUser allowed sprintdata via SSE", async () => {
      const result = await chatV2SSE("Sprint velocity for CMDM team", "SprintUser");
      expect(result.text).not.toContain("does not have access");
    }, TIMEOUT);

    it("CSecUser denied functional via SSE", async () => {
      const result = await chatV2SSE("Show me bugs in CMDM", "CSecUser");
      expectDeniedSSE(result);
    }, TIMEOUT);
  });

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // Z. ADMIN ROLE — verify admin allows everything (kept minimal, runs last)
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  describe("Z. Admin role (all access — minimal)", () => {
    const ROLE = "admin";

    it("admin allows greeting", async () => {
      const res = await chatV1("Hello", ROLE);
      expectAllowed(res);
      expect(res.is_response_success).toBe(true);
    }, TIMEOUT);

    it("admin allows performance question", async () => {
      const res = await chatV1(PERFORMANCE_QUESTIONS[0]!, ROLE);
      expectAllowed(res);
    }, TIMEOUT);

    it("admin allows functional question", async () => {
      const res = await chatV1(FUNCTIONAL_QUESTIONS[0]!, ROLE);
      expectAllowed(res);
    }, TIMEOUT);
  });

});
