/**
 * Context Modes Integration Tests - ROUND-BASED STRUCTURE
 * ========================================================
 *
 * RESTRUCTURED: Each round runs ONE query from EACH scenario.
 * This ensures even if tests timeout, we get coverage across ALL scenarios.
 *
 * Scenarios:
 * S1: Default mode - Greetings/Direct
 * S2: Default mode - Tool query (latency/vuln)
 * S3: Default mode - Follow-up after tools
 * S4: Card mode - Analytical followup
 * S5: Card mode - Greeting in card mode
 * S6: Card mode - New project request
 * S7: Session isolation (session_test)
 * S8: Mode switching
 * S9: Edge cases
 * S10: V2 endpoint consistency
 */

import { describe, it, expect, afterAll } from "bun:test";
import { appendFileSync, writeFileSync } from "fs";
import { cleanupAllTestData } from './test-helpers';

// Test Configuration
const BASE_URL = process.env.TEST_API_URL || "http://localhost:4000";
const TIMEOUT_MS = 180000; // 3 minutes per round
const LOG_FILE = "context-modes-test.log";
const TEST_EMAIL = "context-modes-test@demo.com";

// Initialize log file
writeFileSync(LOG_FILE, `=== Context Modes Tests (${new Date().toISOString()}) ===\n\n`);

// Set default timeout
import { setDefaultTimeout } from "bun:test";
setDefaultTimeout(TIMEOUT_MS);

// ============================================================================
// Test Data - All scenarios with their test cases
// ============================================================================

interface TestCase {
  scenario: string;
  question: string;
  mode: "card" | "default";
  needsCardSetup?: boolean;
  needsHistorySetup?: boolean;
  sessionType?: "fresh" | "shared" | "session_test";
  expectedBehavior: string;
  assertions?: {
    hasCardData?: boolean;
    hasToolData?: boolean;
    responseContains?: string[];
    responseContainsAny?: string[]; // Check if response contains ANY of these (OR logic)
    responseNotContains?: string[];
    hasStructuredFormat?: boolean; // Check for **Insights:** and **Recommendations:**
  };
}

// Round 1: First query from each scenario
const ROUND_1: TestCase[] = [
  {
    scenario: "S1-DefaultGreeting",
    question: "Hello",
    mode: "default",
    sessionType: "fresh",
    expectedBehavior: "friendly greeting response",
  },
  {
    scenario: "S2-DefaultTool",
    question: "latency for cmdm",
    mode: "default",
    sessionType: "shared",
    expectedBehavior: "tool data with latency metrics",
  },
  {
    scenario: "S3-DefaultFollowup",
    question: "what's the average?",
    mode: "default",
    needsHistorySetup: true,
    sessionType: "shared",
    expectedBehavior: "calculation from previous tool data",
    assertions: { responseNotContains: ["clarify", "specify"] },
  },
  {
    scenario: "S4-CardAnalytical",
    question: "What's the trend?",
    mode: "card",
    needsCardSetup: true,
    expectedBehavior: "analysis using card data with structured format",
    assertions: {
      hasCardData: true,
      hasStructuredFormat: true,
      responseContains: ["**Insights:**", "**Recommendations:**"]
    },
  },
  {
    scenario: "S5-CardGreeting",
    question: "Hi there",
    mode: "card",
    sessionType: "fresh",
    expectedBehavior: "friendly greeting in card mode (NO structured format)",
    assertions: {
      responseNotContains: ["**Insights:**", "**Recommendations:**"]
    },
  },
  {
    scenario: "S6-CardNewProject",
    question: "Show me bugs for sfdc",
    mode: "card",
    needsCardSetup: true,
    expectedBehavior: "tool call for different project",
  },
  {
    scenario: "S7-SessionTest",
    question: "average this",
    mode: "default",
    sessionType: "session_test",
    expectedBehavior: "asks for clarification (no history)",
    assertions: {
      responseContainsAny: [
        "clarify", "context", "please provide", "specify",
        "what would you like", "which", "more information"
      ]
    },
  },
  {
    scenario: "S8-ModeSwitch",
    question: "what does the performance card show?",
    mode: "card",
    needsCardSetup: true,
    expectedBehavior: "uses card data after mode switch",
    assertions: { hasCardData: true },
  },
  {
    scenario: "S9-EdgeNoCards",
    question: "what's the status?",
    mode: "card",
    sessionType: "fresh",
    expectedBehavior: "graceful fallback when no cards (NO structured format)",
    assertions: {
      responseNotContains: ["**Insights:**", "**Recommendations:**"]
    },
  },
  {
    scenario: "S10-V2Consistency",
    question: "latency for cmdm",
    mode: "default",
    sessionType: "fresh",
    expectedBehavior: "v1 and v2 behave same",
  },
];

