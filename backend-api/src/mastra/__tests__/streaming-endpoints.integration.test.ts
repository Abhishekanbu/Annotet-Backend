/**
 * Integration Tests for Streaming Endpoints
 *
 * REAL HTTP requests to running server (localhost:4000).
 * Tests both /v1/chat/stream (NDJSON) and /v2/chat/stream (SSE) endpoints.
 *
 * Prerequisites:
 * 1. Server must be running: bun run dev
 * 2. MCP server must be accessible
 * 3. Database connections must be working
 *
 * Run with:
 *   RUN_INTEGRATION_TESTS=true bun test src/mastra/__tests__/streaming-endpoints.integration.test.ts
 */

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import {
  generateConversationId as generateConversationIdHelper,
  generateSessionId,
  cleanupAllTestData
} from './test-helpers';

// Skip integration tests unless explicitly enabled
const INTEGRATION_ENABLED = process.env.RUN_INTEGRATION_TESTS === 'true';
const API_URL = process.env.API_URL || 'http://localhost:4000';
const TIMEOUT = 60000; // 60 seconds per test

const describeIntegration = INTEGRATION_ENABLED ? describe : describe.skip;

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

/**
 * Available projects for random selection to avoid cache hits
 */
const TEST_PROJECTS = ['sfdc', 'cmdm', 'ewallet', 'nwri', 'core services'];

/**
 * Get a random project from the list
 */
function getRandomProject(): string {
  return TEST_PROJECTS[Math.floor(Math.random() * TEST_PROJECTS.length)]!;
}

/**
 * Get two different random projects for comparison queries
 */
function getTwoRandomProjects(): [string, string] {
  const shuffled = [...TEST_PROJECTS].sort(() => Math.random() - 0.5);
  return [shuffled[0]!, shuffled[1]!];
}

/**
 * Generate unique conversation ID with timestamp to avoid conflicts
 * Now uses centralized helper from test-helpers.ts
 */
function generateConversationId(prefix: string): string {
  return generateConversationIdHelper(prefix);
}

/**
 * Query templates for different question types
 * Based on PROMPT_INTENT_N_QUESTYPE classification rules
 */
const QUERY_TEMPLATES = {
  // "detailed" type - single project queries, rankings, aggregations
  detailed: [
    (project: string) => `What is the performance of ${project}?`,
    (project: string) => `Show me all vulnerabilities in ${project}`,
    (project: string) => `What are the bugs in ${project}?`,
    (project: string) => `Show me code quality metrics for ${project}`,
  ],
  // "comparison" type - comparing 2+ specific named projects
  comparison: [
    (p1: string, p2: string) => `Compare bugs in ${p1} vs ${p2}`,
    (p1: string, p2: string) => `What are the differences in performance between ${p1} and ${p2}?`,
    (p1: string, p2: string) => `Show me the vulnerability comparison for ${p1} and ${p2}`,
    (p1: string, p2: string) => `${p1} vs ${p2} in terms of code quality`,
  ],
  // "direct" type - general knowledge, no tool calls needed
  direct: [
    () => "What does APM stand for?",
    () => "Explain what P95 latency means",
    () => "What is the difference between APM and RUM?",
    () => "How do you calculate defect leakage?",
  ],
  // "greeting" - classified as "direct" classification, triggers StepGreetingResponse
  greeting: [
    () => "Hello, how are you?",
    () => "Hi there!",
    () => "Thanks for your help!",
    () => "Good morning!",
  ],
};

/**
 * Parse NDJSON stream into array of parsed objects
 */
function parseNDJSONStream(text: string): any[] {
  return text
    .trim()
    .split('\n')
    .filter(line => line.trim())
    .map(line => JSON.parse(line));
}

/**
 * Parse SSE stream into array of events
 */
function parseSSEStream(text: string): Array<{ event: string; data: any }> {
  const events: Array<{ event: string; data: any }> = [];
  const eventBlocks = text.split('\n\n').filter(block => block.trim());

  for (const block of eventBlocks) {
    const lines = block.split('\n');
    let eventType = '';
    let eventData: any = null;

    for (const line of lines) {
      if (line.startsWith('event: ')) {
        eventType = line.substring(7);
      } else if (line.startsWith('data: ')) {
        try {
          eventData = JSON.parse(line.substring(6));
        } catch {
          eventData = line.substring(6);
        }
      }
    }

    if (eventType && eventData) {
      events.push({ event: eventType, data: eventData });
    }
  }

  return events;
}

/**
 * Read full stream response as text
 */
async function readStream(response: Response): Promise<string> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let fullOutput = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    fullOutput += decoder.decode(value, { stream: true });
  }

  return fullOutput;
}

// ============================================================================
// DATABASE CLEANUP
// ============================================================================

// Cleanup all test data after all tests complete
if (INTEGRATION_ENABLED) {
  afterAll(async () => {
    try {
      console.log('\n🧹 Cleaning up test data from database...');
      const deletedCount = await cleanupAllTestData();
      console.log(`✅ Cleaned up ${deletedCount} test records`);
    } catch (error) {
      console.error('⚠️ Cleanup failed:', error);
    }
  });
}

// ============================================================================
// HEALTH CHECK TESTS
// ============================================================================

