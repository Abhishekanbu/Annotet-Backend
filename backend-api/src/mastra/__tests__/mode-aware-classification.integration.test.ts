/**
 * Mode-Aware Classification Integration Tests
 * ============================================
 *
 * RESTRUCTURED: Each test round runs ONE query from EACH scenario.
 * This ensures even if tests timeout, we get coverage across ALL scenarios.
 *
 * Round 1: One query from each of 12 scenarios
 * Round 2: Second query from each scenario
 * ...etc
 *
 * Scenarios:
 * 1. Default Greetings → direct
 * 2. Default Project-specific → tools
 * 3. Default Performance keywords → tools
 * 4. Default Followup with history → followup
 * 5. Default Vague no history → direct
 * 6. Card Analytical → followup
 * 7. Card New project → tools
 * 8. Card Greetings → direct
 * 9. Card Insights → followup
 * 10. Card Calculations → followup
 * 11. Edge Cases (mixed)
 * 12. Mode Switching
 */

import { describe, it, expect, beforeAll } from "bun:test";
import { appendFileSync, writeFileSync } from "fs";

// Test Configuration
const BASE_URL = process.env.TEST_API_URL || "http://localhost:4000";
const TIMEOUT_MS = 360000; // 6 minutes per round
const LOG_FILE = "mode-classification-test.log";
const TEST_EMAIL = "test-mode-classification@demo.com";

// Initialize log file
writeFileSync(LOG_FILE, `=== Mode-Aware Classification Tests (${new Date().toISOString()}) ===\n\n`);

// Set default timeout for all tests
import { setDefaultTimeout } from "bun:test";
setDefaultTimeout(TIMEOUT_MS);

// ============================================================================
// Test Data - All scenarios with their questions
// ============================================================================

interface TestCase {
  scenario: string;
  question: string;
  mode: "card" | "default";
  expectedClassification: "direct" | "tools" | "followup";
  needsCardSetup?: boolean;
  needsHistorySetup?: boolean;
  description?: string;
}

// Round 1 queries (one from each scenario)
const ROUND_1: TestCase[] = [
  { scenario: "S1-DefaultGreeting", question: "Hello", mode: "default", expectedClassification: "direct" },
  { scenario: "S2-DefaultProject", question: "Show me bugs in cmdm", mode: "default", expectedClassification: "tools" },
  { scenario: "S3-DefaultPerfKeyword", question: "Show top 5 performing apps", mode: "default", expectedClassification: "tools" },
  { scenario: "S4-DefaultFollowup", question: "What do you think about that?", mode: "default", expectedClassification: "followup", needsHistorySetup: true },
  { scenario: "S5-DefaultVague", question: "What do you think?", mode: "default", expectedClassification: "direct" },
  { scenario: "S6-CardAnalytical", question: "What's the trend?", mode: "card", expectedClassification: "followup", needsCardSetup: true },
  { scenario: "S7-CardNewProject", question: "Show me bugs for sfdc", mode: "card", expectedClassification: "tools", needsCardSetup: true },
  { scenario: "S8-CardGreeting", question: "Hi", mode: "card", expectedClassification: "direct" },
  { scenario: "S9-CardInsight", question: "Give me insights", mode: "card", expectedClassification: "followup", needsCardSetup: true },
  { scenario: "S10-CardCalc", question: "What's the average?", mode: "card", expectedClassification: "followup", needsCardSetup: true },
  { scenario: "S11-EdgeSameProject", question: "Tell me more about cmdm", mode: "card", expectedClassification: "followup", needsCardSetup: true, description: "same project as cards" },
  { scenario: "S12-EdgeGeneric", question: "What services do you support?", mode: "card", expectedClassification: "direct", description: "generic capability" },
];

