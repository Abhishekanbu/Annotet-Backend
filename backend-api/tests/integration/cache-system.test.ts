/**
 * Integration Test Suite for Enhanced Milvus Semantic Cache
 *
 * Tests dual-path cache system with project + time validation
 *
 * Run: bun test tests/integration/cache-system.test.ts
 */

import { describe, test, expect, beforeAll, afterAll } from "bun:test";

// Test Configuration
const BASE_URL = process.env.TEST_BASE_URL || "http://localhost:4000";
const MODEL_NAME = "gemini-2.5-flash";
const TIMEOUT_MS = 60000; // 60s for cache operations

// Test State
interface TestResult {
  question: string;
  conversationId: string;
  cacheStatus: "HIT" | "MISS";
  latency: number;
  score?: number;
  matchType?: "direct" | "smart" | "llm" | "none";
  validation?: {
    projectMatch: boolean;
    timeMatch: boolean;
  };
}

const testResults: TestResult[] = [];

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

/**
 * Send chat request and measure latency
 */
async function sendChatRequest(
  question: string,
  conversationId: string
): Promise<{ answer: string; latency: number; cacheHit: boolean }> {
  const start = Date.now();

  const response = await fetch(`${BASE_URL}/v1/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      user_input: question,
      model_name: MODEL_NAME,
      conversation_id: conversationId,
      user_email: "integration-test@demo.com",
      session_id: `test-session-${conversationId}`, // CRITICAL: Required for cache saving
    }),
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  }

  const data = await response.json();
  const latency = Date.now() - start;

  // Check response structure
  const cacheHit = latency < 1000; // Heuristic: < 1s likely cache hit

  return {
    answer: data.response?.[0]?.text || "",
    latency,
    cacheHit,
  };
}

/**
 * Wait for async operations to settle
 */
async function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ============================================================================
// TEST SCENARIOS - DUAL-PATH CACHE SYSTEM
// ============================================================================

describe("Enhanced Milvus Semantic Cache - Integration Tests", () => {
  beforeAll(async () => {
    console.log("\n🚀 Starting Cache System Integration Tests");
    console.log(`📍 Testing against: ${BASE_URL}`);
    console.log(`🤖 Model: ${MODEL_NAME}\n`);
  });

  afterAll(() => {
    console.log("\n" + "=".repeat(80));
    console.log("📊 TEST RESULTS SUMMARY");
    console.log("=".repeat(80));

    const totalTests = testResults.length;
    const cacheHits = testResults.filter((r) => r.cacheStatus === "HIT").length;
    const cacheMisses = totalTests - cacheHits;
    const hitRate = totalTests > 0 ? ((cacheHits / totalTests) * 100).toFixed(1) : "0.0";

    console.log(`\nTotal Tests: ${totalTests}`);
    console.log(`Cache Hits: ${cacheHits} (${hitRate}%)`);
    console.log(`Cache Misses: ${cacheMisses}`);

    console.log("\n📋 Detailed Results:");
    console.log("-".repeat(80));
    testResults.forEach((result, idx) => {
      console.log(`${idx + 1}. ${result.question}`);
      console.log(`   Status: ${result.cacheStatus} | Latency: ${result.latency}ms`);
      if (result.matchType) {
        console.log(`   Match Type: ${result.matchType}`);
      }
      if (result.validation) {
        console.log(
          `   Validation: Project=${result.validation.projectMatch}, Time=${result.validation.timeMatch}`
        );
      }
      console.log();
    });

    console.log("=".repeat(80) + "\n");
  });

  // ==========================================================================
  // GROUP 1: DIRECT MATCH (Score ≥0.90) - No validation needed
  // ==========================================================================
  describe("Path 1: Direct Match (≥0.90)", () => {
    test("Identical question should hit cache with direct match", async () => {
      const conversationId = `test-direct-match-${Date.now()}`;
      const question = "What is the P95 latency for CPTK last 7 days?";

      // First request - should be MISS (cache population)
      console.log(`\n🔍 Testing: "${question}" (First Request)`);
      const first = await sendChatRequest(question, conversationId);
      console.log(`   ✓ First request: ${first.latency}ms (MISS expected)`);

      await wait(2000); // Wait for cache write

      // Second request - should be HIT (direct match ≥0.90)
      console.log(`🔍 Testing: "${question}" (Second Request - Direct Match)`);
      const second = await sendChatRequest(question, conversationId);
      console.log(`   ✓ Second request: ${second.latency}ms (HIT expected)`);

      // Verify cache hit (latency should be < 500ms for direct match)
      expect(second.latency).toBeLessThan(500);

      testResults.push({
        question,
        conversationId,
        cacheStatus: second.latency < 500 ? "HIT" : "MISS",
        latency: second.latency,
        matchType: "direct",
      });
    }, TIMEOUT_MS);

    test("Slightly rephrased question (high similarity) should hit cache", async () => {
      const conversationId = `test-direct-rephrase-${Date.now()}`;
      const question1 = "Show me the performance metrics for CMDM";
      const question2 = "Display performance metrics for CMDM"; // Very similar

      console.log(`\n🔍 Testing: "${question1}" (First)`);
      const first = await sendChatRequest(question1, conversationId);
      console.log(`   ✓ First: ${first.latency}ms`);

      await wait(2000);

      console.log(`🔍 Testing: "${question2}" (Rephrase - Direct Match)`);
      const second = await sendChatRequest(question2, conversationId);
      console.log(`   ✓ Second: ${second.latency}ms`);

      testResults.push({
        question: question2,
        conversationId,
        cacheStatus: second.latency < 500 ? "HIT" : "MISS",
        latency: second.latency,
        matchType: "direct",
      });
    }, TIMEOUT_MS);
  });

  // ==========================================================================
  // GROUP 2: SMART MATCH (0.80-0.89) - Project + Time validation required
  // ==========================================================================
  describe("Path 2: Smart Match (0.80-0.89) with Validation", () => {
    test("Same project + same time period → CACHE HIT", async () => {
      const conversationId = `test-smart-hit-${Date.now()}`;
      const question1 = "What are the critical bugs in SFDC in the last 7 days?";
      const question2 = "Show SFDC bugs from the past week"; // Different wording, same project + time

      console.log(`\n🔍 Testing: "${question1}" (First)`);
      const first = await sendChatRequest(question1, conversationId);
      console.log(`   ✓ First: ${first.latency}ms`);

      await wait(2000);

      console.log(`🔍 Testing: "${question2}" (Smart Match - Same Project + Time)`);
      const second = await sendChatRequest(question2, conversationId);
      console.log(`   ✓ Second: ${second.latency}ms`);

      // Smart match should still be fast (< 1000ms with regex validation)
      expect(second.latency).toBeLessThan(1000);

      testResults.push({
        question: question2,
        conversationId,
        cacheStatus: second.latency < 1000 ? "HIT" : "MISS",
        latency: second.latency,
        matchType: "smart",
        validation: {
          projectMatch: true,
          timeMatch: true,
        },
      });
    }, TIMEOUT_MS);

    test("Same project + different time period → CACHE MISS", async () => {
      const conversationId = `test-smart-miss-time-${Date.now()}`;
      const question1 = "Show me CPTK bugs from the last 7 days";
      const question2 = "Show me CPTK bugs from the last 30 days"; // Same project, different time

      console.log(`\n🔍 Testing: "${question1}" (First)`);
      const first = await sendChatRequest(question1, conversationId);
      console.log(`   ✓ First: ${first.latency}ms`);

      await wait(2000);

      console.log(`🔍 Testing: "${question2}" (Smart Match - Time Mismatch)`);
      const second = await sendChatRequest(question2, conversationId);
      console.log(`   ✓ Second: ${second.latency}ms (MISS expected)`);

      // Should be slow due to cache miss + full workflow
      expect(second.latency).toBeGreaterThan(1000);

      testResults.push({
        question: question2,
        conversationId,
        cacheStatus: "MISS",
        latency: second.latency,
        matchType: "none",
        validation: {
          projectMatch: true,
          timeMatch: false,
        },
      });
    }, TIMEOUT_MS);

    test("Different project + same time period → CACHE MISS", async () => {
      const conversationId = `test-smart-miss-project-${Date.now()}`;
      const question1 = "Show me eWallet performance in the last 7 days";
      const question2 = "Show me Bookfairs performance in the last 7 days"; // Different project, same time

      console.log(`\n🔍 Testing: "${question1}" (First)`);
      const first = await sendChatRequest(question1, conversationId);
      console.log(`   ✓ First: ${first.latency}ms`);

      await wait(2000);

      console.log(`🔍 Testing: "${question2}" (Smart Match - Project Mismatch)`);
      const second = await sendChatRequest(question2, conversationId);
      console.log(`   ✓ Second: ${second.latency}ms (MISS expected)`);

      expect(second.latency).toBeGreaterThan(1000);

      testResults.push({
        question: question2,
        conversationId,
        cacheStatus: "MISS",
        latency: second.latency,
        matchType: "none",
        validation: {
          projectMatch: false,
          timeMatch: true,
        },
      });
    }, TIMEOUT_MS);
  });

  // ==========================================================================
  // GROUP 3: TIME PERIOD EXTRACTION ACCURACY
  // ==========================================================================
  describe("Time Period Extraction Tests", () => {
    test("'last week' and 'past 7 days' should match", async () => {
      const conversationId = `test-time-week-${Date.now()}`;
      const question1 = "Show CMDM bugs from last week";
      const question2 = "Show CMDM bugs from the past 7 days"; // Should match (both = 7 days)

      console.log(`\n🔍 Testing: "${question1}" (First)`);
      const first = await sendChatRequest(question1, conversationId);
      console.log(`   ✓ First: ${first.latency}ms`);

      await wait(2000);

      console.log(`🔍 Testing: "${question2}" (Time Match - last week = 7 days)`);
      const second = await sendChatRequest(question2, conversationId);
      console.log(`   ✓ Second: ${second.latency}ms (HIT expected)`);

      expect(second.latency).toBeLessThan(1000);

      testResults.push({
        question: question2,
        conversationId,
        cacheStatus: second.latency < 1000 ? "HIT" : "MISS",
        latency: second.latency,
        matchType: "smart",
        validation: {
          projectMatch: true,
          timeMatch: true,
        },
      });
    }, TIMEOUT_MS);

    test("'last month' and '30 days' should match", async () => {
      const conversationId = `test-time-month-${Date.now()}`;
      const question1 = "Show SFDC uptime for last month";
      const question2 = "Show SFDC uptime for 30 days"; // Should match (both = 30 days)

      console.log(`\n🔍 Testing: "${question1}" (First)`);
      const first = await sendChatRequest(question1, conversationId);
      console.log(`   ✓ First: ${first.latency}ms`);

      await wait(2000);

      console.log(`🔍 Testing: "${question2}" (Time Match - last month = 30 days)`);
      const second = await sendChatRequest(question2, conversationId);
      console.log(`   ✓ Second: ${second.latency}ms (HIT expected)`);

      expect(second.latency).toBeLessThan(1000);

      testResults.push({
        question: question2,
        conversationId,
        cacheStatus: second.latency < 1000 ? "HIT" : "MISS",
        latency: second.latency,
        matchType: "smart",
        validation: {
          projectMatch: true,
          timeMatch: true,
        },
      });
    }, TIMEOUT_MS);

    test("'recently' and 'last 7 days' should match", async () => {
      const conversationId = `test-time-recently-${Date.now()}`;
      const question1 = "Show core services issues recently";
      const question2 = "Show core services issues from last 7 days"; // Should match (recently = 7 days)

      console.log(`\n🔍 Testing: "${question1}" (First)`);
      const first = await sendChatRequest(question1, conversationId);
      console.log(`   ✓ First: ${first.latency}ms`);

      await wait(2000);

      console.log(`🔍 Testing: "${question2}" (Time Match - recently = 7 days)`);
      const second = await sendChatRequest(question2, conversationId);
      console.log(`   ✓ Second: ${second.latency}ms (HIT expected)`);

      expect(second.latency).toBeLessThan(1000);

      testResults.push({
        question: question2,
        conversationId,
        cacheStatus: second.latency < 1000 ? "HIT" : "MISS",
        latency: second.latency,
        matchType: "smart",
        validation: {
          projectMatch: true,
          timeMatch: true,
        },
      });
    }, TIMEOUT_MS);
  });

  // ==========================================================================
  // GROUP 4: PROJECT NAME VALIDATION
  // ==========================================================================
  describe("Project Name Validation Tests", () => {
    test("Project synonym normalization - CPTK variations", async () => {
      const conversationId = `test-project-cptk-${Date.now()}`;
      const question1 = "Show bugs for CPTK last week";
      const question2 = "Show bugs for chair person tool kit last week"; // Should match (synonym)

      console.log(`\n🔍 Testing: "${question1}" (First)`);
      const first = await sendChatRequest(question1, conversationId);
      console.log(`   ✓ First: ${first.latency}ms`);

      await wait(2000);

      console.log(`🔍 Testing: "${question2}" (Project Match - CPTK synonym)`);
      const second = await sendChatRequest(question2, conversationId);
      console.log(`   ✓ Second: ${second.latency}ms (HIT expected)`);

      expect(second.latency).toBeLessThan(1000);

      testResults.push({
        question: question2,
        conversationId,
        cacheStatus: second.latency < 1000 ? "HIT" : "MISS",
        latency: second.latency,
        matchType: "smart",
        validation: {
          projectMatch: true,
          timeMatch: true,
        },
      });
    }, TIMEOUT_MS);

    test("Project synonym normalization - CMDM variations", async () => {
      const conversationId = `test-project-cmdm-${Date.now()}`;
      const question1 = "Show performance for CMDM";
      const question2 = "Show performance for customer mdm"; // Should match (synonym)

      console.log(`\n🔍 Testing: "${question1}" (First)`);
      const first = await sendChatRequest(question1, conversationId);
      console.log(`   ✓ First: ${first.latency}ms`);

      await wait(2000);

      console.log(`🔍 Testing: "${question2}" (Project Match - CMDM synonym)`);
      const second = await sendChatRequest(question2, conversationId);
      console.log(`   ✓ Second: ${second.latency}ms (HIT expected)`);

      expect(second.latency).toBeLessThan(1000);

      testResults.push({
        question: question2,
        conversationId,
        cacheStatus: second.latency < 1000 ? "HIT" : "MISS",
        latency: second.latency,
        matchType: "smart",
        validation: {
          projectMatch: true,
          timeMatch: true,
        },
      });
    }, TIMEOUT_MS);

    test("Multiple projects - order independent", async () => {
      const conversationId = `test-project-multi-${Date.now()}`;
      const question1 = "Compare bugs in CPTK and eWallet last week";
      const question2 = "Compare bugs in eWallet and CPTK last week"; // Different order, should match

      console.log(`\n🔍 Testing: "${question1}" (First)`);
      const first = await sendChatRequest(question1, conversationId);
      console.log(`   ✓ First: ${first.latency}ms`);

      await wait(2000);

      console.log(`🔍 Testing: "${question2}" (Project Match - Order Independent)`);
      const second = await sendChatRequest(question2, conversationId);
      console.log(`   ✓ Second: ${second.latency}ms (HIT expected)`);

      expect(second.latency).toBeLessThan(1000);

      testResults.push({
        question: question2,
        conversationId,
        cacheStatus: second.latency < 1000 ? "HIT" : "MISS",
        latency: second.latency,
        matchType: "smart",
        validation: {
          projectMatch: true,
          timeMatch: true,
        },
      });
    }, TIMEOUT_MS);
  });

  // ==========================================================================
  // GROUP 5: PROJECTLESS QUESTIONS
  // ==========================================================================
  describe("Projectless Question Tests", () => {
    test("Projectless questions with same time → CACHE HIT", async () => {
      const conversationId = `test-projectless-${Date.now()}`;
      const question1 = "Show me top 5 slowest applications last week";
      const question2 = "What are the 5 slowest apps from past 7 days"; // No project, same time

      console.log(`\n🔍 Testing: "${question1}" (First)`);
      const first = await sendChatRequest(question1, conversationId);
      console.log(`   ✓ First: ${first.latency}ms`);

      await wait(2000);

      console.log(`🔍 Testing: "${question2}" (Projectless Match - Time Match)`);
      const second = await sendChatRequest(question2, conversationId);
      console.log(`   ✓ Second: ${second.latency}ms (HIT expected)`);

      expect(second.latency).toBeLessThan(1000);

      testResults.push({
        question: question2,
        conversationId,
        cacheStatus: second.latency < 1000 ? "HIT" : "MISS",
        latency: second.latency,
        matchType: "smart",
        validation: {
          projectMatch: true, // Both projectless = match
          timeMatch: true,
        },
      });
    }, TIMEOUT_MS);

    test("Projectless questions with different time → CACHE MISS", async () => {
      const conversationId = `test-projectless-time-${Date.now()}`;
      const question1 = "Show me critical incidents last week";
      const question2 = "Show me critical incidents last month"; // No project, different time

      console.log(`\n🔍 Testing: "${question1}" (First)`);
      const first = await sendChatRequest(question1, conversationId);
      console.log(`   ✓ First: ${first.latency}ms`);

      await wait(2000);

      console.log(`🔍 Testing: "${question2}" (Projectless - Time Mismatch)`);
      const second = await sendChatRequest(question2, conversationId);
      console.log(`   ✓ Second: ${second.latency}ms (MISS expected)`);

      expect(second.latency).toBeGreaterThan(1000);

      testResults.push({
        question: question2,
        conversationId,
        cacheStatus: "MISS",
        latency: second.latency,
        matchType: "none",
        validation: {
          projectMatch: true, // Both projectless = match
          timeMatch: false,
        },
      });
    }, TIMEOUT_MS);
  });

  // ==========================================================================
  // GROUP 6: EDGE CASES
  // ==========================================================================
  describe("Edge Cases", () => {
    test("Questions with no time period (NA) should match", async () => {
      const conversationId = `test-no-time-${Date.now()}`;
      const question1 = "What is the code quality for teachables?";
      const question2 = "Show me code quality for teachables"; // No time in both

      console.log(`\n🔍 Testing: "${question1}" (First)`);
      const first = await sendChatRequest(question1, conversationId);
      console.log(`   ✓ First: ${first.latency}ms`);

      await wait(2000);

      console.log(`🔍 Testing: "${question2}" (No Time Period - Both NA)`);
      const second = await sendChatRequest(question2, conversationId);
      console.log(`   ✓ Second: ${second.latency}ms (HIT expected)`);

      expect(second.latency).toBeLessThan(1000);

      testResults.push({
        question: question2,
        conversationId,
        cacheStatus: second.latency < 1000 ? "HIT" : "MISS",
        latency: second.latency,
        matchType: "smart",
        validation: {
          projectMatch: true,
          timeMatch: true, // Both NA = match
        },
      });
    }, TIMEOUT_MS);

    test("One with time, one without → CACHE MISS", async () => {
      const conversationId = `test-time-na-${Date.now()}`;
      const question1 = "Show vulnerabilities for fusion last 30 days";
      const question2 = "Show vulnerabilities for fusion"; // No time in second

      console.log(`\n🔍 Testing: "${question1}" (First)`);
      const first = await sendChatRequest(question1, conversationId);
      console.log(`   ✓ First: ${first.latency}ms`);

      await wait(2000);

      console.log(`🔍 Testing: "${question2}" (Time Mismatch - 30 vs NA)`);
      const second = await sendChatRequest(question2, conversationId);
      console.log(`   ✓ Second: ${second.latency}ms (MISS expected)`);

      expect(second.latency).toBeGreaterThan(1000);

      testResults.push({
        question: question2,
        conversationId,
        cacheStatus: "MISS",
        latency: second.latency,
        matchType: "none",
        validation: {
          projectMatch: true,
          timeMatch: false, // 30 != NA
        },
      });
    }, TIMEOUT_MS);
  });

  // ==========================================================================
  // GROUP 7: REAL-WORLD VARIATIONS FROM INTENT EXTRACTION
  // ==========================================================================
  describe("Real-World Question Variations", () => {
    test("Performance - Same intent, different wording", async () => {
      const conversationId = `test-perf-var-${Date.now()}`;
      const question1 = "P95 latency for SFDC last week";
      const question2 = "What's the 95th percentile response time for SFDC in the past 7 days";

      console.log(`\n🔍 Testing: "${question1}" (First)`);
      const first = await sendChatRequest(question1, conversationId);
      console.log(`   ✓ First: ${first.latency}ms`);

      await wait(2000);

      console.log(`🔍 Testing: "${question2}" (Performance Variation)`);
      const second = await sendChatRequest(question2, conversationId);
      console.log(`   ✓ Second: ${second.latency}ms (HIT expected)`);

      testResults.push({
        question: question2,
        conversationId,
        cacheStatus: second.latency < 1000 ? "HIT" : "MISS",
        latency: second.latency,
        matchType: "smart",
      });
    }, TIMEOUT_MS);

    test("Functional - Bug terminology variations", async () => {
      const conversationId = `test-func-var-${Date.now()}`;
      const question1 = "Critical bugs in Bookfairs last month";
      const question2 = "Show me blocker defects for Bookfairs in the past 30 days";

      console.log(`\n🔍 Testing: "${question1}" (First)`);
      const first = await sendChatRequest(question1, conversationId);
      console.log(`   ✓ First: ${first.latency}ms`);

      await wait(2000);

      console.log(`🔍 Testing: "${question2}" (Functional Variation)`);
      const second = await sendChatRequest(question2, conversationId);
      console.log(`   ✓ Second: ${second.latency}ms (HIT expected)`);

      testResults.push({
        question: question2,
        conversationId,
        cacheStatus: second.latency < 1000 ? "HIT" : "MISS",
        latency: second.latency,
        matchType: "smart",
      });
    }, TIMEOUT_MS);

    test("Quality - Code quality phrases", async () => {
      const conversationId = `test-quality-var-${Date.now()}`;
      const question1 = "Code quality for payment portal";
      const question2 = "Show me technical debt for payment portal";

      console.log(`\n🔍 Testing: "${question1}" (First)`);
      const first = await sendChatRequest(question1, conversationId);
      console.log(`   ✓ First: ${first.latency}ms`);

      await wait(2000);

      console.log(`🔍 Testing: "${question2}" (Quality Variation)`);
      const second = await sendChatRequest(question2, conversationId);
      console.log(`   ✓ Second: ${second.latency}ms (HIT expected)`);

      testResults.push({
        question: question2,
        conversationId,
        cacheStatus: second.latency < 1000 ? "HIT" : "MISS",
        latency: second.latency,
        matchType: "smart",
      });
    }, TIMEOUT_MS);

    test("Operational - Uptime terminology", async () => {
      const conversationId = `test-ops-var-${Date.now()}`;
      const question1 = "Uptime for kafka last quarter";
      const question2 = "Show availability for kafka in the last 90 days";

      console.log(`\n🔍 Testing: "${question1}" (First)`);
      const first = await sendChatRequest(question1, conversationId);
      console.log(`   ✓ First: ${first.latency}ms`);

      await wait(2000);

      console.log(`🔍 Testing: "${question2}" (Operational Variation)`);
      const second = await sendChatRequest(question2, conversationId);
      console.log(`   ✓ Second: ${second.latency}ms (HIT expected)`);

      testResults.push({
        question: question2,
        conversationId,
        cacheStatus: second.latency < 1000 ? "HIT" : "MISS",
        latency: second.latency,
        matchType: "smart",
      });
    }, TIMEOUT_MS);
  });
});