describeIntegration("Health Check", () => {
  beforeAll(async () => {
    console.log(`\n🔍 Testing API at: ${API_URL}`);
  });

  it("should verify server is running", async () => {
    const response = await fetch(`${API_URL}/v1/ping`);
    expect(response.ok).toBe(true);
    const text = await response.text();
    expect(text).toContain("pong");
  });
});

// ============================================================================
// /v1/chat/stream - NDJSON INTEGRATION TESTS (5+ tests)
// ============================================================================

describeIntegration("/v1/chat/stream (NDJSON Format)", () => {
  it("[NDJSON-1] Simple greeting query should return valid NDJSON", async () => {
    const response = await fetch(`${API_URL}/v1/chat/stream`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/x-ndjson'
      },
      body: JSON.stringify({
        user_input: "Hello, how are you?",
        model_name: "gemini-2.5-flash",
        conversation_id: "test-ndjson-greeting-001",
        session_id: generateSessionId("ndjson-greeting-001"),
      })
    });

    expect(response.ok).toBe(true);
    expect(response.headers.get('Content-Type')).toContain('application/x-ndjson');

    const fullOutput = await readStream(response);
    const lines = fullOutput.trim().split('\n');

    expect(lines.length).toBeGreaterThan(0);

    // Validate NDJSON format
    lines.forEach(line => {
      expect(() => JSON.parse(line)).not.toThrow();
      const parsed = JSON.parse(line);
      expect(parsed).toHaveProperty('type');
      expect(['token', 'status', 'chart', 'table', 'error']).toContain(parsed.type);
    });

    console.log(`✅ [NDJSON-1] Received ${lines.length} NDJSON messages`);
  }, TIMEOUT);

  it("[NDJSON-2] Complex tool-based query should execute workflow", async () => {
    const response = await fetch(`${API_URL}/v1/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_input: "Show me critical bugs in CPTK",
        model_name: "gpt-4.1",
        conversation_id: "test-ndjson-complex-001",
        session_id: generateSessionId("ndjson-complex-001"),
        user_email: "test@demo.com"
      })
    });

    expect(response.ok).toBe(true);

    const fullOutput = await readStream(response);
    const lines = fullOutput.trim().split('\n');
    const chunks = lines.map(line => JSON.parse(line));

    // Should have progress updates
    const progressChunks = chunks.filter(c => c.type === 'status');
    expect(progressChunks.length).toBeGreaterThan(0);

    // Should have answer tokens
    const tokenChunks = chunks.filter(c => c.type === 'token');
    expect(tokenChunks.length).toBeGreaterThan(0);

    // May have chart/table data
    const chartChunks = chunks.filter(c => c.type === 'chart');
    const tableChunks = chunks.filter(c => c.type === 'table');

    console.log(`✅ [NDJSON-2] Received: ${tokenChunks.length} tokens, ${progressChunks.length} progress, ${chartChunks.length} charts, ${tableChunks.length} tables`);
  }, TIMEOUT * 2); // 120s timeout

  it("[NDJSON-3] Cache hit should return cached response", async () => {
    const query = "What is 2 + 2?";

    // First request (cache miss)
    const firstResponse = await fetch(`${API_URL}/v1/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_input: query,
        model_name: "gemini-2.5-flash",
        conversation_id: "test-ndjson-cache-first-001",
        session_id: generateSessionId("ndjson-cache-first-001"),
        user_email: "test@demo.com"
      })
    });

    await readStream(firstResponse); // Consume first stream

    // Wait for cache write (fire-and-forget)
    await new Promise(resolve => setTimeout(resolve, 2000));

    // Second request (should hit cache)
    const secondResponse = await fetch(`${API_URL}/v1/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_input: query,
        model_name: "gemini-2.5-flash",
        conversation_id: "test-ndjson-cache-second-001",
        session_id: generateSessionId("ndjson-cache-second-001"),
        user_email: "test@demo.com"
      })
    });

    const fullOutput = await readStream(secondResponse);
    const chunks = parseNDJSONStream(fullOutput);

    // Cache hit should have "Retrieving cached response..." progress
    const cacheProgress = chunks.find(c =>
      c.type === 'status' && c.data.toLowerCase().includes('cached')
    );
    expect(cacheProgress).toBeDefined();

    console.log(`✅ [NDJSON-3] Cache hit detected with ${chunks.length} messages`);
  }, TIMEOUT * 2);

  it("[NDJSON-4] Complex tool query should have detailed response", async () => {
    const response = await fetch(`${API_URL}/v1/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_input: "Show me all critical and high severity bugs in CPTK with their details",
        model_name: "gpt-4.1",
        conversation_id: "test-ndjson-detailed-001",
        session_id: generateSessionId("ndjson-detailed-001"),
        user_email: "test@demo.com"
      })
    });

    const fullOutput = await readStream(response);
    const chunks = parseNDJSONStream(fullOutput);

    // Should have status messages
    const statusChunks = chunks.filter(c => c.type === 'status');
    expect(statusChunks.length).toBeGreaterThan(0);

    // Should have some response (tokens, tables, or charts)
    const responseChunks = chunks.filter(c => ['token', 'table', 'chart'].includes(c.type));
    expect(responseChunks.length).toBeGreaterThan(0);

    console.log(`✅ [NDJSON-4] Detailed tool query: ${statusChunks.length} status, ${responseChunks.length} response chunks`);
  }, TIMEOUT * 2);

  it("[NDJSON-5] Error handling should work gracefully", async () => {
    const response = await fetch(`${API_URL}/v1/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_input: "", // Empty input should be rejected
        model_name: "gemini-2.5-flash",
        conversation_id: "test-ndjson-error-001",
        session_id: generateSessionId("ndjson-error-001"),
      })
    });

    // Should return 400 Bad Request due to validation error
    expect(response.ok).toBe(false);
    expect(response.status).toBe(400);

    console.log(`✅ [NDJSON-5] Empty input properly rejected with status ${response.status}`);
  }, TIMEOUT);

  it("[NDJSON-6] Unicode emoji query should be handled correctly", async () => {
    const response = await fetch(`${API_URL}/v1/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_input: "Hello 👋 Can you help me? 🙏",
        model_name: "gemini-2.5-flash",
        conversation_id: "test-ndjson-unicode-001",
        session_id: generateSessionId("ndjson-unicode-001"),
      })
    });

    expect(response.ok).toBe(true);

    const fullOutput = await readStream(response);
    const chunks = parseNDJSONStream(fullOutput);
    const tokenChunks = chunks.filter(c => c.type === 'token');

    expect(tokenChunks.length).toBeGreaterThan(0);

    console.log(`✅ [NDJSON-6] Unicode emoji query handled successfully`);
  }, TIMEOUT);
});

