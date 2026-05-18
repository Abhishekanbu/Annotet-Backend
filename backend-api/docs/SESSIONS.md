# Session Management

This document outlines the session management mechanism for the chat functionality, primarily handled by the `/chat` and `/chat/stream` endpoints.

## Overview

Session management is used for maintaining conversational context and providing a coherent user experience. The system uses a combination of `session_id`, `user_email`, and `conversation_id` to track and manage conversations.

## Request Schema

The `ChatRequestSchema` defines the structure of the incoming request payload for the chat endpoints. The key fields for session management are:

-   `user_input`: The user's message.
-   `user_email`: The email of the user, defaulting to `"email_test_user"`.
-   `session_id`: A unique identifier for the user's session, optional and defaulting to `"session_test"`.
-   `user_role`: The role of the user (e.g., "admin"), optional and defaulting to `"admin"`.
-   `conversation_id`: A unique identifier for a specific conversation thread, optional and defaulting to `"default_conversation"`.
-   `model_name`: The language model to be used.

```typescript
export const ChatRequestSchema = z.object({
  user_input: z.string().describe("User input message for the chat"),
  user_email: z
    .string()
    .default("email_test_user")
    .describe("User email address"),
  session_id: z
    .string()
    .default("session_test")
    .optional()
    .describe("Unique identifier for the user session"),
  user_role: z.string().optional().default("admin").describe("User role"),
  conversation_id: z
    .string()
    .optional()
    .default("default_conversation")
    .describe("Unique identifier for the conversation session"),
  model_name: SupportedModelSchema.optional()
    .default("gemini-2.5-flash")
    .describe("Name of the language model to be used"),
});
```

## Session Handling Logic

The session management logic is primarily executed within the `/chat` and `/chat/stream` endpoints in `src/mastra/api/agentsApi.ts`.

### 1. Retrieving Message History

-   When a request is received, the `session_id` and `user_email` are extracted from the request body.
-   If a `session_id` is provided and is not the default test session, the `getMsgHist` function is invoked.
-   `getMsgHist` fetches the last 3 messages associated with the `user_email` and `session_id` from the PostgreSQL database. This message history provides the necessary context for the language model to generate a relevant response (includes tool data also).

### 2. Generating a Response

-   The user's input, along with the retrieved message history, is passed to the `tracedUserQuesHandler` (for `/chat`) or `UserQuesHandlerStreaming` (for `/chat/stream`).
-   These handlers use the provided context to interact with the language model and generate a response.

### 3. Storing the Conversation

-   After a response is generated, the `addQuestionAnswerToMilvusNPGDB` function is called asynchronously.
-   This function stores the user's question and the model's answer in both Milvus (for vector similarity search) and PostgreSQL.
-   The conversation is associated with the `session_id`, `user_email`, and `conversation_id`, ensuring that the new interaction is recorded and available for future context retrieval.
- Milvus is only used for caching and not for session management.
- PG is used to store session data `PostgresSessionClient`

### 4. Feedback Collection and Storage

After a response is generated, the session includes a unique `messageId` (chat_id) that enables feedback tracking:

- Each request generates: `messageId = uuidv4()`
- Response includes: `chat_id: messageId` for feedback linking
- Frontend displays feedback buttons (👍/👎) with this ID
- When user submits feedback:
  - POST /v1/feedback/submit with message_id
  - Updates user_sessions.feedback and metadata.feedback
  - If negative (-1): triggers cache invalidation

**Two ID Types**:

| ID Type | Purpose | Example |
|---------|---------|---------|
| `messageId` | Unique per request (for feedback) | `a1b2c3d4-...` |
| `cacheEntryId` | Shared across similar questions | `x1y2z3w4-...` |

**Why Two IDs?**
Semantic caching means multiple users asking similar questions share ONE cache entry. But each user's feedback needs a unique message ID to track which specific response they're rating.

## Flow Diagram

```
User Request -> /chat or /chat/stream endpoint
      |
      v
Extract session_id, user_email
      |
      v
getMsgHist(user_email, session_id) -> Retrieve last 3 messages + feedback
      |
      v
getSemanticNegativeFeedback() -> Cross-session feedback (30 days)
getSemanticPositiveFeedback() -> Project-scoped feedback
      |
      v
Generate messageId (UUID)
      |
      v
Generate Response using:
  - Message history
  - Feedback context (system prompt)
  - Tool results
      |
      v
Return Response to User with chat_id: messageId
      |
      v
(async) Save session with:
  - id: messageId
  - metadata: { cache_entry_id, tools, project_names }
      |
      v
(async) addQuestionAnswerToMilvusNPGDB -> Store in cache
```