// Round 2: Second query from each scenario
const ROUND_2: TestCase[] = [
  {
    scenario: "S1-DefaultGreeting",
    question: "Good morning",
    mode: "default",
    sessionType: "fresh",
    expectedBehavior: "friendly greeting response",
  },
  {
    scenario: "S2-DefaultTool",
    question: "Show me vulnerability for cmdm",
    mode: "default",
    sessionType: "shared",
    expectedBehavior: "tool data with vulnerability info",
  },
  {
    scenario: "S3-DefaultFollowup",
    question: "how many critical?",
    mode: "default",
    needsHistorySetup: true,
    sessionType: "shared",
    expectedBehavior: "count from previous tool data",
    assertions: { responseNotContains: ["clarify"] },
  },
  {
    scenario: "S4-CardAnalytical",
    question: "Which needs attention?",
    mode: "card",
    needsCardSetup: true,
    expectedBehavior: "priority analysis from cards with structured format",
    assertions: {
      hasCardData: true,
      hasStructuredFormat: true,
      responseContains: ["**Insights:**", "**Recommendations:**"]
    },
  },
  {
    scenario: "S5-CardGreeting",
    question: "Thanks!",
    mode: "card",
    sessionType: "fresh",
    expectedBehavior: "acknowledgment in card mode (NO structured format)",
    assertions: {
      responseNotContains: ["**Insights:**", "**Recommendations:**"]
    },
  },
  {
    scenario: "S6-CardNewProject",
    question: "What about cptk performance?",
    mode: "card",
    needsCardSetup: true,
    expectedBehavior: "tool call for cptk",
  },
  {
    scenario: "S7-SessionTest",
    question: "summarize this",
    mode: "default",
    sessionType: "session_test",
    expectedBehavior: "asks for clarification (no history)",
    assertions: {
      responseContainsAny: [
        "clarify", "context", "please provide", "specify",
        "what would you like", "which", "more information", "what"
      ]
    },
  },
  {
    scenario: "S8-ModeSwitch",
    question: "compare with default mode data",
    mode: "card",
    needsCardSetup: true,
    expectedBehavior: "uses card context",
    assertions: { hasCardData: true },
  },
  {
    scenario: "S9-EdgeDefault",
    question: "hello",
    mode: "default",
    sessionType: "fresh",
    expectedBehavior: "mode defaults correctly",
  },
  {
    scenario: "S10-V2Stream",
    question: "bugs for cmdm",
    mode: "default",
    sessionType: "fresh",
    expectedBehavior: "v2 streaming works",
  },
];

// Round 3: Third query from each scenario
const ROUND_3: TestCase[] = [
  {
    scenario: "S1-DefaultGreeting",
    question: "Hey",
    mode: "default",
    sessionType: "fresh",
    expectedBehavior: "friendly greeting",
  },
  {
    scenario: "S2-DefaultTool",
    question: "bugs for sfdc",
    mode: "default",
    sessionType: "shared",
    expectedBehavior: "Jira bug data",
  },
  {
    scenario: "S3-DefaultFollowup",
    question: "rank them by severity",
    mode: "default",
    needsHistorySetup: true,
    sessionType: "shared",
    expectedBehavior: "ranking from tool data",
  },
  {
    scenario: "S4-CardAnalytical",
    question: "Summarize the data",
    mode: "card",
    needsCardSetup: true,
    expectedBehavior: "summary from card context with structured format",
    assertions: {
      hasCardData: true,
      hasStructuredFormat: true,
      responseContains: ["**Insights:**", "**Recommendations:**"]
    },
  },
  {
    scenario: "S5-CardGreeting",
    question: "Good afternoon",
    mode: "card",
    sessionType: "fresh",
    expectedBehavior: "greeting in card mode (NO structured format)",
    assertions: {
      responseNotContains: ["**Insights:**", "**Recommendations:**"]
    },
  },
  {
    scenario: "S6-CardNewProject",
    question: "List vulnerabilities for ewallet",
    mode: "card",
    needsCardSetup: true,
    expectedBehavior: "tool call for ewallet",
  },
  {
    scenario: "S7-RegularSession",
    question: "what's the average?",
    mode: "default",
    needsHistorySetup: true,
    sessionType: "shared",
    expectedBehavior: "uses history (regular session)",
    assertions: { responseNotContains: ["clarify"] },
  },
  {
    scenario: "S8-SwitchDefault",
    question: "get fresh latency data",
    mode: "default",
    needsHistorySetup: true,
    expectedBehavior: "switches to tools mode",
  },
  {
    scenario: "S9-EdgeCardEmpty",
    question: "analyze the cards",
    mode: "card",
    sessionType: "fresh",
    expectedBehavior: "graceful when no cards",
  },
  {
    scenario: "S10-V1Card",
    question: "What's the trend?",
    mode: "card",
    needsCardSetup: true,
    expectedBehavior: "v1 card mode works",
    assertions: { hasCardData: true },
  },
];

