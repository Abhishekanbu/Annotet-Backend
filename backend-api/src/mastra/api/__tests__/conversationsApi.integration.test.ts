/**
 * Integration Tests for Conversations API - Two-Phase Design
 *
 * Tests the /v1/conversations/list endpoint which supports TWO modes:
 * - LIST MODE: Returns lightweight conversation list (IDs + names, NO messages)
 * - DETAIL MODE: Returns full message history for a specific conversation
 */

import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { v4 as uuidv4 } from "uuid";
import { getPostgresSessionClient } from "../../databases/PostgresSessionClient";

// Test users
const TEST_USER_A = "conv-test-user-a@demo.com";
const TEST_USER_B = "conv-test-user-b@demo.com";
const TEST_USER_NO_CONV = "conv-test-user-noconv@demo.com";

// Test conversation IDs
let conversationId1: string;
let conversationId2: string;
let conversationId3: string;

// Test message IDs for cleanup
const testMessageIds: string[] = [];

describe("POST /v1/conversations/list - Two-Phase API Tests", () => {

  beforeAll(async () => {
    console.log("[IntegrationTest] Setting up test conversations...");

    conversationId1 = uuidv4();
    conversationId2 = uuidv4();
    conversationId3 = uuidv4();

    const pgSessionClient = getPostgresSessionClient();

    // ============================================================================
    // USER A - 2 conversations
    // ============================================================================

    // Conversation 1: 3 messages with BOTH chat and card answers
    for (let i = 0; i < 3; i++) {
      const messageId = uuidv4();
      testMessageIds.push(messageId);

      await pgSessionClient.insertSession({
        id: messageId,
        session_id: `test-session-${conversationId1}`,
        user_email: TEST_USER_A,
        conversation_id: conversationId1,
        question: `What are the critical bugs in CMDM? (msg ${i + 1})`,
        answer: `CMDM has ${5 - i} critical bugs that require immediate attention. The bugs are mainly in the authentication module.`,
        session_expire_ts: new Date(Date.now() + 24 * 60 * 60 * 1000), // 24hr from now
        metadata: {
          tools: [
            { toolName: "jira_jira_query_natural_language", toolData: { critical: 5 - i } }
          ],
          cache_hit: false,
          cache_entry_id: uuidv4(),
          projects: ["CMDM", "schl cmdm"],
          time_period: "last 7 days",
          cards: [
            {
              cardId: uuidv4(),
              cardType: "functional",
              projectName: "CMDM",
              timePeriod: 7,
              generatedAt: new Date().toISOString(),
              rawData: {
                metrics: { total_bugs: 5 - i, critical_bugs: 2 },
                dataframe: [{ id: 1, severity: "critical", summary: "Auth bug" }]
              },
              toolsUsed: ["jira"],
              uiCard: { title: "CMDM Functional Quality" }
            }
          ]
        }
      });

      // Small delay to ensure different created_at timestamps
      await new Promise(resolve => setTimeout(resolve, 100));
    }

    // Conversation 2: 2 messages with ONLY chat answers (no cards)
    for (let i = 0; i < 2; i++) {
      const messageId = uuidv4();
      testMessageIds.push(messageId);

      await pgSessionClient.insertSession({
        id: messageId,
        session_id: `test-session-${conversationId2}`,
        user_email: TEST_USER_A,
        conversation_id: conversationId2,
        question: `What is the P95 latency of SFDC? (msg ${i + 1})`,
        answer: `The P95 latency for SFDC is ${1200 + i * 100}ms, which is within acceptable limits.`,
        session_expire_ts: new Date(Date.now() + 24 * 60 * 60 * 1000),
        metadata: {
          tools: [
            { toolName: "datadog_query_datadog_natural_language", toolData: { latency: 1200 + i * 100 } }
          ],
          cache_hit: false,
          projects: ["SFDC"],
          time_period: "last 30 days"
          // NO cards array
        }
      });

      await new Promise(resolve => setTimeout(resolve, 100));
    }

    // ============================================================================
    // USER B - 1 conversation with OLD session (missing projects/time_period)
    // ============================================================================

    const messageIdB = uuidv4();
    testMessageIds.push(messageIdB);

    await pgSessionClient.insertSession({
      id: messageIdB,
      session_id: `test-session-${conversationId3}`,
      user_email: TEST_USER_B,
      conversation_id: conversationId3,
      question: "Show me vulnerability trends",
      answer: "Here are the vulnerability trends for the last quarter.",
      session_expire_ts: new Date(Date.now() + 24 * 60 * 60 * 1000),
      metadata: {
        tools: [
          { toolName: "snyk_get_issues_for_projectID", toolData: { critical: 10 } }
        ],
        cache_hit: false
        // NO projects, NO time_period, NO cards (old session format)
      }
    });

    console.log(`[IntegrationTest] Created ${testMessageIds.length} test messages`);
    console.log(`[IntegrationTest] Conversation IDs: ${conversationId1}, ${conversationId2}, ${conversationId3}`);
  });

  afterAll(async () => {
    console.log("[IntegrationTest] Cleaning up test data...");

    const pgSessionClient = getPostgresSessionClient();

    // Delete all test messages
    for (const messageId of testMessageIds) {
      try {
        const pool = await pgSessionClient.getPGPool();
        const client = await pool.connect();
        try {
          await client.query(
            'DELETE FROM annotetreporting.user_sessions WHERE id = $1',
            [messageId]
          );
        } finally {
          client.release();
        }
      } catch (error) {
        console.error(`[IntegrationTest] Failed to delete message ${messageId}:`, error);
      }
    }

    console.log("[IntegrationTest] Cleanup complete");
  });

  // ============================================================================
  // LIST MODE TESTS (No conversation_id - returns lightweight list)
  // ============================================================================

  test("LIST MODE: USER A - Should return 2 conversations without messages", async () => {
    const response = await fetch("http://localhost:4000/v1/conversations/list", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        user_email: TEST_USER_A,
        limit: 10
      })
    });

    expect(response.status).toBe(200);

    const body = await response.json();
    console.log("[Test] User A LIST Response:", JSON.stringify(body, null, 2));

    // Validate LIST mode response structure
    expect(body.status).toBe("success");
    expect(body.mode).toBe("list");
    expect(body.user_email).toBe(TEST_USER_A);
    expect(body.total_conversations).toBe(2);
    expect(body.conversations).toHaveLength(2);
    expect(body.timestamp).toBeTruthy();
    expect(body).toHaveProperty("next_cursor");
    expect(body).toHaveProperty("has_more");

    // Validate lightweight conversation items (NO messages field)
    const conversations = body.conversations;
    conversations.forEach((conv: any) => {
      expect(conv).toHaveProperty("conversation_id");
      expect(conv).toHaveProperty("name");
      expect(conv).toHaveProperty("message_count");
      expect(conv).toHaveProperty("first_activity");
      expect(conv).toHaveProperty("last_activity");
      // LIST mode should NOT include messages
      expect(conv).not.toHaveProperty("messages");
    });

    // Find our test conversations
    const conv1 = conversations.find((c: any) => c.conversation_id === conversationId1);
    const conv2 = conversations.find((c: any) => c.conversation_id === conversationId2);

    expect(conv1).toBeTruthy();
    expect(conv1.message_count).toBe(3);
    expect(conv1.name).toContain("critical bugs");

    expect(conv2).toBeTruthy();
    expect(conv2.message_count).toBe(2);
    expect(conv2.name).toContain("P95 latency");
  });

  test("LIST MODE: Should support cursor-based pagination", async () => {
    // First request - get first page
    const response1 = await fetch("http://localhost:4000/v1/conversations/list", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        user_email: TEST_USER_A,
        limit: 1
      })
    });

    expect(response1.status).toBe(200);
    const body1 = await response1.json();

    expect(body1.mode).toBe("list");
    expect(body1.conversations).toHaveLength(1);
    expect(body1.has_more).toBe(true);
    expect(body1.next_cursor).toBeTruthy();

    // Second request - use cursor to get next page
    const response2 = await fetch("http://localhost:4000/v1/conversations/list", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        user_email: TEST_USER_A,
        limit: 1,
        cursor: body1.next_cursor
      })
    });

    expect(response2.status).toBe(200);
    const body2 = await response2.json();

    expect(body2.mode).toBe("list");
    expect(body2.conversations).toHaveLength(1);
    // Should be a different conversation
    expect(body2.conversations[0].conversation_id).not.toBe(body1.conversations[0].conversation_id);
  });

  test("LIST MODE: USER NO CONV - Should return empty conversations array", async () => {
    const response = await fetch("http://localhost:4000/v1/conversations/list", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        user_email: TEST_USER_NO_CONV,
        limit: 10
      })
    });

    expect(response.status).toBe(200);

    const body = await response.json();
    console.log("[Test] No Conv User Response:", JSON.stringify(body, null, 2));

    expect(body.status).toBe("success");
    expect(body.mode).toBe("list");
    expect(body.user_email).toBe(TEST_USER_NO_CONV);
    expect(body.total_conversations).toBe(0);
    expect(body.conversations).toBeInstanceOf(Array);
    expect(body.conversations).toHaveLength(0);
    expect(body.has_more).toBe(false);
  });

  test("LIST MODE: Should order conversations by last_activity DESC", async () => {
    const response = await fetch("http://localhost:4000/v1/conversations/list", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        user_email: TEST_USER_A,
        limit: 10
      })
    });

    expect(response.status).toBe(200);

    const body = await response.json();
    const conversations = body.conversations;

    // Verify conversations are ordered by last_activity DESC
    for (let i = 0; i < conversations.length - 1; i++) {
      const current = new Date(conversations[i].last_activity);
      const next = new Date(conversations[i + 1].last_activity);
      expect(current.getTime()).toBeGreaterThanOrEqual(next.getTime());
    }
  });

  // ============================================================================
  // DETAIL MODE TESTS (With conversation_id - returns full messages)
  // ============================================================================

  test("DETAIL MODE: Should return full message history for conversation", async () => {
    const response = await fetch("http://localhost:4000/v1/conversations/list", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        user_email: TEST_USER_A,
        conversation_id: conversationId1,
        limit: 10,
        include_metadata: false
      })
    });

    expect(response.status).toBe(200);

    const body = await response.json();
    console.log("[Test] DETAIL Mode Response:", JSON.stringify(body, null, 2));

    // Validate DETAIL mode response structure
    expect(body.status).toBe("success");
    expect(body.mode).toBe("detail");
    expect(body.user_email).toBe(TEST_USER_A);
    expect(body).toHaveProperty("conversation");
    expect(body.timestamp).toBeTruthy();

    // Validate conversation with messages
    const conv = body.conversation;
    expect(conv.conversation_id).toBe(conversationId1);
    expect(conv.name).toContain("critical bugs");
    expect(conv.message_count).toBe(3);
    expect(conv.messages).toHaveLength(3);

    // Validate message structure
    conv.messages.forEach((msg: any) => {
      expect(msg).toHaveProperty("message_id");
      expect(msg).toHaveProperty("question");
      expect(msg).toHaveProperty("timestamp");
      expect(msg).toHaveProperty("feedback_score");
      expect(msg).toHaveProperty("chat_answer");
      expect(msg).toHaveProperty("card_answers");

      // Validate chat_answer
      expect(msg.chat_answer).toBeTruthy();
      expect(msg.chat_answer.answer).toContain("critical bugs");
      expect(msg.chat_answer.tools_used).toContain("jira_jira_query_natural_language");
      expect(msg.chat_answer.projects).toContain("CMDM");
      expect(msg.chat_answer.time_period).toBe("last 7 days");

      // Validate card_answers
      expect(msg.card_answers).toBeInstanceOf(Array);
      expect(msg.card_answers.length).toBeGreaterThan(0);
      expect(msg.card_answers[0].card_type).toBe("functional");
      expect(msg.card_answers[0].project_name).toBe("CMDM");
      // Should NOT include full metadata (include_metadata=false)
      expect(msg.card_answers[0].metrics).toBeUndefined();
    });
  });

  test("DETAIL MODE: Should include full metadata when requested", async () => {
    const response = await fetch("http://localhost:4000/v1/conversations/list", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        user_email: TEST_USER_A,
        conversation_id: conversationId1,
        limit: 10,
        include_metadata: true // Request full metadata
      })
    });

    expect(response.status).toBe(200);

    const body = await response.json();
    expect(body.status).toBe("success");
    expect(body.mode).toBe("detail");

    // Validate that full metadata is included
    const firstMsg = body.conversation.messages[0];
    expect(firstMsg.card_answers).toBeInstanceOf(Array);
    expect(firstMsg.card_answers.length).toBeGreaterThan(0);

    // Should include full metadata fields
    expect(firstMsg.card_answers[0]).toHaveProperty("metrics");
    expect(firstMsg.card_answers[0]).toHaveProperty("dataframe_rows");
    expect(firstMsg.card_answers[0]).toHaveProperty("ui_blocks");
    expect(firstMsg.card_answers[0].metrics).toHaveProperty("total_bugs");
  });

  test("DETAIL MODE: Should return chat-only messages (no cards)", async () => {
    const response = await fetch("http://localhost:4000/v1/conversations/list", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        user_email: TEST_USER_A,
        conversation_id: conversationId2,
        limit: 10,
        include_metadata: false
      })
    });

    expect(response.status).toBe(200);

    const body = await response.json();
    expect(body.mode).toBe("detail");

    const conv = body.conversation;
    expect(conv.message_count).toBe(2);
    expect(conv.messages).toHaveLength(2);

    // Validate chat-only messages (no cards)
    conv.messages.forEach((msg: any) => {
      expect(msg.chat_answer).toBeTruthy();
      expect(msg.chat_answer.answer).toContain("P95 latency");
      expect(msg.chat_answer.tools_used).toContain("datadog_query_datadog_natural_language");
      expect(msg.chat_answer.projects).toContain("SFDC");

      // Should have EMPTY card_answers array (no cards)
      expect(msg.card_answers).toBeInstanceOf(Array);
      expect(msg.card_answers).toHaveLength(0);
    });
  });

  test("DETAIL MODE: Should handle OLD sessions (missing projects/time_period)", async () => {
    const response = await fetch("http://localhost:4000/v1/conversations/list", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        user_email: TEST_USER_B,
        conversation_id: conversationId3,
        limit: 10,
        include_metadata: false
      })
    });

    expect(response.status).toBe(200);

    const body = await response.json();
    console.log("[Test] User B DETAIL Response:", JSON.stringify(body, null, 2));

    expect(body.status).toBe("success");
    expect(body.mode).toBe("detail");

    const conv = body.conversation;
    expect(conv.conversation_id).toBe(conversationId3);
    expect(conv.messages).toHaveLength(1);

    const msg = conv.messages[0];
    expect(msg.chat_answer).toBeTruthy();

    // Should handle missing fields gracefully
    expect(msg.chat_answer.projects).toBeInstanceOf(Array);
    expect(msg.chat_answer.time_period).toBe("NA"); // Default for missing time_period
    expect(msg.card_answers).toBeInstanceOf(Array);
    expect(msg.card_answers).toHaveLength(0); // No cards in old session
  });

  test("DETAIL MODE: Should return 404 for non-existent conversation", async () => {
    const response = await fetch("http://localhost:4000/v1/conversations/list", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        user_email: TEST_USER_A,
        conversation_id: "non-existent-conversation-id",
        limit: 10
      })
    });

    expect(response.status).toBe(404);

    const body = await response.json();
    expect(body.status).toBe("error");
    expect(body.mode).toBe("detail");
    expect(body.error).toContain("not found");
  });

  // ============================================================================
  // ERROR HANDLING TESTS
  // ============================================================================

  test("Should return 400 error for missing user_email", async () => {
    const response = await fetch("http://localhost:4000/v1/conversations/list", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        // Missing user_email
        limit: 10
      })
    });

    expect(response.status).toBe(400);

    const body = await response.json();
    expect(body.status).toBe("error");
    expect(body.error).toContain("user_email");
  });

  test("Should validate limit boundaries (1-100)", async () => {
    // Test with limit = 1 (minimum)
    const response1 = await fetch("http://localhost:4000/v1/conversations/list", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        user_email: TEST_USER_A,
        limit: 1
      })
    });

    expect(response1.status).toBe(200);
    const body1 = await response1.json();
    expect(body1.status).toBe("success");
    expect(body1.conversations.length).toBeLessThanOrEqual(1);

    // Test with limit = 100 (maximum)
    const response2 = await fetch("http://localhost:4000/v1/conversations/list", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        user_email: TEST_USER_A,
        limit: 100
      })
    });

    expect(response2.status).toBe(200);
    const body2 = await response2.json();
    expect(body2.status).toBe("success");
  });
});