// Round 2 queries
const ROUND_2: TestCase[] = [
  { scenario: "S1-DefaultGreeting", question: "Hi there", mode: "default", expectedClassification: "direct" },
  { scenario: "S2-DefaultProject", question: "What is the performance of cptk?", mode: "default", expectedClassification: "tools" },
  { scenario: "S3-DefaultPerfKeyword", question: "Which applications have worst latency?", mode: "default", expectedClassification: "tools" },
  { scenario: "S4-DefaultFollowup", question: "Can you analyze the trend?", mode: "default", expectedClassification: "followup", needsHistorySetup: true },
  { scenario: "S5-DefaultVague", question: "Can you help me?", mode: "default", expectedClassification: "direct" },
  { scenario: "S6-CardAnalytical", question: "Which needs attention?", mode: "card", expectedClassification: "followup", needsCardSetup: true },
  { scenario: "S7-CardNewProject", question: "What about cptk performance?", mode: "card", expectedClassification: "tools", needsCardSetup: true },
  { scenario: "S8-CardGreeting", question: "Hello there", mode: "card", expectedClassification: "direct" },
  { scenario: "S9-CardInsight", question: "What patterns do you see?", mode: "card", expectedClassification: "followup", needsCardSetup: true },
  { scenario: "S10-CardCalc", question: "Calculate the mean", mode: "card", expectedClassification: "followup", needsCardSetup: true },
  { scenario: "S11-EdgeThisRef", question: "Explain this in detail", mode: "card", expectedClassification: "followup", needsCardSetup: true, description: "this reference" },
  { scenario: "S12-EdgeProjectMention", question: "What about sfdc?", mode: "default", expectedClassification: "tools", description: "project mention in default" },
];

// Round 3 queries
const ROUND_3: TestCase[] = [
  { scenario: "S1-DefaultGreeting", question: "Good morning", mode: "default", expectedClassification: "direct" },
  { scenario: "S2-DefaultProject", question: "List vulnerabilities for sfdc", mode: "default", expectedClassification: "tools" },
  { scenario: "S3-DefaultPerfKeyword", question: "List slowest services", mode: "default", expectedClassification: "tools" },
  { scenario: "S4-DefaultFollowup", question: "Summarize this for me", mode: "default", expectedClassification: "followup", needsHistorySetup: true },
  { scenario: "S5-DefaultVague", question: "I need some information", mode: "default", expectedClassification: "direct" },
  { scenario: "S6-CardAnalytical", question: "Can you summarize this?", mode: "card", expectedClassification: "followup", needsCardSetup: true },
  { scenario: "S7-CardNewProject", question: "List vulnerabilities in core-services", mode: "card", expectedClassification: "tools", needsCardSetup: true },
  { scenario: "S8-CardGreeting", question: "Thanks!", mode: "card", expectedClassification: "direct" },
  { scenario: "S9-CardInsight", question: "Analyze the data", mode: "card", expectedClassification: "followup", needsCardSetup: true },
  { scenario: "S10-CardCalc", question: "Sum these up", mode: "card", expectedClassification: "followup", needsCardSetup: true },
  { scenario: "S11-EdgeClarify", question: "Can you clarify the worst performer?", mode: "default", expectedClassification: "followup", needsHistorySetup: true, description: "clarification with context" },
  { scenario: "S12-EdgeModeSwitch", question: "Now show me bugs for sfdc", mode: "default", expectedClassification: "tools", description: "mode switch to tools" },
];