// ============================================================================
// /v2/chat/stream - SSE INTEGRATION TESTS (5+ tests)
// ============================================================================

describeIntegration("/v2/chat/stream (SSE Format)", () => {
  it("[SSE-1] Simple greeting query should return valid SSE", async () => {
    const response = await fetch(`${API_URL}/v2/chat/stream`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'text/event-stream'
      },
      body: JSON.stringify({
        user_input: "Hello, how are you?",
        model_name: "gemini-2.5-flash",
        conversation_id: "test-sse-greeting-001",
        session_id: generateSessionId("sse-greeting-001"),
      })
    });

    expect(response.ok).toBe(true);
    expect(response.headers.get('Content-Type')).toContain('text/event-stream');

    const fullOutput = await readStream(response);
    const events = parseSSEStream(fullOutput);

    expect(events.length).toBeGreaterThan(0);

    // Should have end event
    const endEvent = events.find(e => e.event === 'end');
    expect(endEvent).toBeDefined();
    expect(endEvent?.data.type).toBe('end');

    console.log(`✅ [SSE-1] Received ${events.length} SSE events (including end event)`);
  }, TIMEOUT);

  it("[SSE-2] Complex tool-based query should execute workflow", async () => {
    const response = await fetch(`${API_URL}/v2/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_input: "Show me performance of CMDM",
        model_name: "gpt-4.1",
        conversation_id: "test-sse-complex-001",
        session_id: generateSessionId("sse-complex-001"),
      })
    });

    expect(response.ok).toBe(true);

    const fullOutput = await readStream(response);
    const events = parseSSEStream(fullOutput);

    // Should have progress events
    const progressEvents = events.filter(e => e.event === 'progress');
    expect(progressEvents.length).toBeGreaterThan(0);

    // Should have message events (answer chunks)
    const messageEvents = events.filter(e => e.event === 'message');
    expect(messageEvents.length).toBeGreaterThan(0);

    // Should have end event
    const endEvent = events.find(e => e.event === 'end');
    expect(endEvent).toBeDefined();

    console.log(`✅ [SSE-2] Received: ${messageEvents.length} messages, ${progressEvents.length} progress events, end event: ${!!endEvent}`);
  }, TIMEOUT * 2);

  it("[SSE-3] Cache hit should return cached response with end event", async () => {
    const query = "What is 5 + 5?";

    // First request
    const firstResponse = await fetch(`${API_URL}/v2/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_input: query,
        model_name: "gemini-2.5-flash",
        conversation_id: "test-sse-cache-first-001",
        session_id: generateSessionId("sse-cache-first-001"),
        user_email: "test@demo.com"
      })
    });

    await readStream(firstResponse);

    // Wait for cache write
    await new Promise(resolve => setTimeout(resolve, 2000));

    // Second request (cache hit)
    const secondResponse = await fetch(`${API_URL}/v2/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_input: query,
        model_name: "gemini-2.5-flash",
        conversation_id: "test-sse-cache-second-001",
        session_id: generateSessionId("sse-cache-second-001"),
        user_email: "test@demo.com"
      })
    });

    const fullOutput = await readStream(secondResponse);
    const events = parseSSEStream(fullOutput);

    // Should have cached progress
    const cacheProgress = events.find(e =>
      e.event === 'progress' && e.data?.data?.toLowerCase().includes('cached')
    );
    expect(cacheProgress).toBeDefined();

    // Must have end event
    const endEvent = events.find(e => e.event === 'end');
    expect(endEvent).toBeDefined();

    console.log(`✅ [SSE-3] Cache hit with ${events.length} events (including end)`);
  }, TIMEOUT * 2);

  it("[SSE-4] Complex tool query should have detailed response with end event", async () => {
    const response = await fetch(`${API_URL}/v2/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_input: "Show me all vulnerabilities in SFDC including severity breakdown and package details",
        model_name: "gpt-4.1",
        conversation_id: "test-sse-detailed-001",
        session_id: generateSessionId("sse-detailed-001"),
        user_email: "test@demo.com"
      })
    });

    const fullOutput = await readStream(response);
    const events = parseSSEStream(fullOutput);

    // Should have progress events
    const progressEvents = events.filter(e => e.event === 'progress');
    expect(progressEvents.length).toBeGreaterThan(0);

    // Should have message events (answer, table, or chart)
    const messageEvents = events.filter(e => e.event === 'message');
    expect(messageEvents.length).toBeGreaterThan(0);

    // Must have end event
    const endEvent = events.find(e => e.event === 'end');
    expect(endEvent).toBeDefined();

    console.log(`✅ [SSE-4] Detailed tool query: ${progressEvents.length} progress, ${messageEvents.length} messages, end event: ${!!endEvent}`);
  }, TIMEOUT * 2);

  it("[SSE-5] Invalid input should be rejected", async () => {
    const response = await fetch(`${API_URL}/v2/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_input: "", // Empty input
        model_name: "gemini-2.5-flash",
        conversation_id: "test-sse-error-001",
        session_id: generateSessionId("sse-error-001"),
      })
    });

    expect(response.ok).toBe(false);
    expect(response.status).toBe(400);

    console.log(`✅ [SSE-5] Empty input properly rejected with status ${response.status}`);
  }, TIMEOUT);

  it("[SSE-6] Chinese character query should work", async () => {
    const response = await fetch(`${API_URL}/v2/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_input: "你好，世界",
        model_name: "gemini-2.5-flash",
        conversation_id: "test-sse-chinese-001",
        session_id: generateSessionId("sse-chinese-001"),
      })
    });

    expect(response.ok).toBe(true);

    const fullOutput = await readStream(response);
    const events = parseSSEStream(fullOutput);

    // Should have end event
    const endEvent = events.find(e => e.event === 'end');
    expect(endEvent).toBeDefined();

    console.log(`✅ [SSE-6] Chinese characters handled with ${events.length} events`);
  }, TIMEOUT);
});

