/**
 * ID Validation Integration Tests
 * =================================
 *
 * Tests to verify API correctly enforces session_id and conversation_id requirements
 * based on endpoint type and mode parameter.
 *
 * Key Test Scenarios:
 * 1. mode='card' requires valid session_id (not "session_test")
 * 2. Auto-generation of conversation_id if missing
 * 3. Bypass mode with conversation_id="session_test"
 * 4. Both IDs accepted for chat endpoints
 */

import { describe, it, expect, afterAll } from "bun:test";
import { cleanupAllTestData, generateConversationId, generateSessionId } from './test-helpers';

const API_URL = process.env.TEST_API_URL || "http://localhost:4000";
const TIMEOUT = 30000;
const INTEGRATION_ENABLED = process.env.INTEGRATION_TEST !== 'false';

const describeIntegration = INTEGRATION_ENABLED ? describe : describe.skip;

// ============================================================================
// Test Suite
// ============================================================================

describeIntegration("ID Validation - API Requirements", () => {

  // --------------------------------------------------------------------------
  // Card Mode Tests - Requires valid session_id
  // --------------------------------------------------------------------------

  it("[CARD-1] mode='card' should reject missing session_id", async () => {
    const response = await fetch(`${API_URL}/v1/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        user_input: "Show me CPTK bugs",
        model_name: "gemini-2.5-flash",
        mode: "card",
        conversation_id: generateConversationId("card-reject-test"),
        // session_id: MISSING
      }),
    });

    expect(response.status).toBe(400);
    const data = await response.json();
    expect(data.error).toContain("session_id is required for mode='card'");
  }, TIMEOUT);

  it("[CARD-2] mode='card' should reject session_id='session_test'", async () => {
    const response = await fetch(`${API_URL}/v1/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        user_input: "Show me CPTK bugs",
        model_name: "gemini-2.5-flash",
        mode: "card",
        conversation_id: generateConversationId("card-bypass-reject"),
        session_id: "session_test", // ❌ Invalid for card mode
      }),
    });

    expect(response.status).toBe(400);
    const data = await response.json();
    expect(data.error).toContain("session_id");
    expect(data.error).toContain("cannot be 'session_test'");
  }, TIMEOUT);

  it("[CARD-3] mode='card' should accept valid session_id", async () => {
    const response = await fetch(`${API_URL}/v1/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        user_input: "Show me CPTK bugs",
        model_name: "gemini-2.5-flash",
        mode: "card",
        conversation_id: generateConversationId("card-valid-test"),
        session_id: generateSessionId("card-valid"), // ✅ Valid
      }),
    });

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.is_response_success).toBe(true);
  }, TIMEOUT);

  // --------------------------------------------------------------------------
  // Conversation ID Auto-Generation Tests
  // --------------------------------------------------------------------------

  it("[GEN-1] should auto-generate conversation_id if missing (default mode)", async () => {
    const response = await fetch(`${API_URL}/v1/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        user_input: "Hello",
        model_name: "gemini-2.5-flash",
        mode: "default",
        session_id: generateSessionId("auto-gen-test"),
        // conversation_id: MISSING (should auto-generate)
      }),
    });

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.conversation_id).toBeDefined();
    expect(data.conversation_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i); // UUID format
  }, TIMEOUT);

  it("[GEN-2] should preserve provided conversation_id (default mode)", async () => {
    const providedConvId = generateConversationId("preserve-test");

    const response = await fetch(`${API_URL}/v1/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        user_input: "Hello",
        model_name: "gemini-2.5-flash",
        mode: "default",
        conversation_id: providedConvId, // ✅ Should be preserved
        session_id: generateSessionId("preserve-test"),
      }),
    });

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.conversation_id).toBe(providedConvId);
  }, TIMEOUT);

  // --------------------------------------------------------------------------
  // Bypass Mode Tests - conversation_id="session_test"
  // --------------------------------------------------------------------------

  it("[BYPASS-1] bypass mode with conversation_id='session_test' should skip DB", async () => {
    const response = await fetch(`${API_URL}/v1/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        user_input: "Test bypass mode",
        model_name: "gemini-2.5-flash",
        conversation_id: "session_test", // ✅ Bypass mode trigger
        mode: "default",
      }),
    });

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.is_response_success).toBe(true);

    // Note: Cannot directly verify DB write was skipped, but request should succeed
  }, TIMEOUT);

  it("[BYPASS-2] bypass mode with conversation_id='default_conversation' should skip DB", async () => {
    const response = await fetch(`${API_URL}/v1/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        user_input: "Test default bypass",
        model_name: "gemini-2.5-flash",
        conversation_id: "default_conversation", // ✅ Another bypass trigger
        mode: "default",
      }),
    });

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.is_response_success).toBe(true);
  }, TIMEOUT);

  // --------------------------------------------------------------------------
  // Both IDs Accepted - Normal Operation
  // --------------------------------------------------------------------------

  it("[BOTH-1] default mode should accept both session_id and conversation_id", async () => {
    const response = await fetch(`${API_URL}/v1/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        user_input: "Test both IDs",
        model_name: "gemini-2.5-flash",
        mode: "default",
        conversation_id: generateConversationId("both-ids-test"),
        session_id: generateSessionId("both-ids-test"),
      }),
    });

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.is_response_success).toBe(true);
    expect(data.conversation_id).toBeDefined();
  }, TIMEOUT);

  it("[BOTH-2] streaming endpoint (v1/chat/stream) should accept both IDs", async () => {
    const response = await fetch(`${API_URL}/v1/chat/stream`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept": "application/x-ndjson"
      },
      body: JSON.stringify({
        user_input: "Test streaming with both IDs",
        model_name: "gemini-2.5-flash",
        conversation_id: generateConversationId("stream-both-ids"),
        session_id: generateSessionId("stream-both-ids"),
      }),
    });

    expect(response.ok).toBe(true);
    expect(response.headers.get('Content-Type')).toContain('application/x-ndjson');
  }, TIMEOUT);

  it("[BOTH-3] SSE endpoint (v2/chat/stream) should accept both IDs", async () => {
    const response = await fetch(`${API_URL}/v2/chat/stream`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept": "text/event-stream"
      },
      body: JSON.stringify({
        user_input: "Test SSE with both IDs",
        model_name: "gemini-2.5-flash",
        conversation_id: generateConversationId("sse-both-ids"),
        session_id: generateSessionId("sse-both-ids"),
      }),
    });

    expect(response.ok).toBe(true);
    expect(response.headers.get('Content-Type')).toContain('text/event-stream');
  }, TIMEOUT);

  // --------------------------------------------------------------------------
  // Edge Cases
  // --------------------------------------------------------------------------

  it("[EDGE-1] should handle empty string conversation_id (auto-generate)", async () => {
    const response = await fetch(`${API_URL}/v1/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        user_input: "Test empty conv ID",
        model_name: "gemini-2.5-flash",
        conversation_id: "", // Empty string (should auto-generate)
        session_id: generateSessionId("empty-conv-id"),
      }),
    });

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.conversation_id).toBeDefined();
    expect(data.conversation_id).not.toBe("");
  }, TIMEOUT);

  it("[EDGE-2] should handle null conversation_id (auto-generate)", async () => {
    const response = await fetch(`${API_URL}/v1/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        user_input: "Test null conv ID",
        model_name: "gemini-2.5-flash",
        conversation_id: null, // null (should auto-generate)
        session_id: generateSessionId("null-conv-id"),
      }),
    });

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.conversation_id).toBeDefined();
    expect(data.conversation_id).not.toBeNull();
  }, TIMEOUT);

});

// ============================================================================
// Database Cleanup
// ============================================================================

if (INTEGRATION_ENABLED) {
  afterAll(async () => {
    try {
      console.log('\n🧹 Cleaning up ID validation test data...');
      const deletedCount = await cleanupAllTestData();
      console.log(`✅ Cleaned up ${deletedCount} test records`);
    } catch (error) {
      console.error('⚠️ Cleanup failed:', error);
    }
  });
}
