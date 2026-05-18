/**
 * Test Helper Utilities for Integration and Unit Tests
 *
 * Centralized functions for:
 * - ID generation (conversation_id, session_id, message_id)
 * - Database cleanup
 * - Test request builders
 * - Shared test fixtures
 */

import { v4 as uuidv4 } from 'uuid';
import { PostgresSessionClient } from '../databases/PostgresSessionClient';

// ============================================================================
// ID GENERATION UTILITIES
// ============================================================================

/**
 * Generates a unique conversation ID with a descriptive prefix
 * Format: {prefix}-{timestamp}-{random}
 *
 * @param prefix - Descriptive prefix for test identification (e.g., "test-streaming-greeting")
 * @returns Unique conversation ID
 *
 * @example
 * generateConversationId("test-ndjson-greeting-001")
 * // => "test-ndjson-greeting-001-1735660800000-abc123"
 */
export function generateConversationId(prefix: string): string {
  const timestamp = Date.now();
  const random = Math.random().toString(36).slice(2, 7);
  return `${prefix}-${timestamp}-${random}`;
}

/**
 * Generates a unique session ID for test cases
 * Format: integration-test-{testName}-{timestamp}
 *
 * @param testName - Name/description of the test (e.g., "streaming", "card-mode")
 * @returns Unique session ID
 *
 * @example
 * generateSessionId("streaming-ndjson")
 * // => "integration-test-streaming-ndjson-1735660800000"
 */
export function generateSessionId(testName: string): string {
  return `integration-test-${testName}-${Date.now()}`;
}

/**
 * Generates a unique message ID (UUID v4)
 * Used for feedback linking
 *
 * @returns UUID v4 string
 *
 * @example
 * generateMessageId()
 * // => "550e8400-e29b-41d4-a716-446655440000"
 */
export function generateMessageId(): string {
  return uuidv4();
}

// ============================================================================
// STANDARD TEST REQUEST BUILDERS
// ============================================================================

/**
 * Base chat request type
 */
export interface ChatRequest {
  user_input: string;
  model_name: string;
  conversation_id: string;
  session_id: string;
  user_email?: string;
  mode?: 'default' | 'card';
  include_tool_data?: boolean;
}

/**
 * Builds a standard chat request with default values
 * All fields can be overridden
 *
 * @param overrides - Fields to override default values
 * @returns Complete chat request object
 *
 * @example
 * buildChatRequest({ user_input: "custom question" })
 * // => { user_input: "custom question", model_name: "gemini-2.5-flash", ... }
 */
export function buildChatRequest(overrides: Partial<ChatRequest> = {}): ChatRequest {
  return {
    user_input: "test question",
    model_name: "gemini-2.5-flash",
    conversation_id: generateConversationId("default"),
    session_id: generateSessionId("default"),
    user_email: "test@example.com",
    ...overrides
  };
}

/**
 * Builds a chat request specifically for mode='card' testing
 * Ensures session_id is valid (not "session_test")
 *
 * @param overrides - Fields to override default values
 * @returns Chat request configured for card mode
 *
 * @example
 * buildCardModeRequest({ user_input: "show CPTK bugs" })
 * // => { mode: "card", session_id: "integration-test-card-...", ... }
 */
export function buildCardModeRequest(overrides: Partial<ChatRequest> = {}): ChatRequest {
  return buildChatRequest({
    mode: "card",
    session_id: generateSessionId("card"),  // Ensure valid session_id
    ...overrides
  });
}

/**
 * Builds a streaming chat request (NDJSON format)
 *
 * @param overrides - Fields to override default values
 * @returns Chat request for streaming endpoints
 */
export function buildStreamingRequest(overrides: Partial<ChatRequest> = {}): ChatRequest {
  return buildChatRequest({
    conversation_id: generateConversationId("streaming"),
    session_id: generateSessionId("streaming"),
    ...overrides
  });
}

