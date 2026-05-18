/**
 * Integration Tests: structured_answer SSE event from /v2/chat/stream
 *
 * These tests hit the live MCP Client server at localhost:4000.
 * They send real questions, collect all SSE events, and assert:
 *
 *   POSITIVE — structured_answer event MUST be present AND valid schema
 *   NEGATIVE — structured_answer event must NOT appear
 *
 * Run:
 *   wsl bash -c "cd /mnt/c/Users/'ABHIK MAITI'/OneDrive/Desktop/demo/annotetsec-mcp-client-performance-repo--main && bun test src/mastra/utils/__tests__/structuredAnswerParser.integration.test.ts --verbose"
 *
 * NOTE: Requires MCP Client server running at localhost:4000 (`bun run dev`).
 * Tests are skipped (not failed) if the server is unreachable.
 */

import { describe, expect, it, beforeAll } from "bun:test";

// ─── Config ───────────────────────────────────────────────────────────────────

const BASE_URL = "http://localhost:4000";
const STREAM_URL = `${BASE_URL}/v2/chat/stream`;
const TEST_TIMEOUT_MS = 150_000; // 2.5 min — live LLM calls can take 40-90s

// ─── Server availability flag ─────────────────────────────────────────────────

let serverAvailable = false;

beforeAll(async () => {
  try {
    const res = await fetch(`${BASE_URL}/v1/ping`, {
      signal: AbortSignal.timeout(6_000),
    });
    serverAvailable = res.ok;
  } catch {
    serverAvailable = false;
  }
  if (!serverAvailable) {
    console.warn(
      "⚠️  MCP Client server not reachable at localhost:4000 — all integration tests will be skipped. Start the server with `bun run dev`."
    );
  }
});

// ─── Types ────────────────────────────────────────────────────────────────────

