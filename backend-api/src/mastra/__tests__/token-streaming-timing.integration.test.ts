/**
 * Token-by-Token Streaming Timing Integration Tests
 *
 * These tests verify that tokens arrive INCREMENTALLY (not all at once).
 * The key difference from existing streaming tests is measuring TIMING between chunks.
 *
 * Prerequisites:
 * 1. Server must be running: bun run dev
 * 2. MCP server must be accessible
 * 3. Database connections must be working
 *
 * Run with:
 *   RUN_INTEGRATION_TESTS=true bun test src/mastra/__tests__/token-streaming-timing.integration.test.ts
 */

import { describe, it, expect } from "bun:test";
import {
  generateConversationId,
  generateSessionId,
} from './test-helpers';

// Skip integration tests unless explicitly enabled
const INTEGRATION_ENABLED = process.env.RUN_INTEGRATION_TESTS === 'true';
const API_URL = process.env.API_URL || 'http://localhost:4000';
const TEST_TIMEOUT = 120000; // 2 minutes for LLM response

const describeIntegration = INTEGRATION_ENABLED ? describe : describe.skip;

// ============================================================================
// TIMING MEASUREMENT HELPERS
// ============================================================================

interface ChunkTiming {
  data: string;
  timestamp: number;
  deltaMs: number;
}

interface TimingResult {
  chunks: ChunkTiming[];
  totalDuration: number;
  tokenCount: number;
}

/**
 * Reads a V1 NDJSON stream and returns timing data for each chunk.
 * This is the key function for measuring incremental delivery.
 */
async function readNDJSONStreamWithTiming(response: Response): Promise<TimingResult> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const chunks: ChunkTiming[] = [];

  const startTime = Date.now();
  let lastChunkTime = startTime;
  let tokenCount = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      const now = Date.now();
      const text = decoder.decode(value, { stream: true });

      // Parse each line (NDJSON format)
      const lines = text.split("\n").filter(Boolean);
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line);
          if (parsed.type === "token" || parsed.type === "answer") {
            tokenCount++;
            chunks.push({
              data: parsed.data,
              timestamp: now,
              deltaMs: now - lastChunkTime
            });
            lastChunkTime = now;
          }
        } catch {
          // Skip non-JSON lines
        }
      }
    }
  } finally {
    reader.releaseLock();
  }

  return {
    chunks,
    totalDuration: Date.now() - startTime,
    tokenCount
  };
}

/**
 * Reads a V2 SSE stream and returns timing data for each chunk.
 */
async function readSSEStreamWithTiming(response: Response): Promise<TimingResult> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const chunks: ChunkTiming[] = [];

  const startTime = Date.now();
  let lastChunkTime = startTime;
  let tokenCount = 0;
  let buffer = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      const now = Date.now();
      buffer += decoder.decode(value, { stream: true });

      // Parse SSE events
      const events = buffer.split("\n\n");
      buffer = events.pop() || ""; // Keep incomplete event in buffer

      for (const event of events) {
        const dataMatch = event.match(/^data: (.+)$/m);
        if (dataMatch) {
          try {
            const parsed = JSON.parse(dataMatch[1]);
            if (parsed.type === "answer" || parsed.type === "token") {
              tokenCount++;
              chunks.push({
                data: parsed.data,
                timestamp: now,
                deltaMs: now - lastChunkTime
              });
              lastChunkTime = now;
            }
          } catch {
            // Skip non-JSON data
          }
        }
      }
    }
  } finally {
    reader.releaseLock();
  }

  return {
    chunks,
    totalDuration: Date.now() - startTime,
    tokenCount
  };
}

// ============================================================================
// TOKEN STREAMING TIMING TESTS
// ============================================================================