// ============================================================================
// CONCURRENT REQUEST TESTS (2 tests)
// ============================================================================

describeIntegration("Concurrent Requests", () => {
  it("[CONCURRENT-1] Should handle 5 parallel NDJSON requests", async () => {
    const requests = Array.from({ length: 5 }, (_, i) =>
      fetch(`${API_URL}/v1/chat/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          user_input: `Test parallel NDJSON request ${i}`,
          model_name: "gemini-2.5-flash",
          conversation_id: `test-parallel-ndjson-${i}`
        })
      })
    );

    const responses = await Promise.all(requests);

    responses.forEach((response, i) => {
      expect(response.ok).toBe(true);
      expect(response.headers.get('Content-Type')).toContain('application/x-ndjson');
    });

    console.log(`✅ [CONCURRENT-1] All 5 parallel NDJSON requests succeeded`);
  }, TIMEOUT * 2);

  it("[CONCURRENT-2] Should handle 5 parallel SSE requests", async () => {
    const requests = Array.from({ length: 5 }, (_, i) =>
      fetch(`${API_URL}/v2/chat/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          user_input: `Test parallel SSE request ${i}`,
          model_name: "gemini-2.5-flash",
          conversation_id: `test-parallel-sse-${i}`
        })
      })
    );

    const responses = await Promise.all(requests);

    responses.forEach((response, i) => {
      expect(response.ok).toBe(true);
      expect(response.headers.get('Content-Type')).toContain('text/event-stream');
    });

    console.log(`✅ [CONCURRENT-2] All 5 parallel SSE requests succeeded`);
  }, TIMEOUT * 2);
});

// ============================================================================
// SPECIAL CHARACTER TESTS (3+ tests)
// ============================================================================

describeIntegration("Special Characters", () => {
  it("[SPECIAL-1] Should handle Unicode emojis in query", async () => {
    const response = await fetch(`${API_URL}/v1/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_input: "Hello 👋 Can you help me? 🙏",
        model_name: "gemini-2.5-flash",
        conversation_id: "test-emoji-ndjson",
        session_id: generateSessionId("emoji-ndjson"),
      })
    });

    expect(response.ok).toBe(true);

    const fullOutput = await readStream(response);
    const chunks = parseNDJSONStream(fullOutput);

    expect(chunks.length).toBeGreaterThan(0);

    console.log(`✅ [SPECIAL-1] Emoji query handled (NDJSON)`);
  }, TIMEOUT);

  it("[SPECIAL-2] Should handle Chinese characters in SSE", async () => {
    const response = await fetch(`${API_URL}/v2/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_input: "你好，世界。请帮助我。",
        model_name: "gemini-2.5-flash",
        conversation_id: "test-chinese-sse",
        session_id: generateSessionId("chinese-sse"),
      })
    });

    expect(response.ok).toBe(true);

    const fullOutput = await readStream(response);
    const events = parseSSEStream(fullOutput);

    // Should have end event
    const endEvent = events.find(e => e.event === 'end');
    expect(endEvent).toBeDefined();

    console.log(`✅ [SPECIAL-2] Chinese query handled (SSE) with ${events.length} events`);
  }, TIMEOUT);

  it("[SPECIAL-3] Should handle very long query (1500+ chars)", async () => {
    const longQuery = "Please explain " + "this topic in great detail ".repeat(50);

    const response = await fetch(`${API_URL}/v1/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_input: longQuery,
        model_name: "gemini-2.5-flash",
        conversation_id: "test-long-query",
        session_id: generateSessionId("long-query"),
      })
    });

    expect(response.ok).toBe(true);

    console.log(`✅ [SPECIAL-3] Long query (${longQuery.length} chars) handled successfully`);
  }, TIMEOUT);

  it("[SPECIAL-4] Should handle query with newlines and quotes", async () => {
    const complexQuery = 'Show me "critical" bugs\nFor project: CPTK\nWith status: "Open"';

    const response = await fetch(`${API_URL}/v2/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_input: complexQuery,
        model_name: "gemini-2.5-flash",
        conversation_id: "test-complex-chars",
        session_id: generateSessionId("complex-chars"),
      })
    });

    expect(response.ok).toBe(true);

    console.log(`✅ [SPECIAL-4] Complex character query handled (SSE)`);
  }, TIMEOUT);
});