// ============================================================================
// Helper Functions
// ============================================================================

function logTest(round: number, tc: TestCase, response: any): void {
  try {
    const log = `
${"=".repeat(80)}
ROUND: ${round} | SCENARIO: ${tc.scenario}
TIME: ${new Date().toISOString()}
MODE: ${tc.mode}
QUESTION: ${tc.question}
EXPECTED: ${tc.expectedBehavior}
HAS_CARD_DATA: ${!!response?.cardData}
HAS_TOOL_DATA: ${!!response?.toolData}
RESPONSE_MODE: ${response?.mode || "N/A"}
RESPONSE_LENGTH: ${response?.response?.[0]?.text?.length || 0}
RESPONSE_PREVIEW: ${(response?.response?.[0]?.text || "N/A").substring(0, 300)}
${"=".repeat(80)}
`;
    appendFileSync(LOG_FILE, log);
  } catch (error) {
    console.error("Log failed:", error);
  }
}

async function callChat(params: {
  question: string;
  sessionId: string;
  conversationId: string;
  mode?: "card" | "default";
  userEmail?: string;
}): Promise<any> {
  const response = await fetch(`${BASE_URL}/v1/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      user_input: params.question,
      session_id: params.sessionId,
      conversation_id: params.conversationId,
      user_email: params.userEmail || TEST_EMAIL,
      mode: params.mode || "default",
    }),
  });
  return response.json();
}

async function callChatV2(params: {
  question: string;
  sessionId: string;
  conversationId: string;
  mode?: "card" | "default";
  userEmail?: string;
}): Promise<Response> {
  return fetch(`${BASE_URL}/v2/chat/stream`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      user_input: params.question,
      session_id: params.sessionId,
      conversation_id: params.conversationId,
      user_email: params.userEmail || TEST_EMAIL,
      mode: params.mode || "default",
    }),
  });
}

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function setupCardSession(sessionId: string): Promise<void> {
  await fetch(`${BASE_URL}/cards/get_all_metrics`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      projectName: "cmdm",
      cardName: "performance",
      timePeriod: 30,
      session_id: sessionId,
      user_email: TEST_EMAIL,
    }),
  });
  await delay(2000);
}

async function setupHistorySession(sessionId: string): Promise<void> {
  await callChat({
    question: "Show me latency for cmdm",
    sessionId,
    conversationId: sessionId,
    mode: "default",
  });
  await delay(2000);
}

// ============================================================================
// Test Runner
// ============================================================================

async function runRound(roundNum: number, testCases: TestCase[]): Promise<void> {
  const roundBase = `ctx-round${roundNum}-${Date.now()}`;

  // Identify sessions needing setup
  const cardSessions = new Set<string>();
  const historySessions = new Set<string>();

  for (const tc of testCases) {
    const sessionId = `${roundBase}-${tc.scenario}`;
    if (tc.needsCardSetup) cardSessions.add(sessionId);
    if (tc.needsHistorySetup) historySessions.add(sessionId);
  }

  // Setup card sessions in parallel
  console.log(`Round ${roundNum}: Setting up ${cardSessions.size} card sessions...`);
  await Promise.all(Array.from(cardSessions).map(sid => setupCardSession(sid)));

  // Setup history sessions
  console.log(`Round ${roundNum}: Setting up ${historySessions.size} history sessions...`);
  for (const sid of historySessions) {
    await setupHistorySession(sid);
  }

  // Run test cases
  console.log(`Round ${roundNum}: Running ${testCases.length} test cases...`);
  for (const tc of testCases) {
    let sessionId: string;

    if (tc.sessionType === "session_test") {
      sessionId = "session_test";
    } else if (tc.sessionType === "fresh") {
      sessionId = `${roundBase}-${tc.scenario}-${Math.random().toString(36).substring(7)}`;
    } else {
      sessionId = `${roundBase}-${tc.scenario}`;
    }

    console.log(`  [${tc.scenario}] ${tc.question} (${tc.mode}) → ${tc.expectedBehavior}`);

    // Handle V2 endpoint tests
    if (tc.scenario.includes("V2")) {
      const resp = await callChatV2({
        question: tc.question,
        sessionId,
        conversationId: sessionId,
        mode: tc.mode,
      });
      expect(resp.ok).toBe(true);
      const text = await resp.text();
      expect(text.length).toBeGreaterThan(0);
      logTest(roundNum, tc, { response: [{ text }], mode: tc.mode });
    } else {
      const response = await callChat({
        question: tc.question,
        sessionId,
        conversationId: sessionId,
        mode: tc.mode,
      });

      logTest(roundNum, tc, response);

      // Basic assertions
      expect(response).toBeDefined();
      expect(response.response?.[0]?.text?.length).toBeGreaterThan(0);

      // Custom assertions
      if (tc.assertions?.hasCardData) {
        expect(response.cardData).toBeDefined();
      }
      if (tc.assertions?.hasStructuredFormat) {
        const text = response.response[0].text;
        // Check for structured format markers
        expect(text).toContain("**Insights:**");
        expect(text).toContain("**Recommendations:**");
        // Verify bullet points exist after each section
        const insightsMatch = text.match(/\*\*Insights:\*\*\s*\n([\s\S]*?)\n\s*\n/);
        const recsMatch = text.match(/\*\*Recommendations:\*\*\s*\n([\s\S]*)/);
        expect(insightsMatch).toBeTruthy();
        expect(recsMatch).toBeTruthy();
        // Verify at least 2 bullet points in each section
        if (insightsMatch) {
          const insightBullets = (insightsMatch[1].match(/^-\s+/gm) || []).length;
          expect(insightBullets).toBeGreaterThanOrEqual(2);
        }
        if (recsMatch) {
          const recBullets = (recsMatch[1].match(/^-\s+/gm) || []).length;
          expect(recBullets).toBeGreaterThanOrEqual(2);
        }
      }
      if (tc.assertions?.responseContains) {
        const text = response.response[0].text;
        for (const s of tc.assertions.responseContains) {
          expect(text).toContain(s);
        }
      }
      if (tc.assertions?.responseContainsAny) {
        const text = response.response[0].text.toLowerCase();
        const hasMatch = tc.assertions.responseContainsAny.some(s =>
          text.includes(s.toLowerCase())
        );
        expect(hasMatch).toBe(true);
      }
      if (tc.assertions?.responseNotContains) {
        const text = response.response[0].text;
        for (const s of tc.assertions.responseNotContains) {
          expect(text).not.toContain(s);
        }
      }
    }

    await delay(2000);
  }
}

// ============================================================================
// Test Suites - One per round
// ============================================================================

describe("Context Modes - Round-Based Tests", () => {

  it("Round 1: First query from each scenario", async () => {
    console.log("\n========== CONTEXT MODES ROUND 1 ==========");
    await runRound(1, ROUND_1);
  }, { timeout: TIMEOUT_MS });

  it("Round 2: Second query from each scenario", async () => {
    console.log("\n========== CONTEXT MODES ROUND 2 ==========");
    await runRound(2, ROUND_2);
  }, { timeout: TIMEOUT_MS });

  it("Round 3: Third query from each scenario", async () => {
    console.log("\n========== CONTEXT MODES ROUND 3 ==========");
    await runRound(3, ROUND_3);
  }, { timeout: TIMEOUT_MS });

});

// ============================================================================
// Summary
// ============================================================================

console.log(`
================================================================================
CONTEXT MODES TESTS - ROUND-BASED STRUCTURE
================================================================================

Test Configuration:
- API URL: ${BASE_URL}
- Test Email: ${TEST_EMAIL}
- Log File: ${LOG_FILE}
- Timeout: ${TIMEOUT_MS / 1000}s per round

Structure:
- Each round runs ONE query from each of 10 scenarios
- 3 rounds total = 30 test queries
- Even if timeout, partial results cover ALL scenarios

Scenarios:
- S1: Default Greetings
- S2: Default Tool Queries (latency/vuln/bugs)
- S3: Default Follow-ups (calculations)
- S4: Card Analytical Questions
- S5: Card Greetings
- S6: Card New Project Requests
- S7: Session Isolation (session_test)
- S8: Mode Switching
- S9: Edge Cases
- S10: V2 Endpoint Consistency

================================================================================
`);

// ============================================================================
// Database Cleanup
// ============================================================================

afterAll(async () => {
  try {
    console.log('\n🧹 Cleaning up test data from database...');
    const deletedCount = await cleanupAllTestData();
    console.log(`✅ Cleaned up ${deletedCount} test records`);
  } catch (error) {
    console.error('⚠️ Cleanup failed:', error);
  }
});