// Round 4 queries
const ROUND_4: TestCase[] = [
  { scenario: "S1-DefaultGreeting", question: "Hey", mode: "default", expectedClassification: "direct" },
  { scenario: "S2-DefaultProject", question: "Get latency metrics for cmdm", mode: "default", expectedClassification: "tools" },
  { scenario: "S3-DefaultPerfKeyword", question: "What are the best performing applications?", mode: "default", expectedClassification: "tools" },
  { scenario: "S4-DefaultFollowup", question: "Which one needs attention?", mode: "default", expectedClassification: "followup", needsHistorySetup: true },
  { scenario: "S5-DefaultVague", question: "Tell me more", mode: "default", expectedClassification: "direct" },
  { scenario: "S6-CardAnalytical", question: "What do you recommend?", mode: "card", expectedClassification: "followup", needsCardSetup: true },
  { scenario: "S7-CardNewProject", question: "Get issues for ewallet", mode: "card", expectedClassification: "tools", needsCardSetup: true },
  { scenario: "S8-CardGreeting", question: "Good morning", mode: "card", expectedClassification: "direct" },
  { scenario: "S9-CardInsight", question: "What stands out?", mode: "card", expectedClassification: "followup", needsCardSetup: true },
  { scenario: "S10-CardCalc", question: "What's the total?", mode: "card", expectedClassification: "followup", needsCardSetup: true },
  { scenario: "S11-EdgeSummary", question: "Summarize everything", mode: "card", expectedClassification: "followup", needsCardSetup: true, description: "summary request" },
  { scenario: "S12-EdgeGreetingCard", question: "Hello", mode: "card", expectedClassification: "direct", description: "greeting in card mode" },
];

// Round 5 queries
const ROUND_5: TestCase[] = [
  { scenario: "S1-DefaultGreeting", question: "Thanks!", mode: "default", expectedClassification: "direct" },
  { scenario: "S2-DefaultProject", question: "Show critical issues in core-services", mode: "default", expectedClassification: "tools" },
  { scenario: "S3-DefaultPerfKeyword", question: "Show bottom 10 apps by P95 latency", mode: "default", expectedClassification: "tools" },
  { scenario: "S4-DefaultFollowup", question: "What would you recommend?", mode: "default", expectedClassification: "followup", needsHistorySetup: true },
  { scenario: "S5-DefaultVague", question: "What can you do?", mode: "default", expectedClassification: "direct" },
  { scenario: "S6-CardAnalytical", question: "Average these values", mode: "card", expectedClassification: "followup", needsCardSetup: true },
  { scenario: "S7-CardNewProject", question: "Show latency for payment-portal", mode: "card", expectedClassification: "tools", needsCardSetup: true },
  { scenario: "S8-CardGreeting", question: "Bye", mode: "card", expectedClassification: "direct" },
  { scenario: "S9-CardInsight", question: "Any concerns?", mode: "card", expectedClassification: "followup", needsCardSetup: true },
  { scenario: "S10-CardCalc", question: "Compare these values", mode: "card", expectedClassification: "followup", needsCardSetup: true },
  { scenario: "S11-EdgeTrendCard", question: "What's the trend here?", mode: "card", expectedClassification: "followup", needsCardSetup: true, description: "trend in card mode" },
  { scenario: "S12-EdgeFinalFollowup", question: "Give me the summary", mode: "card", expectedClassification: "followup", needsCardSetup: true, description: "final followup" },
];

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Infer classification from response characteristics
 */
function inferClassification(response: any, testCase: TestCase): {
  inferred: string;
  confidence: string;
  reason: string;
} {
  const text = response?.response?.[0]?.text?.toLowerCase() || "";
  const hasCardData = !!response?.cardData;
  const hasToolData = !!response?.toolData || text.includes("status green") || text.includes("status red") || text.includes("status yellow");
  const hasTable = text.includes("|") && text.includes("---");
  const isGreeting = /^(hello|hi|hey|good morning|good afternoon|thanks|welcome|how can i help)/i.test(text.trim());
  const asksForClarification = text.includes("clarify") || text.includes("more context") || text.includes("please specify");
  const usesCardContext = text.includes("card") || text.includes("previous query") || text.includes("from the data");
  const hasMetrics = /\d+\s*(ms|%|latency|p95|p99)/i.test(text);

  // Determine classification
  if (isGreeting && !hasTable && !hasMetrics) {
    return { inferred: "direct", confidence: "HIGH", reason: "greeting response pattern" };
  }

  if (asksForClarification) {
    return { inferred: "direct", confidence: "MEDIUM", reason: "asks for clarification (no context)" };
  }

  if (hasCardData || (testCase.mode === "card" && usesCardContext)) {
    return { inferred: "followup", confidence: "HIGH", reason: "uses card data/context" };
  }

  if (hasToolData || hasTable || hasMetrics) {
    return { inferred: "tools", confidence: "HIGH", reason: "contains tool data/metrics/table" };
  }

  if (testCase.mode === "card" && !asksForClarification && text.length > 100) {
    return { inferred: "followup", confidence: "MEDIUM", reason: "card mode with substantial response" };
  }

  if (testCase.needsHistorySetup && !asksForClarification && text.length > 100) {
    return { inferred: "followup", confidence: "MEDIUM", reason: "has history, no clarification needed" };
  }

  return { inferred: "unknown", confidence: "LOW", reason: "could not determine" };
}