// ============================================================================
// FORMAT COMPARISON TESTS (1 test)
// ============================================================================

describeIntegration("Format Comparison", () => {
  it("[COMPARISON-1] Both endpoints should return equivalent business logic", async () => {
    const testQuestion = "Compare bugs in CPTK vs SFDC";

    // Test NDJSON endpoint
    const ndjsonResponse = await fetch(`${API_URL}/v1/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_input: testQuestion,
        model_name: "gemini-2.5-flash",
        conversation_id: "test-comparison-ndjson",
        session_id: generateSessionId("comparison-ndjson"),
        user_email: "test@demo.com"
      })
    });

    const ndjsonOutput = await readStream(ndjsonResponse);
    const ndjsonMessages = parseNDJSONStream(ndjsonOutput);
    const ndjsonHasStatus = ndjsonMessages.some(msg => msg.type === "status");
    const ndjsonHasResponse = ndjsonMessages.some(msg => ['token', 'table', 'chart'].includes(msg.type));

    // Test SSE endpoint
    const sseResponse = await fetch(`${API_URL}/v2/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_input: testQuestion,
        model_name: "gemini-2.5-flash",
        conversation_id: "test-comparison-sse",
        session_id: generateSessionId("comparison-sse"),
        user_email: "test@demo.com"
      })
    });

    const sseOutput = await readStream(sseResponse);
    const sseEvents = parseSSEStream(sseOutput);
    const sseHasProgress = sseEvents.some(evt => evt.event === "progress");
    const sseHasMessage = sseEvents.some(evt => evt.event === "message");
    const sseHasEnd = sseEvents.some(evt => evt.event === "end");

    // Both should have status/progress updates
    expect(ndjsonHasStatus).toBe(true);
    expect(sseHasProgress).toBe(true);

    // Both should have response data
    expect(ndjsonHasResponse).toBe(true);
    expect(sseHasMessage).toBe(true);

    // SSE should have end event
    expect(sseHasEnd).toBe(true);

    console.log(`✅ [COMPARISON-1] Both endpoints returned equivalent business logic (NDJSON: ${ndjsonMessages.length} msgs, SSE: ${sseEvents.length} events)`);
  }, TIMEOUT * 3);
});

// ============================================================================
// QUESTION TYPE STREAMING TESTS - v1 NDJSON
// Tests for: detailed, comparison, direct, greeting modes
// Uses random project selection to avoid cache hits
// ============================================================================

describeIntegration("Question Type Streaming - v1 NDJSON", () => {
  it("[QTYPE-V1-1] DETAILED type query should stream text tokens", async () => {
    const project = getRandomProject();
    const queryFn = QUERY_TEMPLATES.detailed[Math.floor(Math.random() * QUERY_TEMPLATES.detailed.length)]!;
    const query = queryFn(project);

    console.log(`Testing DETAILED type with query: "${query}"`);

    const response = await fetch(`${API_URL}/v1/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_input: query,
        model_name: "gpt-4.1",
        conversation_id: generateConversationId("qtype-v1-detailed"),
        user_email: "test@demo.com"
      })
    });

    expect(response.ok).toBe(true);

    const fullOutput = await readStream(response);
    const chunks = parseNDJSONStream(fullOutput);

    // DETAILED type MUST have token chunks (this was already working)
    const tokenChunks = chunks.filter(c => c.type === 'token');
    expect(tokenChunks.length).toBeGreaterThan(0);

    // Should have status updates
    const statusChunks = chunks.filter(c => c.type === 'status');
    expect(statusChunks.length).toBeGreaterThan(0);

    console.log(`✅ [QTYPE-V1-1] DETAILED: ${tokenChunks.length} tokens, ${statusChunks.length} status`);
  }, TIMEOUT * 2);

  it("[QTYPE-V1-2] COMPARISON type query should stream text tokens (FIX VERIFIED)", async () => {
    const [project1, project2] = getTwoRandomProjects();
    const queryFn = QUERY_TEMPLATES.comparison[Math.floor(Math.random() * QUERY_TEMPLATES.comparison.length)]!;
    const query = queryFn(project1, project2);

    console.log(`Testing COMPARISON type with query: "${query}"`);

    const response = await fetch(`${API_URL}/v1/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_input: query,
        model_name: "gpt-4.1",
        conversation_id: generateConversationId("qtype-v1-comparison"),
        user_email: "test@demo.com"
      })
    });

    expect(response.ok).toBe(true);

    const fullOutput = await readStream(response);
    const chunks = parseNDJSONStream(fullOutput);

    // COMPARISON type MUST have token chunks (THIS IS THE FIX!)
    const tokenChunks = chunks.filter(c => c.type === 'token');
    expect(tokenChunks.length).toBeGreaterThan(0);

    // Should have status updates
    const statusChunks = chunks.filter(c => c.type === 'status');
    expect(statusChunks.length).toBeGreaterThan(0);

    console.log(`✅ [QTYPE-V1-2] COMPARISON: ${tokenChunks.length} tokens, ${statusChunks.length} status (FIX VERIFIED)`);
  }, TIMEOUT * 3);

  it("[QTYPE-V1-3] DIRECT type query (general knowledge) should stream text tokens", async () => {
    const queryFn = QUERY_TEMPLATES.direct[Math.floor(Math.random() * QUERY_TEMPLATES.direct.length)]!;
    const query = queryFn();

    console.log(`Testing DIRECT type with query: "${query}"`);

    const response = await fetch(`${API_URL}/v1/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_input: query,
        model_name: "gemini-2.5-flash",
        conversation_id: generateConversationId("qtype-v1-direct")
      })
    });

    expect(response.ok).toBe(true);

    const fullOutput = await readStream(response);
    const chunks = parseNDJSONStream(fullOutput);

    // DIRECT type should have token chunks
    const tokenChunks = chunks.filter(c => c.type === 'token');
    expect(tokenChunks.length).toBeGreaterThan(0);

    console.log(`✅ [QTYPE-V1-3] DIRECT: ${tokenChunks.length} tokens`);
  }, TIMEOUT);

  it("[QTYPE-V1-4] GREETING should stream text tokens", async () => {
    const queryFn = QUERY_TEMPLATES.greeting[Math.floor(Math.random() * QUERY_TEMPLATES.greeting.length)]!;
    const query = queryFn();

    console.log(`Testing GREETING with query: "${query}"`);

    const response = await fetch(`${API_URL}/v1/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_input: query,
        model_name: "gemini-2.5-flash",
        conversation_id: generateConversationId("qtype-v1-greeting")
      })
    });

    expect(response.ok).toBe(true);

    const fullOutput = await readStream(response);
    const chunks = parseNDJSONStream(fullOutput);

    // GREETING should have token chunks
    const tokenChunks = chunks.filter(c => c.type === 'token');
    expect(tokenChunks.length).toBeGreaterThan(0);

    console.log(`✅ [QTYPE-V1-4] GREETING: ${tokenChunks.length} tokens`);
  }, TIMEOUT);
});