describeIntegration("Token-by-Token Streaming Timing Tests", () => {

  describe("V1 NDJSON Streaming - Incremental Delivery", () => {

    it("should receive tokens incrementally, not all at once", async () => {
      const conversationId = generateConversationId("timing-v1-incremental");
      const sessionId = generateSessionId("timing-v1");

      const response = await fetch(`${API_URL}/v1/chat/stream`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          user_input: "Write a short paragraph about software testing best practices",
          model_name: "gpt-4",
          conversation_id: conversationId,
          session_id: sessionId,
          user_email: "test@example.com"
        })
      });

      expect(response.ok).toBe(true);

      const timing = await readNDJSONStreamWithTiming(response);

      console.log(`V1: Received ${timing.tokenCount} tokens over ${timing.totalDuration}ms`);

      // Must have multiple token chunks for a meaningful test
      expect(timing.tokenCount).toBeGreaterThan(5);

      // Calculate token spread (time between first and last token)
      if (timing.chunks.length > 1) {
        const firstTokenTime = timing.chunks[0]?.timestamp || 0;
        const lastTokenTime = timing.chunks[timing.chunks.length - 1]?.timestamp || 0;
        const tokenSpread = lastTokenTime - firstTokenTime;

        console.log(`V1: Token spread: ${tokenSpread}ms (first to last token)`);
        console.log(`V1: First 5 chunk deltas: ${timing.chunks.slice(0, 5).map(c => c.deltaMs).join(", ")}ms`);

        // CRITICAL ASSERTION: Tokens should be spread over time
        // If all tokens arrive at once, spread would be ~0
        // For a real LLM response, expect at least 500ms spread
        expect(tokenSpread).toBeGreaterThan(500);
      }

    }, TEST_TIMEOUT);

    it("should have multiple distinct chunk arrivals", async () => {
      const conversationId = generateConversationId("timing-v1-chunks");
      const sessionId = generateSessionId("timing-v1-chunks");

      const response = await fetch(`${API_URL}/v1/chat/stream`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          user_input: "List 5 programming languages and their main use cases",
          model_name: "gpt-4",
          conversation_id: conversationId,
          session_id: sessionId,
          user_email: "test@example.com"
        })
      });

      expect(response.ok).toBe(true);

      const timing = await readNDJSONStreamWithTiming(response);

      // Count how many chunks arrived with >50ms gap (distinct network reads)
      const distinctArrivals = timing.chunks.filter(c => c.deltaMs > 50).length;

      console.log(`V1: Distinct chunk arrivals (>50ms gap): ${distinctArrivals}`);
      console.log(`V1: Total tokens: ${timing.tokenCount}`);

      // Should have multiple distinct arrivals, not just 1 big batch
      expect(distinctArrivals).toBeGreaterThan(3);

    }, TEST_TIMEOUT);
  });

  describe("V2 SSE Streaming - Incremental Delivery", () => {

    it("should receive SSE tokens incrementally", async () => {
      const conversationId = generateConversationId("timing-v2-incremental");
      const sessionId = generateSessionId("timing-v2");

      const response = await fetch(`${API_URL}/v2/chat/stream`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "text/event-stream"
        },
        body: JSON.stringify({
          user_input: "Explain what an API is in one paragraph",
          model_name: "gpt-4",
          conversation_id: conversationId,
          session_id: sessionId,
          user_email: "test@example.com"
        })
      });

      expect(response.ok).toBe(true);

      const timing = await readSSEStreamWithTiming(response);

      console.log(`V2: Received ${timing.tokenCount} tokens over ${timing.totalDuration}ms`);

      expect(timing.tokenCount).toBeGreaterThan(5);

      // Calculate token spread
      if (timing.chunks.length > 1) {
        const firstTokenTime = timing.chunks[0]?.timestamp || 0;
        const lastTokenTime = timing.chunks[timing.chunks.length - 1]?.timestamp || 0;
        const tokenSpread = lastTokenTime - firstTokenTime;

        console.log(`V2: Token spread: ${tokenSpread}ms`);

        // SSE tokens should also be spread over time
        expect(tokenSpread).toBeGreaterThan(500);
      }

    }, TEST_TIMEOUT);

    it("should have progressive token delivery across time quartiles", async () => {
      const conversationId = generateConversationId("timing-v2-progressive");
      const sessionId = generateSessionId("timing-v2-prog");

      const response = await fetch(`${API_URL}/v2/chat/stream`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "text/event-stream"
        },
        body: JSON.stringify({
          user_input: "Count from 1 to 10 and explain each number",
          model_name: "gpt-4",
          conversation_id: conversationId,
          session_id: sessionId,
          user_email: "test@example.com"
        })
      });

      expect(response.ok).toBe(true);

      const timing = await readSSEStreamWithTiming(response);

      if (timing.chunks.length > 4) {
        // Verify tokens arrived progressively throughout the response
        // Split duration into quartiles and check tokens arrived in each
        const firstTimestamp = timing.chunks[0]?.timestamp || 0;
        const duration = timing.totalDuration;
        const quartile = duration / 4;

        const q1Tokens = timing.chunks.filter(c => c.timestamp - firstTimestamp < quartile).length;
        const q4Tokens = timing.chunks.filter(c => c.timestamp - firstTimestamp >= 3 * quartile).length;

        console.log(`V2: Tokens in Q1 (0-25%): ${q1Tokens}`);
        console.log(`V2: Tokens in Q4 (75-100%): ${q4Tokens}`);

        // Both early and late quartiles should have tokens (progressive delivery)
        expect(q1Tokens).toBeGreaterThan(0);
        expect(q4Tokens).toBeGreaterThan(0);
      }

    }, TEST_TIMEOUT);
  });

  describe("Streaming vs Buffered Comparison", () => {

    it("should confirm tokens do NOT all arrive in first read", async () => {
      const conversationId = generateConversationId("timing-buffered-check");
      const sessionId = generateSessionId("timing-buffered");

      const response = await fetch(`${API_URL}/v1/chat/stream`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          user_input: "What is machine learning and how does it work?",
          model_name: "gpt-4",
          conversation_id: conversationId,
          session_id: sessionId,
          user_email: "test@example.com"
        })
      });

      expect(response.ok).toBe(true);

      const timing = await readNDJSONStreamWithTiming(response);

      if (timing.tokenCount > 0 && timing.chunks.length > 0) {
        // If buffered: First chunk would contain nearly ALL tokens
        // If streaming: Tokens distributed across many chunks
        const firstChunkTimestamp = timing.chunks[0]?.timestamp;
        const firstChunkTokens = timing.chunks.filter(
          c => c.timestamp === firstChunkTimestamp
        ).length;

        const firstChunkPercentage = (firstChunkTokens / timing.tokenCount) * 100;

        console.log(`First chunk contains ${firstChunkTokens}/${timing.tokenCount} tokens (${firstChunkPercentage.toFixed(1)}%)`);

        // With proper streaming, first chunk should NOT contain most tokens
        // Allowing 30% since initial buffering might group a few tokens
        expect(firstChunkPercentage).toBeLessThan(30);
      }

    }, TEST_TIMEOUT);

    it("should show timing differences between consecutive tokens", async () => {
      const conversationId = generateConversationId("timing-consecutive");
      const sessionId = generateSessionId("timing-consec");

      const response = await fetch(`${API_URL}/v1/chat/stream`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          user_input: "Explain the difference between REST and GraphQL APIs",
          model_name: "gpt-4",
          conversation_id: conversationId,
          session_id: sessionId,
          user_email: "test@example.com"
        })
      });

      expect(response.ok).toBe(true);

      const timing = await readNDJSONStreamWithTiming(response);

      // Calculate statistics on inter-token timing
      const deltas = timing.chunks.map(c => c.deltaMs).filter(d => d > 0);

      if (deltas.length > 0) {
        const avgDelta = deltas.reduce((sum, d) => sum + d, 0) / deltas.length;
        const maxDelta = Math.max(...deltas);
        const minDelta = Math.min(...deltas);

        console.log(`Inter-token timing stats:`);
        console.log(`  Average: ${avgDelta.toFixed(2)}ms`);
        console.log(`  Min: ${minDelta}ms`);
        console.log(`  Max: ${maxDelta}ms`);
        console.log(`  Total deltas > 0: ${deltas.length}`);

        // With real streaming, we should see variation in timing
        // Not all deltas should be 0 (which would indicate batching)
        expect(deltas.length).toBeGreaterThan(timing.tokenCount * 0.1); // At least 10% have measurable gaps
      }

    }, TEST_TIMEOUT);
  });
});