interface SSEEvent {
  event: string;
  data: unknown;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * POST a question to /v2/chat/stream, read all SSE events until {type:"end"},
 * and return the collected event list.
 */
async function streamQuestion(userInput: string): Promise<SSEEvent[]> {
  const conversationId = `test-sa-${Date.now()}-${Math.random()
    .toString(36)
    .slice(2)}`;

  const response = await fetch(STREAM_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      user_input: userInput,
      model_name: "gemini-2.5-flash",
      conversation_id: conversationId,
    }),
    signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${response.statusText}`);
  }
  if (!response.body) {
    throw new Error("No response body");
  }

  const events: SSEEvent[] = [];
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });

      // SSE blocks are separated by double newline
      const parts = buffer.split("\n\n");
      buffer = parts.pop() ?? "";

      for (const part of parts) {
        if (!part.trim()) continue;

        const lines = part.split("\n");
        let eventType = "message";
        let dataStr = "";

        for (const line of lines) {
          if (line.startsWith("event: ")) {
            eventType = line.slice(7).trim();
          } else if (line.startsWith("data: ")) {
            dataStr = line.slice(6).trim();
          }
        }

        if (!dataStr) continue;

        let parsed: unknown = dataStr;
        try {
          parsed = JSON.parse(dataStr);
        } catch {
          // keep raw string
        }

        events.push({ event: eventType, data: parsed });

        // Stop as soon as we see the end event
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          (parsed as Record<string, unknown>).type === "end"
        ) {
          return events;
        }
      }
    }
  } finally {
    reader.releaseLock();
  }

  return events;
}

/**
 * Find and return the `data` payload of the first `structured_answer` event,
 * or null if none was emitted.
 */
function getStructuredAnswer(events: SSEEvent[]): unknown | null {
  for (const evt of events) {
    if (
      typeof evt.data === "object" &&
      evt.data !== null &&
      (evt.data as Record<string, unknown>).type === "structured_answer"
    ) {
      return (evt.data as Record<string, unknown>).data;
    }
  }
  return null;
}

// ─── Schema validator ─────────────────────────────────────────────────────────

/**
 * Assert the full structured_answer schema is valid.
 * Checks every required key exists with the right type, including all
 * "always-present null" optional fields (tier, footnote, filters, etc.).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function assertStructuredAnswerSchema(sa: any, label: string): void {
  // meta
  expect(sa?.meta?.source, `${label}: meta.source`).toBe("PARSED_STRUCTURED");

  // sections array
  expect(Array.isArray(sa?.sections), `${label}: sections is array`).toBe(true);
  expect(sa.sections.length, `${label}: exactly 3 sections`).toBe(3);

  // ── Section 0: Executive Summary ────────────────────────────────────────────
  const exec = sa.sections[0];
  expect(exec.id, `${label}: exec.id`).toBe("executive-summary");
  expect(typeof exec.title, `${label}: exec.title type`).toBe("string");
  expect(exec.title.length, `${label}: exec.title non-empty`).toBeGreaterThan(0);
  expect(typeof exec.summary, `${label}: exec.summary type`).toBe("string");
  expect(exec.summary.length, `${label}: exec.summary non-empty`).toBeGreaterThan(0);
  // quickInsight always present (may be null)
  expect("quickInsight" in exec, `${label}: quickInsight key always present`).toBe(true);
  if (exec.quickInsight !== null) {
    expect(typeof exec.quickInsight, `${label}: quickInsight string when set`).toBe("string");
  }

  // ── Section 1: Breakdown ────────────────────────────────────────────────────
  const bd = sa.sections[1];
  expect(typeof bd.id, `${label}: bd.id type`).toBe("string");
  expect(bd.id.length, `${label}: bd.id non-empty`).toBeGreaterThan(0);
  expect(typeof bd.title, `${label}: bd.title type`).toBe("string");
  // filters always present (may be null)
  expect("filters" in bd, `${label}: filters key always present`).toBe(true);

  // statusAssessment
  const sa2 = bd.statusAssessment;
  expect(sa2 !== null && typeof sa2 === "object", `${label}: statusAssessment object`).toBe(true);
  expect(typeof sa2.status, `${label}: status field type`).toBe("string");
  expect(sa2.status.length, `${label}: status non-empty`).toBeGreaterThan(0);
  expect(typeof sa2.trend, `${label}: trend field type`).toBe("string");
  expect(typeof sa2.topConcern, `${label}: topConcern field type`).toBe("string");
  // Derived fields — always present
  expect("statusColor" in sa2, `${label}: statusColor key always present`).toBe(true);
  expect("trendDirection" in sa2, `${label}: trendDirection key always present`).toBe(true);
  expect(["red", "green", "yellow", null], `${label}: statusColor valid value`).toContain(sa2.statusColor);
  expect(["improving", "worsening", "stable", null], `${label}: trendDirection valid value`).toContain(sa2.trendDirection);

  // dataTable
  const dt = bd.dataTable;
  expect(dt !== null && typeof dt === "object", `${label}: dataTable object`).toBe(true);
  expect(Array.isArray(dt.headers), `${label}: dataTable.headers array`).toBe(true);
  expect(Array.isArray(dt.rows), `${label}: dataTable.rows array`).toBe(true);
  // footnote always present (may be null)
  expect("footnote" in dt, `${label}: dataTable.footnote key always present`).toBe(true);

  // ── Section 2: Key Findings ─────────────────────────────────────────────────
  const kf = sa.sections[2];
  expect(kf.id, `${label}: kf.id`).toBe("key-findings");
  expect(typeof kf.title, `${label}: kf.title type`).toBe("string");
  expect(Array.isArray(kf.findings), `${label}: findings array`).toBe(true);
  expect(kf.findings.length, `${label}: at least 1 finding`).toBeGreaterThan(0);

  for (const f of kf.findings) {
    expect(typeof f.number, `${label}: finding.number type`).toBe("number");
    expect(typeof f.severityIcon, `${label}: finding.severityIcon type`).toBe("string");
    expect(typeof f.severity, `${label}: finding.severity type`).toBe("string");
    // tier always present (may be null)
    expect("tier" in f, `${label}: tier key always present`).toBe(true);
    expect(typeof f.title, `${label}: finding.title type`).toBe("string");
    expect(f.title.length, `${label}: finding.title non-empty`).toBeGreaterThan(0);
    expect(typeof f.affects, `${label}: finding.affects type`).toBe("string");
    // affectsDetail always present (may be null)
    expect("affectsDetail" in f, `${label}: affectsDetail key always present`).toBe(true);
    expect(typeof f.description, `${label}: finding.description type`).toBe("string");
    expect(Array.isArray(f.keyMetrics), `${label}: keyMetrics array`).toBe(true);
    expect(Array.isArray(f.recommendations), `${label}: recommendations array`).toBe(true);
    // footnote always present (may be null)
    expect("footnote" in f, `${label}: footnote key always present`).toBe(true);

    // recommendations shape
    for (const rec of f.recommendations) {
      expect("keyMetric" in rec, `${label}: rec.keyMetric key present`).toBe(true);
      expect(typeof rec.target?.impact, `${label}: rec.target.impact type`).toBe("string");
      expect(typeof rec.target?.header, `${label}: rec.target.header type`).toBe("string");
      expect(rec.target?.header?.length, `${label}: rec.target.header non-empty`).toBeGreaterThan(0);
      expect(typeof rec.target?.description, `${label}: rec.target.description type`).toBe("string");
    }
  }
}

// ─── POSITIVE TESTS ───────────────────────────────────────────────────────────

describe("structured_answer — POSITIVE (must appear + valid schema)", () => {
  it(
    "latency status for RCO US",
    async () => {
      if (!serverAvailable) return;
      const events = await streamQuestion("What is the latency status of RCO US?");
      const sa = getStructuredAnswer(events);
      expect(sa, "structured_answer event must be present").not.toBeNull();
      assertStructuredAnswerSchema(sa, "RCO US latency");
      // Domain check: breakdown id should relate to service/performance/latency
      const bd = (sa as any).sections[1];
      const id: string = bd.id;
      expect(
        id.includes("service") || id.includes("performance") || id.includes("latency"),
        `breakdown id "${id}" should reflect service/performance/latency`
      ).toBe(true);
    },
    TEST_TIMEOUT_MS
  );

  it(
    "code quality for RCO US",
    async () => {
      if (!serverAvailable) return;
      const events = await streamQuestion("What is the code quality status of RCO US?");
      const sa = getStructuredAnswer(events);
      expect(sa, "structured_answer event must be present").not.toBeNull();
      assertStructuredAnswerSchema(sa, "RCO US code quality");
      // Domain check: breakdown should relate to code quality
      const bd = (sa as any).sections[1];
      const id: string = bd.id;
      expect(
        id.includes("code") || id.includes("quality") || id.includes("metric"),
        `breakdown id "${id}" should reflect code quality`
      ).toBe(true);
    },
    TEST_TIMEOUT_MS
  );

  it(
    "snyk vulnerability status for RCO US",
    async () => {
      if (!serverAvailable) return;
      const events = await streamQuestion("What is the snyk vulnerability status for RCO US?");
      const sa = getStructuredAnswer(events);
      expect(sa, "structured_answer event must be present").not.toBeNull();
      assertStructuredAnswerSchema(sa, "RCO US snyk");
    },
    TEST_TIMEOUT_MS
  );

  it(
    "jira defect status for RCO US",
    async () => {
      if (!serverAvailable) return;
      const events = await streamQuestion("What is the jira defect status for RCO US?");
      const sa = getStructuredAnswer(events);
      expect(sa, "structured_answer event must be present").not.toBeNull();
      assertStructuredAnswerSchema(sa, "RCO US jira");
      // Domain check: breakdown should relate to defect analysis
      const bd = (sa as any).sections[1];
      const id: string = bd.id;
      expect(
        id.includes("defect") || id.includes("bug") || id.includes("jira"),
        `breakdown id "${id}" should reflect defect analysis`
      ).toBe(true);
    },
    TEST_TIMEOUT_MS
  );

  it(
    "vulnerability status for AWS Windows servers",
    async () => {
      if (!serverAvailable) return;
      const events = await streamQuestion(
        "What is the vulnerability status for Windows servers hosted on AWS?"
      );
      const sa = getStructuredAnswer(events);
      expect(sa, "structured_answer event must be present").not.toBeNull();
      assertStructuredAnswerSchema(sa, "AWS vulnerability");
      // Domain check: breakdown id should relate to vulnerability
      const bd = (sa as any).sections[1];
      const id: string = bd.id;
      expect(
        id.includes("vulnerability") || id.includes("infra"),
        `breakdown id "${id}" should reflect vulnerability/infra`
      ).toBe(true);
    },
    TEST_TIMEOUT_MS
  );

  it(
    "latency status for CMDM",
    async () => {
      if (!serverAvailable) return;
      const events = await streamQuestion("What is the latency status for CMDM?");
      const sa = getStructuredAnswer(events);
      expect(sa, "structured_answer event must be present").not.toBeNull();
      assertStructuredAnswerSchema(sa, "CMDM latency");
    },
    TEST_TIMEOUT_MS
  );

  it(
    "code quality for CMDM",
    async () => {
      if (!serverAvailable) return;
      const events = await streamQuestion("What is the code quality for CMDM?");
      const sa = getStructuredAnswer(events);
      expect(sa, "structured_answer event must be present").not.toBeNull();
      assertStructuredAnswerSchema(sa, "CMDM code quality");
    },
    TEST_TIMEOUT_MS
  );

  it(
    "snyk vulnerability for CMDM",
    async () => {
      if (!serverAvailable) return;
      const events = await streamQuestion("What are the snyk vulnerabilities for CMDM?");
      const sa = getStructuredAnswer(events);
      expect(sa, "structured_answer event must be present").not.toBeNull();
      assertStructuredAnswerSchema(sa, "CMDM snyk");
    },
    TEST_TIMEOUT_MS
  );

  it(
    "sprint data for CMDM",
    async () => {
      if (!serverAvailable) return;
      const events = await streamQuestion("What is the sprint status for CMDM?");
      const sa = getStructuredAnswer(events);
      // Sprint responses may or may not match the 3-section format.
      // If structured_answer appears it must have a valid schema.
      if (sa !== null) {
        assertStructuredAnswerSchema(sa, "CMDM sprint");
      }
      // Log outcome for visibility
      console.log(
        `CMDM sprint: structured_answer ${sa !== null ? "PRESENT ✅" : "ABSENT (sprint format differs) ℹ️"}`
      );
    },
    TEST_TIMEOUT_MS
  );
});

// ─── NEGATIVE TESTS ───────────────────────────────────────────────────────────

describe("structured_answer — NEGATIVE (must NOT appear)", () => {
  it(
    "comparison: latency between RCO US and CMDM",
    async () => {
      if (!serverAvailable) return;
      const events = await streamQuestion("Compare the latency between RCO US and CMDM");
      const sa = getStructuredAnswer(events);
      expect(sa, "structured_answer must NOT appear for cross-domain comparison").toBeNull();
    },
    TEST_TIMEOUT_MS
  );

  it(
    "comparison: code quality between CMDM and RCO US",
    async () => {
      if (!serverAvailable) return;
      const events = await streamQuestion("Compare code quality between CMDM and RCO US");
      const sa = getStructuredAnswer(events);
      expect(sa, "structured_answer must NOT appear for cross-domain comparison").toBeNull();
    },
    TEST_TIMEOUT_MS
  );

  it(
    "comparison: sprint data of CMDM and RCO CA",
    async () => {
      if (!serverAvailable) return;
      const events = await streamQuestion("Compare sprint data of CMDM and RCO CA");
      const sa = getStructuredAnswer(events);
      expect(sa, "structured_answer must NOT appear for multi-project sprint comparison").toBeNull();
    },
    TEST_TIMEOUT_MS
  );

  it(
    "greeting: hi",
    async () => {
      if (!serverAvailable) return;
      const events = await streamQuestion("hi");
      const sa = getStructuredAnswer(events);
      expect(sa, "structured_answer must NOT appear for greeting").toBeNull();
    },
    TEST_TIMEOUT_MS
  );

  it(
    "greeting: hello",
    async () => {
      if (!serverAvailable) return;
      const events = await streamQuestion("hello");
      const sa = getStructuredAnswer(events);
      expect(sa, "structured_answer must NOT appear for greeting").toBeNull();
    },
    TEST_TIMEOUT_MS
  );

  it(
    "off-topic: who is virat kohli",
    async () => {
      if (!serverAvailable) return;
      const events = await streamQuestion("who is virat kohli");
      const sa = getStructuredAnswer(events);
      expect(sa, "structured_answer must NOT appear for off-topic question").toBeNull();
    },
    TEST_TIMEOUT_MS
  );

  it(
    "capability question: what can you do",
    async () => {
      if (!serverAvailable) return;
      const events = await streamQuestion("what can you do?");
      const sa = getStructuredAnswer(events);
      expect(sa, "structured_answer must NOT appear for capability question").toBeNull();
    },
    TEST_TIMEOUT_MS
  );

  it(
    "general chat: how are you",
    async () => {
      if (!serverAvailable) return;
      const events = await streamQuestion("how are you?");
      const sa = getStructuredAnswer(events);
      expect(sa, "structured_answer must NOT appear for general chat").toBeNull();
    },
    TEST_TIMEOUT_MS
  );
});