This mechanism ensures that each user's conversation history is maintained across multiple interactions, allowing for stateful and context-aware conversations. Additionally, the system learns from cross-session feedback to continuously improve response quality.

## Feedback Integration

Sessions are tightly integrated with the feedback system to enable continuous learning and quality improvement.

### Storage Structure

Each session record in PostgreSQL contains comprehensive feedback information:

```typescript
{
  id: messageId,           // Unique per request
  session_id: "...",       // Browser session identifier
  user_email: "...",       // User identifier
  conversation_id: "...",  // Conversation thread
  question: "...",         // User's question
  answer: "...",           // AI response
  feedback: null,          // Updated when user gives feedback (-1, 0, 1)
  metadata: {
    cache_entry_id: "...", // Link to cached Q&A (for invalidation)
    tools: [...],          // Tool results for charts/tables
    project_names: ["cmdm"], // For positive feedback scoping
    feedback: {            // Full feedback data
      feedback_score: -1,  // -1 = thumbs down, 0 = neutral, 1 = thumbs up
      feedback_text: "outdated data", // Optional user comment
      timestamp: 1735657200000
    }
  },
  created_at: "...",
  session_expire_ts: "..."  // 24-hour TTL
}
```

### Feedback Flow

1. **User submits feedback** → POST /v1/feedback/submit
2. **Lookup session** by messageId
3. **Update feedback** column + metadata.feedback
4. **If negative (-1)**:
   - Extract metadata.cache_entry_id
   - Invalidate that cache entry (mark as invalid)
   - Future similar questions get fresh answers
5. **Feedback stored for 30+ days** for cross-session learning

### Cross-Session Learning

The system learns from ALL users' feedback, not just the current session:

- **Negative Feedback (Global)**: Avoids patterns from questions that received thumbs down
- **Positive Feedback (Project-Scoped)**: Replicates successful patterns for same project
- **Token Budget**: Limits feedback context to 1000 tokens (2 negative + 1 positive)
- **Privacy Protection**: user_email stripped before LLM injection

### Integration Points

| Component | Purpose | File Reference |
|-----------|---------|----------------|
| `getMsgHist()` | Retrieves conversation history with feedback annotations | `PostgresSessionClient.ts:95-141` |
| `getSemanticNegativeFeedback()` | Finds similar questions with negative feedback (30 days) | `PostgresSessionClient.ts:563-874` |
| `getSemanticPositiveFeedback()` | Finds similar questions with positive feedback (project-scoped) | `PostgresSessionClient.ts:563-874` |
| `formatFeedbackSystemPrompt()` | Injects feedback into LLM system prompt | `steps.ts` |
| Feedback API | Handles feedback submission and cache invalidation | `feedbackApi.ts:137-283` |

### See Also

- [FEEDBACK_DOCUMENTATION.md](./FEEDBACK_DOCUMENTATION.md) - Complete feedback system architecture
- [CACHING.md](./CACHING.md) - How feedback triggers cache invalidation
- [STREAMING.md](./STREAMING.md) - How chat_id is returned in streaming responses

---

## Testing Guidelines: Using session_id and conversation_id

This section provides guidance for writing integration tests that correctly use `session_id` and `conversation_id` based on the actual API implementation.

### ID Semantics and Usage

| ID | Purpose | Scope | Used For | Database Query Pattern |
|----|---------|-------|----------|------------------------|
| **`conversation_id`** | Thread identifier (PRIMARY) | Groups related messages across multiple sessions | Message history retrieval | `getConversations(user_email, conversation_id, limit)` |
| **`session_id`** | Browser/tab session identifier | Single browser session (24hr lifetime) | Session-scoped operations, REQUIRED for `mode='card'` | `getLastNegativeFeedbackInSession(session_id, user_email)` |
| **`messageId`** | Individual message ID (generated internally) | Per request | Feedback linking (returned as `chat_id`) | Session record lookup for feedback submission |

**Key Insight**: Database history retrieval filters by `conversation_id`, NOT `session_id`. This means `conversation_id` is the PRIMARY identifier for message threading.

### When to Use Each ID in Tests

#### Pattern A: Chat/Streaming Tests (v1/chat, v1/chat/stream, v2/chat/stream)