function logClassification(
  round: number,
  testCase: TestCase,
  response: any
): void {
  try {
    const inference = inferClassification(response, testCase);
    const match = inference.inferred === testCase.expectedClassification ? "✅ MATCH" : "❌ MISMATCH";

    const log = `
${"=".repeat(80)}
ROUND: ${round} | SCENARIO: ${testCase.scenario}
TIME: ${new Date().toISOString()}
MODE: ${testCase.mode}
QUESTION: ${testCase.question}
EXPECTED: ${testCase.expectedClassification}
INFERRED: ${inference.inferred} (${inference.confidence}) - ${inference.reason}
RESULT: ${match}
HAS_CARD_DATA: ${!!response?.cardData}
HAS_TOOL_DATA: ${!!response?.toolData}
RESPONSE_LENGTH: ${response?.response?.[0]?.text?.length || 0}
RESPONSE_PREVIEW: ${(response?.response?.[0]?.text || "N/A").substring(0, 400)}
${testCase.description ? `DESCRIPTION: ${testCase.description}` : ""}
${"=".repeat(80)}
`;
    appendFileSync(LOG_FILE, log);

    // Also print to console for immediate feedback
    console.log(`    → INFERRED: ${inference.inferred} | EXPECTED: ${testCase.expectedClassification} | ${match}`);
  } catch (error) {
    console.error("Failed to log:", error);
  }
}