// ============================================================================
// QUESTION TYPE STREAMING TESTS - v2 SSE
// Tests for: detailed, comparison, direct, greeting modes
// Uses random project selection to avoid cache hits
// ============================================================================

describeIntegration("Question Type Streaming - v2 SSE", () => {
  it("[QTYPE-V2-1] DETAILED type query should stream message events", async () => {
    const project = getRandomProject();
    const queryFn = QUERY_TEMPLATES.detailed[Math.floor(Math.random() * QUERY_TEMPLATES.detailed.length)]!;
    const query = queryFn(project);

    console.log(`Testing DETAILED type (SSE) with query: "${query}"`);

    const response = await fetch(`${API_URL}/v2/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_input: query,
        model_name: "gpt-4.1",
        conversation_id: generateConversationId("qtype-v2-detailed"),
        user_email: "test@demo.com"
      })
    });

    expect(response.ok).toBe(true);

    const fullOutput = await readStream(response);
    const events = parseSSEStream(fullOutput);

    // DETAILED type MUST have message events (this was already working)
    const messageEvents = events.filter(e => e.event === 'message');
    expect(messageEvents.length).toBeGreaterThan(0);

    // Should have progress events
    const progressEvents = events.filter(e => e.event === 'progress');
    expect(progressEvents.length).toBeGreaterThan(0);

    // Must have end event
    const endEvent = events.find(e => e.event === 'end');
    expect(endEvent).toBeDefined();

    console.log(`✅ [QTYPE-V2-1] DETAILED: ${messageEvents.length} messages, ${progressEvents.length} progress`);
  }, TIMEOUT * 2);

  it("[QTYPE-V2-2] COMPARISON type query should stream message events (FIX VERIFIED)", async () => {
    const [project1, project2] = getTwoRandomProjects();
    const queryFn = QUERY_TEMPLATES.comparison[Math.floor(Math.random() * QUERY_TEMPLATES.comparison.length)]!;
    const query = queryFn(project1, project2);

    console.log(`Testing COMPARISON type (SSE) with query: "${query}"`);

    const response = await fetch(`${API_URL}/v2/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_input: query,
        model_name: "gpt-4.1",
        conversation_id: generateConversationId("qtype-v2-comparison"),
        user_email: "test@demo.com"
      })
    });

    expect(response.ok).toBe(true);

    const fullOutput = await readStream(response);
    const events = parseSSEStream(fullOutput);

    // COMPARISON type MUST have message events (THIS IS THE FIX!)
    const messageEvents = events.filter(e => e.event === 'message');
    expect(messageEvents.length).toBeGreaterThan(0);

    // Should have progress events
    const progressEvents = events.filter(e => e.event === 'progress');
    expect(progressEvents.length).toBeGreaterThan(0);

    // Must have end event
    const endEvent = events.find(e => e.event === 'end');
    expect(endEvent).toBeDefined();

    console.log(`✅ [QTYPE-V2-2] COMPARISON: ${messageEvents.length} messages, ${progressEvents.length} progress (FIX VERIFIED)`);
  }, TIMEOUT * 3);

  it("[QTYPE-V2-3] DIRECT type query (general knowledge) should stream message events", async () => {
    const queryFn = QUERY_TEMPLATES.direct[Math.floor(Math.random() * QUERY_TEMPLATES.direct.length)]!;
    const query = queryFn();

    console.log(`Testing DIRECT type (SSE) with query: "${query}"`);

    const response = await fetch(`${API_URL}/v2/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_input: query,
        model_name: "gemini-2.5-flash",
        conversation_id: generateConversationId("qtype-v2-direct")
      })
    });

    expect(response.ok).toBe(true);

    const fullOutput = await readStream(response);
    const events = parseSSEStream(fullOutput);

    // DIRECT type should have message events
    const messageEvents = events.filter(e => e.event === 'message');
    expect(messageEvents.length).toBeGreaterThan(0);

    // Must have end event
    const endEvent = events.find(e => e.event === 'end');
    expect(endEvent).toBeDefined();

    console.log(`✅ [QTYPE-V2-3] DIRECT: ${messageEvents.length} messages`);
  }, TIMEOUT);

  it("[QTYPE-V2-4] GREETING should stream message events", async () => {
    const queryFn = QUERY_TEMPLATES.greeting[Math.floor(Math.random() * QUERY_TEMPLATES.greeting.length)]!;
    const query = queryFn();

    console.log(`Testing GREETING (SSE) with query: "${query}"`);

    const response = await fetch(`${API_URL}/v2/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_input: query,
        model_name: "gemini-2.5-flash",
        conversation_id: generateConversationId("qtype-v2-greeting")
      })
    });

    expect(response.ok).toBe(true);

    const fullOutput = await readStream(response);
    const events = parseSSEStream(fullOutput);

    // GREETING should have message events
    const messageEvents = events.filter(e => e.event === 'message');
    expect(messageEvents.length).toBeGreaterThan(0);

    // Must have end event
    const endEvent = events.find(e => e.event === 'end');
    expect(endEvent).toBeDefined();

    console.log(`✅ [QTYPE-V2-4] GREETING: ${messageEvents.length} messages`);
  }, TIMEOUT);
});