**Default Mode** (conversation tracking):
```typescript
{
  user_input: "What's the P95 latency for CMDM?",
  model_name: "gemini-2.5-flash",
  conversation_id: generateConversationId("test-streaming-001"),  // ✅ REQUIRED
  session_id: generateSessionId("test-session"),                  // ⚠️ OPTIONAL (but recommended)
  user_email: "test@example.com"
}
```

**Card Mode** (requires session_id):
```typescript
{
  user_input: "Show me CPTK bugs",
  model_name: "gemini-2.5-flash",
  mode: "card",                                                   // ⚠️ Activates card mode
  conversation_id: generateConversationId("test-card-001"),       // ✅ REQUIRED
  session_id: generateSessionId("card-session"),                  // ✅ REQUIRED (cannot be "session_test")
  user_email: "test@example.com"
}
```

**Why?** The API enforces: `mode='card'` requires valid `session_id` (not "session_test").

#### Pattern B: Feedback Tests

```typescript
// Step 1: Create session with BOTH IDs
const messageId = generateMessageId();
await pgSessionClient.insertSession({
  id: messageId,                              // ✅ Unique per request
  session_id: generateSessionId("feedback-test"), // ✅ For session grouping
  conversation_id: generateConversationId("feedback-conv"), // ✅ For threading
  user_email: "test@example.com",
  question: "test question",
  answer: "test answer",
  metadata: { /* ... */ }
});

// Step 2: Submit feedback using messageId
await fetch('/v1/feedback/submit', {
  method: 'POST',
  body: JSON.stringify({
    message_id: messageId,  // ✅ Links to specific message
    feedback: -1
  })
});
```

#### Pattern C: Context Mode Tests (mode switching)

```typescript
// First request (mode='card')
{
  user_input: "show me CPTK bugs",
  mode: "card",
  conversation_id: generateConversationId("context-test-001"),  // ✅ Thread ID
  session_id: generateSessionId("context-session"),             // ✅ Required for card mode
  user_email: "test@example.com"
}

// Second request (mode='default', SAME THREAD)
{
  user_input: "what's the root cause?",
  mode: "default",
  conversation_id: "context-test-001",  // ✅ SAME conversation_id for continuity
  session_id: generateSessionId("context-session"),  // ⚠️ Can reuse or change
  user_email: "test@example.com"
}
```

**Why?** Using the SAME `conversation_id` ensures the second request has access to the first request's context via `getConversations()`.

#### Pattern D: Bypass Mode Tests (skip database storage)

```typescript
{
  user_input: "test bypass",
  model_name: "gemini-2.5-flash",
  conversation_id: "session_test",  // ✅ Bypass trigger (skips DB write)
  // OR
  conversation_id: "default_conversation",  // ✅ Alternative bypass trigger
}
```

**Why?** Special `conversation_id` values trigger bypass mode, preventing test data pollution in the database.

### Test Helper Functions

All integration tests should use centralized helper functions from `test-helpers.ts`:

```typescript
import {
  generateConversationId,
  generateSessionId,
  generateMessageId,
  buildChatRequest,
  buildCardModeRequest,
  cleanupAllTestData
} from './test-helpers';

// Generate unique IDs
const convId = generateConversationId("test-prefix");
// => "test-prefix-1735660800000-abc123"

const sessionId = generateSessionId("test-name");
// => "integration-test-test-name-1735660800000"

const msgId = generateMessageId();
// => "550e8400-e29b-41d4-a716-446655440000" (UUID v4)

// Build standard requests
const request = buildChatRequest({
  user_input: "custom question",
  mode: "default"
});

const cardRequest = buildCardModeRequest({
  user_input: "show bugs"
});
```

### Database Cleanup

**CRITICAL**: All integration tests MUST clean up test data to prevent database pollution.

```typescript
import { afterAll } from "bun:test";
import { cleanupAllTestData } from './test-helpers';

afterAll(async () => {
  try {
    console.log('\n🧹 Cleaning up test data from database...');
    const deletedCount = await cleanupAllTestData();
    console.log(`✅ Cleaned up ${deletedCount} test records`);
  } catch (error) {
    console.error('⚠️ Cleanup failed:', error);
  }
});
```