/**
 * Builds a bypass mode request (skips database storage)
 * Uses special conversation_id="session_test" to trigger bypass
 *
 * @param overrides - Fields to override default values
 * @returns Chat request in bypass mode
 *
 * @example
 * buildBypassModeRequest()
 * // => { conversation_id: "session_test", ... }
 */
export function buildBypassModeRequest(overrides: Partial<ChatRequest> = {}): ChatRequest {
  return buildChatRequest({
    conversation_id: "session_test",  // Bypass mode trigger
    ...overrides
  });
}

// ============================================================================
// DATABASE CLEANUP UTILITIES
// ============================================================================

/**
 * Database cleanup options
 */
export interface CleanupOptions {
  conversationIdPatterns?: string[];  // Patterns to match (e.g., "integration-%")
  sessionIdPatterns?: string[];       // Patterns to match (e.g., "integration-test-%")
  olderThanHours?: number;            // Delete records older than N hours
  userEmail?: string;                 // Specific user email to clean
}

/**
 * Cleans up test data from the database
 *
 * @param options - Cleanup filtering options
 * @returns Number of rows deleted
 *
 * @example
 * // Clean up all integration test data
 * await cleanupTestData({
 *   conversationIdPatterns: ["integration-%", "test-%"],
 *   sessionIdPatterns: ["integration-test-%"]
 * });
 */
export async function cleanupTestData(options: CleanupOptions = {}): Promise<number> {
  const pgSessionClient = new PostgresSessionClient();

  try {
    const conditions: string[] = [];
    const params: any[] = [];
    let paramIndex = 1;

    // Add conversation_id patterns
    if (options.conversationIdPatterns && options.conversationIdPatterns.length > 0) {
      const conversationConditions = options.conversationIdPatterns.map(pattern => {
        params.push(pattern);
        return `conversation_id LIKE $${paramIndex++}`;
      });
      conditions.push(`(${conversationConditions.join(' OR ')})`);
    }

    // Add session_id patterns
    if (options.sessionIdPatterns && options.sessionIdPatterns.length > 0) {
      const sessionConditions = options.sessionIdPatterns.map(pattern => {
        params.push(pattern);
        return `session_id LIKE $${paramIndex++}`;
      });
      conditions.push(`(${sessionConditions.join(' OR ')})`);
    }

    // Add time-based filter
    if (options.olderThanHours) {
      params.push(options.olderThanHours);
      conditions.push(`created_at < NOW() - make_interval(hours => $${paramIndex++})`);
    }

    // Add user email filter
    if (options.userEmail) {
      params.push(options.userEmail);
      conditions.push(`user_email = $${paramIndex++}`);
    }

    // Build and execute DELETE query
    if (conditions.length === 0) {
      console.warn('[cleanupTestData] No cleanup conditions specified, skipping cleanup');
      return 0;
    }

    const query = `
      DELETE FROM annotetreporting.user_sessions
      WHERE ${conditions.join(' AND ')}
      RETURNING id;
    `;

    const result = await pgSessionClient.query(query, params);
    const deletedCount = result.rows.length;

    console.log(`[cleanupTestData] Deleted ${deletedCount} test records`);
    return deletedCount;

  } catch (error) {
    console.error('[cleanupTestData] Error cleaning up test data:', error);
    throw error;
  }
}

/**
 * Creates a cleanup function for use in afterEach/afterAll hooks
 * Returns a function that cleans up specific conversation/session IDs
 *
 * @param conversationIds - Conversation IDs to clean up
 * @param sessionIds - Session IDs to clean up
 * @returns Cleanup function
 *
 * @example
 * const cleanup = createCleanupFn(["test-conv-001"], ["test-session-001"]);
 * afterEach(async () => await cleanup());
 */