// ============================================================================
// STREAMING CONSISTENCY VERIFICATION TESTS
// Ensures all question types stream consistently across v1 and v2
// ============================================================================

describeIntegration("Streaming Consistency Across Question Types", () => {
  it("[CONSISTENCY-1] All question types should stream tokens in v1", async () => {
    const project = getRandomProject();
    const [p1, p2] = getTwoRandomProjects();

    const queries = [
      { type: 'detailed', query: `Show me bugs in ${project}` },
      { type: 'comparison', query: `Compare performance of ${p1} vs ${p2}` },
      { type: 'greeting', query: 'Hello there!' },
    ];

    const results: { type: string; tokenCount: number }[] = [];

    for (const { type, query } of queries) {
      const response = await fetch(`${API_URL}/v1/chat/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          user_input: query,
          model_name: type === 'greeting' ? 'gemini-2.5-flash' : 'gpt-4.1',
          conversation_id: generateConversationId(`consistency-v1-${type}`),
          user_email: "test@demo.com"
        })
      });

      const fullOutput = await readStream(response);
      const chunks = parseNDJSONStream(fullOutput);
      const tokenCount = chunks.filter(c => c.type === 'token').length;

      results.push({ type, tokenCount });

      // ALL types must stream tokens
      expect(tokenCount).toBeGreaterThan(0);
    }

    console.log('✅ [CONSISTENCY-1] All v1 question types streamed tokens:');
    results.forEach(r => console.log(`   - ${r.type}: ${r.tokenCount} tokens`));
  }, TIMEOUT * 4);

  it("[CONSISTENCY-2] All question types should stream messages in v2", async () => {
    const project = getRandomProject();
    const [p1, p2] = getTwoRandomProjects();

    const queries = [
      { type: 'detailed', query: `What are vulnerabilities in ${project}?` },
      { type: 'comparison', query: `${p1} vs ${p2} code quality` },
      { type: 'greeting', query: 'Thanks for helping!' },
    ];

    const results: { type: string; messageCount: number }[] = [];

    for (const { type, query } of queries) {
      const response = await fetch(`${API_URL}/v2/chat/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          user_input: query,
          model_name: type === 'greeting' ? 'gemini-2.5-flash' : 'gpt-4.1',
          conversation_id: generateConversationId(`consistency-v2-${type}`),
          user_email: "test@demo.com"
        })
      });

      const fullOutput = await readStream(response);
      const events = parseSSEStream(fullOutput);
      const messageCount = events.filter(e => e.event === 'message').length;

      results.push({ type, messageCount });

      // ALL types must stream messages
      expect(messageCount).toBeGreaterThan(0);

      // ALL must have end event
      const endEvent = events.find(e => e.event === 'end');
      expect(endEvent).toBeDefined();
    }

    console.log('✅ [CONSISTENCY-2] All v2 question types streamed messages:');
    results.forEach(r => console.log(`   - ${r.type}: ${r.messageCount} messages`));
  }, TIMEOUT * 4);

  it("[CONSISTENCY-3] v1 and v2 should both stream for comparison query", async () => {
    const [p1, p2] = getTwoRandomProjects();
    const query = `Compare ${p1} vs ${p2}`;

    // v1 NDJSON
    const v1Response = await fetch(`${API_URL}/v1/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_input: query,
        model_name: "gpt-4.1",
        conversation_id: generateConversationId("consistency-v1v2-comparison"),
        user_email: "test@demo.com"
      })
    });

    const v1Output = await readStream(v1Response);
    const v1Chunks = parseNDJSONStream(v1Output);
    const v1Tokens = v1Chunks.filter(c => c.type === 'token').length;

    // v2 SSE
    const v2Response = await fetch(`${API_URL}/v2/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_input: query,
        model_name: "gpt-4.1",
        conversation_id: generateConversationId("consistency-v1v2-comparison-sse"),
        user_email: "test@demo.com"
      })
    });

    const v2Output = await readStream(v2Response);
    const v2Events = parseSSEStream(v2Output);
    const v2Messages = v2Events.filter(e => e.event === 'message').length;

    // Both must stream content
    expect(v1Tokens).toBeGreaterThan(0);
    expect(v2Messages).toBeGreaterThan(0);

    console.log(`✅ [CONSISTENCY-3] Comparison query streams on both:`);
    console.log(`   - v1 NDJSON: ${v1Tokens} tokens`);
    console.log(`   - v2 SSE: ${v2Messages} messages`);
  }, TIMEOUT * 4);
});