The `cleanupAllTestData()` function removes records matching these patterns:
- conversation_id: `integration-%`, `test-%`, `manual-%`, `context-%`, `streaming-%`, `feedback-%`, `conv-%`, `qtype-%`
- session_id: `integration-test-%`, `integration-stream-%`, `integration-card-%`, `feedback-test-%`, `context-test-%`

### Test File Examples

| Test File | Pattern | Description |
|-----------|---------|-------------|
| `streaming-endpoints.integration.test.ts` | Both IDs | 34 tests for NDJSON/SSE streaming endpoints |
| `context-modes.integration.test.ts` | Both IDs | 30+ tests for mode switching (card/default) |
| `feedback.integration.test.ts` | Both IDs + messageId | E2E feedback flow with cache invalidation |
| `id-validation.integration.test.ts` | Validation | 14 tests verifying API ID requirements |
| `cross-session-feedback.e2e.test.ts` | Both IDs | 5-user scenario testing cross-session learning |

### Common Mistakes to Avoid

❌ **Don't**: Use only `session_id` for chat tests
```typescript
// WRONG - Missing conversation_id
{
  user_input: "test",
  session_id: "test-session-001"
}
```

✅ **Do**: Include both `conversation_id` and `session_id`
```typescript
// CORRECT
{
  user_input: "test",
  conversation_id: generateConversationId("test-001"),
  session_id: generateSessionId("test")
}
```

---

❌ **Don't**: Use `session_id="session_test"` with `mode='card'`
```typescript
// WRONG - Will be rejected with 400 error
{
  mode: "card",
  session_id: "session_test"  // ❌ Invalid for card mode
}
```

✅ **Do**: Generate unique session_id for card mode tests
```typescript
// CORRECT
{
  mode: "card",
  session_id: generateSessionId("card-test")  // ✅ Valid
}
```

---

❌ **Don't**: Forget database cleanup
```typescript
// WRONG - No cleanup hook
describe("My Tests", () => {
  it("should test something", async () => {
    // ... test code that writes to DB ...
  });
});
```

✅ **Do**: Always add afterAll cleanup hook
```typescript
// CORRECT
import { afterAll } from "bun:test";
import { cleanupAllTestData } from './test-helpers';

describe("My Tests", () => {
  it("should test something", async () => {
    // ... test code ...
  });
});

afterAll(async () => {
  await cleanupAllTestData();
});
```

### API Validation Rules (as of 2025-01-14)

The API enforces these validation rules (see `id-validation.integration.test.ts` for test coverage):

1. **Card Mode Requirements** (`agentsApi.ts:475-479`):
   - `mode='card'` MUST have `session_id`
   - `session_id` CANNOT be `"session_test"`
   - Returns 400 error if validation fails

2. **Conversation ID Auto-Generation**:
   - If `conversation_id` is missing, empty, or null → auto-generates UUID v4
   - Preserves provided `conversation_id` if valid

3. **Bypass Mode** (no database write):
   - `conversation_id="session_test"` → skips DB storage
   - `conversation_id="default_conversation"` → skips DB storage
   - Use only in bypass/demo tests

4. **Both IDs Accepted**:
   - All chat endpoints (`/v1/chat`, `/v1/chat/stream`, `/v2/chat/stream`) accept both IDs
   - Validation only enforced for `mode='card'`

### Test Patterns Summary

| Scenario | conversation_id | session_id | Notes |
|----------|----------------|-----------|-------|
| **Default Mode Chat** | ✅ REQUIRED | ⚠️ Optional (recommended) | For message threading |
| **Card Mode** | ✅ REQUIRED | ✅ REQUIRED (not "session_test") | API enforces this |
| **Feedback Flow** | ✅ REQUIRED | ✅ REQUIRED | Both needed for proper linking |
| **Mode Switching** | ✅ SAME for thread | ⚠️ Can change | Use same conv_id for context |
| **Bypass/Demo** | ✅ Use "session_test" | ⚠️ Optional | Skips DB write |

### Code References

| Feature | File | Lines |
|---------|------|-------|
| Helper Functions | `src/mastra/__tests__/test-helpers.ts` | 1-420 |
| ID Validation Tests | `src/mastra/__tests__/id-validation.integration.test.ts` | 1-300 |
| Streaming Tests | `src/mastra/__tests__/streaming-endpoints.integration.test.ts` | 1-1261 |
| Context Mode Tests | `src/mastra/__tests__/context-modes.integration.test.ts` | 1-612 |
| Card Mode Validation | `src/mastra/api/agentsApi.ts` | 475-479 |