export function createCleanupFn(
  conversationIds: string[] = [],
  sessionIds: string[] = []
): () => Promise<void> {
  return async () => {
    const pgSessionClient = new PostgresSessionClient();

    try {
      const conditions: string[] = [];
      const params: any[] = [];

      if (conversationIds.length > 0) {
        conditions.push(`conversation_id = ANY($1)`);
        params.push(conversationIds);
      }

      if (sessionIds.length > 0) {
        const paramIndex = params.length + 1;
        conditions.push(`session_id = ANY($${paramIndex})`);
        params.push(sessionIds);
      }

      if (conditions.length === 0) return;

      const query = `
        DELETE FROM annotetreporting.user_sessions
        WHERE ${conditions.join(' OR ')};
      `;

      await pgSessionClient.query(query, params);
    } catch (error) {
      console.error('[createCleanupFn] Error during cleanup:', error);
    }
  };
}

/**
 * Global cleanup function to remove ALL integration test data
 * Use ONLY in test setup/teardown, NOT in production code
 *
 * @returns Number of rows deleted
 *
 * @example
 * afterAll(async () => {
 *   await cleanupAllTestData();
 * });
 */
export async function cleanupAllTestData(): Promise<number> {
  return cleanupTestData({
    conversationIdPatterns: [
      'integration-%',
      'test-%',
      'manual-%',
      'context-%',
      'streaming-%',
      'feedback-%',
      'conv-%',
      'qtype-%'
    ],
    sessionIdPatterns: [
      'integration-test-%',
      'integration-stream-%',
      'integration-card-%',
      'feedback-test-%',
      'context-test-%'
    ]
  });
}

// ============================================================================
// TEST FIXTURE DATA
// ============================================================================

/**
 * Standard test user emails
 */
export const TEST_USERS = {
  DEFAULT: 'test@example.com',
  ADMIN: 'admin@example.com',
  FEEDBACK: 'feedback-test@example.com',
  STREAMING: 'streaming-test@example.com',
} as const;

/**
 * Standard test project names
 */
export const TEST_PROJECTS = {
  CPTK: 'demo/bookfairs-cptk',
  CMDM: 'schl cmdm',
  SFDC: 'sfdc data ingestion & integration',
  CORE_SERVICES: 'core services',
} as const;

/**
 * Standard test model names
 */
export const TEST_MODELS = {
  GEMINI_FLASH: 'gemini-2.5-flash',
  GEMINI_PRO: 'gemini-2.5-pro',
  GPT_4: 'gpt-4.1',
  GPT_4_MINI: 'gpt-4.1-mini',
} as const;

/**
 * Standard test queries for different scenarios
 */
export const TEST_QUERIES = {
  GREETING: 'Hello',
  SIMPLE: 'What is the status of the project?',
  CARD_MODE: 'Show me bugs for CPTK',
  FOLLOW_UP: 'What is the root cause?',
  FEEDBACK_POSITIVE: 'This answer was helpful, thank you!',
  FEEDBACK_NEGATIVE: 'This answer is incomplete',
} as const;

/**
 * Special bypass/test mode values
 */
export const BYPASS_VALUES = {
  CONVERSATION_ID_SESSION_TEST: 'session_test',
  CONVERSATION_ID_DEFAULT: 'default_conversation',
  SESSION_ID_TEST: 'session_test',
} as const;

// ============================================================================
// ASSERTION HELPERS
// ============================================================================

/**
 * Checks if a string is a valid UUID v4
 *
 * @param value - String to validate
 * @returns True if valid UUID v4
 */
export function isValidUUID(value: string): boolean {
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  return uuidRegex.test(value);
}

/**
 * Checks if a conversation ID matches the expected format
 * Format: {prefix}-{timestamp}-{random}
 *
 * @param conversationId - Conversation ID to validate
 * @param expectedPrefix - Expected prefix (optional)
 * @returns True if valid format
 */
export function isValidConversationId(conversationId: string, expectedPrefix?: string): boolean {
  if (expectedPrefix) {
    return conversationId.startsWith(expectedPrefix);
  }
  // General format check: should have at least 2 hyphens
  return conversationId.split('-').length >= 3;
}

/**
 * Checks if a session ID matches the expected format
 * Format: integration-test-{testName}-{timestamp}
 *
 * @param sessionId - Session ID to validate
 * @returns True if valid format
 */
export function isValidSessionId(sessionId: string): boolean {
  return sessionId.startsWith('integration-test-');
}