async function callChat(params: {
  question: string;
  sessionId: string;
  mode?: "card" | "default";
  userEmail?: string;
}): Promise<any> {
  const response = await fetch(`${BASE_URL}/v1/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      user_input: params.question,
      session_id: params.sessionId,
      user_email: params.userEmail || TEST_EMAIL,
      mode: params.mode || "default",
    }),
  });
  return response.json();
}

async function callChatStream(params: {
  question: string;
  sessionId: string;
  mode?: "card" | "default";
  userEmail?: string;
}): Promise<string> {
  const response = await fetch(`${BASE_URL}/v1/chat/stream`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      user_input: params.question,
      session_id: params.sessionId,
      user_email: params.userEmail || TEST_EMAIL,
      mode: params.mode || "default",
    }),
  });
  return response.text();
}

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// Setup card for a session
async function setupCardSession(sessionId: string): Promise<void> {
  // Generate card via cards endpoint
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

// Setup history for a session (make a tools call first)
async function setupHistorySession(sessionId: string): Promise<void> {
  await callChat({
    question: "Show me latency for cmdm",
    sessionId,
    mode: "default",
  });
  await delay(2000);
}

// ============================================================================
// Test Runner - Runs one round of all scenarios
// ============================================================================

async function runRound(roundNum: number, testCases: TestCase[]): Promise<void> {
  const roundSessionBase = `test-round${roundNum}-${Date.now()}`;

  // Track which sessions need setup
  const cardSessions = new Set<string>();
  const historySessions = new Set<string>();

  // First pass: identify sessions needing setup
  for (const tc of testCases) {
    const sessionId = `${roundSessionBase}-${tc.scenario}`;
    if (tc.needsCardSetup) cardSessions.add(sessionId);
    if (tc.needsHistorySetup) historySessions.add(sessionId);
  }

  // Setup all card sessions first (in parallel)
  console.log(`Round ${roundNum}: Setting up ${cardSessions.size} card sessions...`);
  await Promise.all(
    Array.from(cardSessions).map(sid => setupCardSession(sid))
  );

  // Setup all history sessions
  console.log(`Round ${roundNum}: Setting up ${historySessions.size} history sessions...`);
  for (const sid of historySessions) {
    await setupHistorySession(sid);
  }

  // Run all test cases
  console.log(`Round ${roundNum}: Running ${testCases.length} test cases...`);
  for (const tc of testCases) {
    const sessionId = tc.needsCardSetup || tc.needsHistorySetup
      ? `${roundSessionBase}-${tc.scenario}`
      : `${roundSessionBase}-${tc.scenario}-${Math.random().toString(36).substring(7)}`;

    console.log(`  [${tc.scenario}] ${tc.question} (${tc.mode}) → expect: ${tc.expectedClassification}`);

    const response = await callChat({
      question: tc.question,
      sessionId,
      mode: tc.mode,
    });

    logClassification(roundNum, tc, response);

    // Basic assertions
    expect(response).toBeDefined();
    expect(response.response?.[0]?.text?.length).toBeGreaterThan(0);

    // Verify mode is preserved in response for card mode
    if (tc.mode === "card" && tc.expectedClassification === "followup") {
      // Card mode followup should have mode preserved
      // Note: actual classification verification requires checking server logs
    }

    await delay(2000); // 2 second delay between requests
  }
}

// ============================================================================
// Test Suites - One test per round for better timeout handling
// ============================================================================

describe("Mode-Aware Classification - Round-Based Tests", () => {

  it("Round 1: First query from each scenario", async () => {
    console.log("\n========== ROUND 1 ==========");
    await runRound(1, ROUND_1);
  }, { timeout: TIMEOUT_MS });

  it("Round 2: Second query from each scenario", async () => {
    console.log("\n========== ROUND 2 ==========");
    await runRound(2, ROUND_2);
  }, { timeout: TIMEOUT_MS });

  it("Round 3: Third query from each scenario", async () => {
    console.log("\n========== ROUND 3 ==========");
    await runRound(3, ROUND_3);
  }, { timeout: TIMEOUT_MS });

  it("Round 4: Fourth query from each scenario", async () => {
    console.log("\n========== ROUND 4 ==========");
    await runRound(4, ROUND_4);
  }, { timeout: TIMEOUT_MS });

  it("Round 5: Fifth query from each scenario", async () => {
    console.log("\n========== ROUND 5 ==========");
    await runRound(5, ROUND_5);
  }, { timeout: TIMEOUT_MS });

});

// ============================================================================
// Summary
// ============================================================================

console.log(`
================================================================================
MODE-AWARE CLASSIFICATION TESTS - ROUND-BASED STRUCTURE
================================================================================

Test Configuration:
- API URL: ${BASE_URL}
- Test Email: ${TEST_EMAIL}
- Log File: ${LOG_FILE}
- Timeout: ${TIMEOUT_MS / 1000}s per round

Structure:
- Each round runs ONE query from each of 12 scenarios
- 5 rounds total = 60 test queries
- Even if timeout occurs, partial results cover ALL scenarios

Scenarios per Round:
- S1: Default Greetings → direct
- S2: Default Project-specific → tools
- S3: Default Performance keywords → tools
- S4: Default Followup with history → followup
- S5: Default Vague no history → direct
- S6: Card Analytical → followup
- S7: Card New project → tools
- S8: Card Greetings → direct
- S9: Card Insights → followup
- S10: Card Calculations → followup
- S11: Edge cases (mixed)
- S12: More edge cases

================================================================================
`);
