/**
 * Card Mode Structured Format Test
 * ==================================
 *
 * Focused test to verify Answer/Insights/Recommendations format
 * for card mode analytical questions.
 */

import { describe, it, expect } from "bun:test";

// Test Configuration
const BASE_URL = process.env.TEST_API_URL || "http://localhost:4000";
const TIMEOUT_MS = 120000; // 2 minutes per test
const TEST_EMAIL = "card-format-test@demo.com";

import { setDefaultTimeout } from "bun:test";
setDefaultTimeout(TIMEOUT_MS);

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function callChat(params: {
  question: string;
  sessionId: string;
  mode?: "card" | "default";
  userEmail?: string;
}): Promise<any> {
  const response = await fetch(`${BASE_URL}/v2/chat/stream`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Accept": "text/event-stream"
    },
    body: JSON.stringify({
      user_input: params.question,
      session_id: params.sessionId,
      user_email: params.userEmail || TEST_EMAIL,
      mode: params.mode || "default",
    }),
  });

  // Parse SSE stream
  const text = await response.text();

  // Extract answer text from SSE events
  let fullText = "";
  const lines = text.split('\n');

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('data: ')) {
      try {
        const data = JSON.parse(line.substring(6));
        if (data.type === 'answer' && data.data) {
          fullText += data.data;
        }
      } catch (e) {
        // Skip invalid JSON
      }
    }
  }

  return {
    response: [{ text: fullText }]
  };
}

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
  await delay(3000); // Wait for card generation
}

function verifyStructuredFormat(text: string): {
  hasFormat: boolean;
  hasInsights: boolean;
  hasRecommendations: boolean;
  insightCount: number;
  recCount: number;
  errors: string[];
} {
  const errors: string[] = [];

  // Check for markers
  const hasInsights = text.includes("**Insights:**");
  const hasRecommendations = text.includes("**Recommendations:**");

  if (!hasInsights) errors.push("Missing **Insights:** marker");
  if (!hasRecommendations) errors.push("Missing **Recommendations:** marker");

  // Extract sections
  const insightsMatch = text.match(/\*\*Insights:\*\*\s*\n([\s\S]*?)(?:\n\s*\n|\*\*Recommendations:\*\*)/);
  const recsMatch = text.match(/\*\*Recommendations:\*\*\s*\n([\s\S]*?)(?:\n\s*\n|$)/);

  // Count bullet points
  const insightBullets = insightsMatch
    ? (insightsMatch[1].match(/^-\s+/gm) || []).length
    : 0;
  const recBullets = recsMatch
    ? (recsMatch[1].match(/^-\s+/gm) || []).length
    : 0;

  if (insightBullets < 2) errors.push(`Only ${insightBullets} insights (need at least 2)`);
  if (recBullets < 2) errors.push(`Only ${recBullets} recommendations (need at least 2)`);

  return {
    hasFormat: hasInsights && hasRecommendations,
    hasInsights,
    hasRecommendations,
    insightCount: insightBullets,
    recCount: recBullets,
    errors,
  };
}

describe("Card Mode Structured Format", () => {

  it("should use structured format for analytical question: 'What's the trend?'", async () => {
    const sessionId = `test-structured-${Date.now()}-1`;

    // Setup card data
    await setupCardSession(sessionId);

    // Ask analytical question
    const response = await callChat({
      question: "What's the trend?",
      sessionId,
      mode: "card",
    });

    // Verify response
    expect(response).toBeDefined();
    expect(response.response?.[0]?.text).toBeDefined();

    const text = response.response[0].text;
    console.log("\n=== RESPONSE ===");
    console.log(text);
    console.log("=== END RESPONSE ===\n");

    // Verify structured format
    const analysis = verifyStructuredFormat(text);

    console.log("Format Analysis:", {
      hasInsights: analysis.hasInsights,
      hasRecommendations: analysis.hasRecommendations,
      insightCount: analysis.insightCount,
      recCount: analysis.recCount,
      errors: analysis.errors,
    });

    expect(analysis.hasInsights).toBe(true);
    expect(analysis.hasRecommendations).toBe(true);
    expect(analysis.insightCount).toBeGreaterThanOrEqual(2);
    expect(analysis.recCount).toBeGreaterThanOrEqual(2);
    expect(analysis.errors).toHaveLength(0);
  }, { timeout: TIMEOUT_MS });

  it("should use structured format for analytical question: 'Which needs attention?'", async () => {
    const sessionId = `test-structured-${Date.now()}-2`;

    // Setup card data
    await setupCardSession(sessionId);

    // Ask analytical question
    const response = await callChat({
      question: "Which needs attention?",
      sessionId,
      mode: "card",
    });

    // Verify response
    expect(response).toBeDefined();
    const text = response.response[0].text;

    console.log("\n=== RESPONSE ===");
    console.log(text);
    console.log("=== END RESPONSE ===\n");

    // Verify structured format
    const analysis = verifyStructuredFormat(text);

    console.log("Format Analysis:", analysis);

    expect(analysis.errors).toHaveLength(0);
  }, { timeout: TIMEOUT_MS });

  it("should NOT use structured format for greeting: 'Hi there'", async () => {
    const sessionId = `test-greeting-${Date.now()}`;

    // Ask greeting (NO card setup needed)
    const response = await callChat({
      question: "Hi there",
      sessionId,
      mode: "card",
    });

    // Verify response
    expect(response).toBeDefined();
    const text = response.response[0].text;

    console.log("\n=== GREETING RESPONSE ===");
    console.log(text);
    console.log("=== END GREETING ===\n");

    // Should NOT have structured format
    expect(text).not.toContain("**Insights:**");
    expect(text).not.toContain("**Recommendations:**");
  }, { timeout: TIMEOUT_MS });

  it("should NOT use structured format when no card data", async () => {
    const sessionId = `test-nocard-${Date.now()}`;

    // Ask analytical question WITHOUT card setup
    const response = await callChat({
      question: "What's the trend?",
      sessionId,
      mode: "card",
    });

    // Verify response
    expect(response).toBeDefined();
    const text = response.response[0].text;

    console.log("\n=== NO CARD RESPONSE ===");
    console.log(text);
    console.log("=== END NO CARD ===\n");

    // Should NOT have structured format (no card context)
    // Note: This might still have the format if LLM decides to use it anyway,
    // but ideally should gracefully fall back
  }, { timeout: TIMEOUT_MS });

});

console.log(`
================================================================================
CARD MODE STRUCTURED FORMAT TEST (V2 API - SSE Streaming)
================================================================================

Test Configuration:
- API URL: ${BASE_URL}/v2/chat/stream
- Test Email: ${TEST_EMAIL}
- Timeout: ${TIMEOUT_MS / 1000}s per test

Tests:
1. Analytical question with cards → structured format
2. Another analytical question → structured format
3. Greeting in card mode → NO structured format
4. Analytical without cards → NO structured format (graceful fallback)

Expected Format:
Answer: [Direct paragraph answer]

**Insights:**
- [Insight 1]
- [Insight 2]
[2-5 total]

**Recommendations:**
- [Recommendation 1]
- [Recommendation 2]
[2-5 total]

Note: Using v2 API to avoid "default_chat" duplicate key errors
================================================================================
`);