// ============================================================================
// NON-STREAMING ENDPOINT TESTS
// Verify /v1/chat JSON endpoint works for all question types
// ============================================================================

describeIntegration("Non-Streaming /v1/chat JSON Endpoint", () => {
  it("[JSON-1] DETAILED type should return complete JSON response", async () => {
    const project = getRandomProject();
    const query = `What is the performance of ${project}?`;

    const response = await fetch(`${API_URL}/v1/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_input: query,
        model_name: "gpt-4.1",
        conversation_id: generateConversationId("json-detailed"),
        user_email: "test@demo.com"
      })
    });

    expect(response.ok).toBe(true);

    const json = await response.json();
    expect(json).toHaveProperty('response');
    expect(Array.isArray(json.response)).toBe(true);
    expect(json.response.length).toBeGreaterThan(0);
    expect(json.response[0]).toHaveProperty('text');
    expect(json.response[0].text.length).toBeGreaterThan(0);

    console.log(`✅ [JSON-1] DETAILED: Received JSON with text length ${json.response[0].text.length}`);
  }, TIMEOUT * 2);

  it("[JSON-2] COMPARISON type should return complete JSON response", async () => {
    const [p1, p2] = getTwoRandomProjects();
    const query = `Compare bugs in ${p1} vs ${p2}`;

    const response = await fetch(`${API_URL}/v1/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_input: query,
        model_name: "gpt-4.1",
        conversation_id: generateConversationId("json-comparison"),
        user_email: "test@demo.com"
      })
    });

    expect(response.ok).toBe(true);

    const json = await response.json();
    expect(json).toHaveProperty('response');
    expect(Array.isArray(json.response)).toBe(true);
    expect(json.response.length).toBeGreaterThan(0);
    expect(json.response[0]).toHaveProperty('text');
    expect(json.response[0].text.length).toBeGreaterThan(0);

    console.log(`✅ [JSON-2] COMPARISON: Received JSON with text length ${json.response[0].text.length}`);
  }, TIMEOUT * 3);

  it("[JSON-3] GREETING should return complete JSON response", async () => {
    const query = "Hello, how can you help me?";

    const response = await fetch(`${API_URL}/v1/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_input: query,
        model_name: "gemini-2.5-flash",
        conversation_id: generateConversationId("json-greeting")
      })
    });

    expect(response.ok).toBe(true);

    const json = await response.json();
    expect(json).toHaveProperty('response');
    expect(Array.isArray(json.response)).toBe(true);
    expect(json.response.length).toBeGreaterThan(0);
    expect(json.response[0]).toHaveProperty('text');
    expect(json.response[0].text.length).toBeGreaterThan(0);

    console.log(`✅ [JSON-3] GREETING: Received JSON with text length ${json.response[0].text.length}`);
  }, TIMEOUT);
});

// ============================================================================
// TEST SUMMARY
// ============================================================================

console.log(`
✅ Integration Test Suite - Comprehensive Streaming Tests

Test Coverage:
- Health Check: 1 test
- NDJSON Endpoint (/v1/chat/stream): 6 tests
- SSE Endpoint (/v2/chat/stream): 6 tests
- Concurrent Requests: 2 tests
- Special Characters: 4 tests
- Format Comparison: 1 test
- Question Type Streaming v1 (DETAILED, COMPARISON, DIRECT, GREETING): 4 tests
- Question Type Streaming v2 (DETAILED, COMPARISON, DIRECT, GREETING): 4 tests
- Streaming Consistency Verification: 3 tests
- Non-Streaming JSON Endpoint: 3 tests

TOTAL: 34 integration tests

Key Tests for Streaming Fix Verification:
- [QTYPE-V1-2] COMPARISON type v1 streaming (FIX VERIFIED)
- [QTYPE-V2-2] COMPARISON type v2 streaming (FIX VERIFIED)
- [CONSISTENCY-3] v1 and v2 both stream for comparison queries

Projects used (random selection to avoid cache): sfdc, cmdm, ewallet, nwri, core services

Run with:
  1. Start server: bun run dev
  2. Run tests: RUN_INTEGRATION_TESTS=true bun test src/mastra/__tests__/streaming-endpoints.integration.test.ts
`);
