# MCP Client System Architecture Documentation

**Last Updated**: 2026-01-12 (Post-Migration)
**Status**: ✅ Production-ready - Card Context Migration Complete
**Branch**: main
**Major Changes**: Card context migrated from sessionId to conversationId (session_id is now OBSOLETE for queries)

---

## Table of Contents

1. [ID System Overview](#1-id-system-overview)
2. [API Endpoints](#2-api-endpoints)
3. [Session Storage](#3-session-storage)
4. [Caching System](#4-caching-system)
5. [Context Intelligence](#5-context-intelligence)
6. [Workflow Pipeline](#6-workflow-pipeline)
7. [Feedback System](#7-feedback-system)
8. [Card Context System](#8-card-context-system)
   - 8.1. [Card Context Migration FAQ](#81-card-context-migration-faq)
9. [Backward Compatibility](#9-backward-compatibility)
10. [Data Flow Diagrams](#10-data-flow-diagrams)

---

## 1. ID System Overview

The system uses multiple IDs for different purposes. Understanding each ID is critical for proper conversation threading and feedback linking.

### ID Types

| ID | Purpose | Scope | Generation | Storage |
|----|---------|-------|------------|---------|
| `conversation_id` | Groups related messages AND cards into a thread | Per conversation thread | Backend generates UUID if blank | PostgreSQL `user_sessions.conversation_id` (PRIMARY query key) |
| `messageId` / `chat_id` | Unique identifier for each message | Per message | Backend always generates UUID | PostgreSQL `user_sessions.id` |
| `session_id` | **OBSOLETE for queries** - Stored for legacy analytics only | Per browser session | Frontend provides | PostgreSQL `user_sessions.session_id` (NEVER queried) |
| `user_email` | User identifier | Per user | Frontend provides | PostgreSQL `user_sessions.user_email` |
| `cacheEntryId` | Links session to cache entry | Per cached answer | Milvus assigns | PostgreSQL `user_sessions.metadata.cache_entry_id` |

### ID Relationships

```
User Session
    ├── conversation_id (PRIMARY: groups messages AND card context into thread)
    │   ├── messageId #1 (chat_id in response)
    │   │   └── cacheEntryId (if answer came from cache)
    │   ├── messageId #2
    │   │   └── cacheEntryId
    │   ├── messageId #3
    │   │   └── cacheEntryId
    │   └── cardContext[] (stored in metadata, retrieved by conversation_id)
    └── session_id (OBSOLETE for queries - stored for legacy analytics only)
```

### Conversation Threading Rules

```typescript
// Backend logic for conversation_id (all endpoints)
const isBypassMode = conversation_id === "session_test" || conversation_id === "default_conversation";
const effectiveConversationId = (conversation_id && conversation_id.trim() !== "")
  ? conversation_id      // Use provided (may be bypass or UUID)
  : uuidv4();            // Generate new UUID for blank/null/undefined

// History retrieval uses: user_email + effectiveConversationId
getMsgHist(user_email, effectiveConversationId, MAX_CHAT_HISTORY_TURNS);
```

### Bypass Mode

For testing purposes, special conversation_id values skip storage/retrieval:
- `"session_test"` - Isolation for tests
- `"default_conversation"` - Legacy support

---

## 2. API Endpoints

### Chat Endpoints Summary

| Endpoint | Format | Content-Type | File | Lines |
|----------|--------|--------------|------|-------|
| `POST /v1/chat` | JSON | `application/json` | `agentsApi.ts` | 292-759 |
| `POST /v1/chat/stream` | NDJSON | `application/x-ndjson` | `agentsApi.ts` | 757-1400 |
| `POST /v2/chat/stream` | SSE | `text/event-stream` | `v2Api.ts` | 45-780 |

### POST /v1/chat (Non-Streaming)

**Location**: `src/mastra/api/agentsApi.ts:292-759`

**Request Schema**:
```typescript
{
  user_input: string;             // Required
  model_name: string;             // "gpt-4", "gemini-2.5-flash", etc.
  conversation_id?: string;       // Optional - backend generates if blank
  user_email?: string;            // For session/history
  session_id?: string;            // For card context
  mode?: "default" | "card";      // Context mode
  include_tool_data?: boolean;    // Return full tool data
}
```

**Response Schema**:
```typescript
{
  user_input: string;
  conversation_id: string;        // ALWAYS returns effectiveConversationId
  chat_id: string;                // messageId for feedback linking
  response: [{ text: string }];
  is_response_success: boolean;
  toolData?: any[];               // If include_tool_data: true
  cardData?: any;                 // If mode: "card"
}
```

**Key Code Paths**:
1. **Greeting Fast-Path** (lines 395-432): Zero LLM call, deterministic response
2. **Cache Hit** (lines 487-550): Return cached answer from Milvus
3. **Full Workflow** (lines 600-759): Complete pipeline execution

### POST /v1/chat/stream (NDJSON Streaming)

**Location**: `src/mastra/api/agentsApi.ts:757-1400`

**Stream Events** (one JSON object per line):
```
{"type":"token","data":"text chunk..."}
{"type":"table","data":{"format":"table","headers":[...],"rows":[...]}}
{"type":"chart","data":{...chartjs config...}}
{"type":"done","data":{"is_response_success":true,"chat_id":"uuid","conversation_id":"uuid"}}
```

**Key Code Paths**:
1. **Greeting Fast-Path** (lines 960-1003): Streaming greeting response
2. **Cache Hit** (lines 1061-1150): Stream cached answer in chunks
3. **Full Workflow** (lines 1200-1400): Stream workflow results

### POST /v2/chat/stream (SSE Streaming)

**Location**: `src/mastra/api/v2Api.ts:45-780`

**Stream Events** (Server-Sent Events format):
```
event: progress
data: {"type":"progress","data":"Understanding..."}

event: message
data: {"type":"answer","data":"text chunk..."}

event: message
data: {"type":"table","data":{"format":"table",...}}

event: end
data: {"type":"end","data":"Stream ended","chat_id":"uuid","conversation_id":"uuid"}
```

**Key Code Paths**:
1. **Greeting Fast-Path** (lines 115-150): SSE greeting response
2. **Cache Hit** (lines 200-300): Stream cached answer
3. **Full Workflow** (lines 400-780): Complete SSE streaming

### POST /get_all_metrics (Cards API)

**Location**: `src/mastra/api/cardsApi.ts:3193-5063`

**Request Schema**:
```typescript
{
  query?: string;                 // Natural language (overrides projectName/cardName)
  projectName?: string;           // Required if no query
  cardName?: string;              // Required if no query
  timePeriod?: number | "NA";     // Days
  session_id?: string;            // For card context storage
  conversation_id?: string;       // For threading
  user_email?: string;
  vulnerabilityType?: string;     // For vulnerability cards
}
```

**Response Schema**:
```typescript
{
  status: "success" | "partial_success" | "error";
  card_name: string;
  data: object;                   // UI blocks
  application_name: string;
  timePeriod: number;
  conversation_id: string;        // ALWAYS returns effectiveConversationId
  cached: boolean;
  timestamp: string;
}
```

---

## 3. Session Storage

### PostgreSQL Table: `annotetreporting.user_sessions`

**Schema**:
```sql
CREATE TABLE annotetreporting.user_sessions (
  id TEXT PRIMARY KEY,                    -- messageId (UUID)
  session_id TEXT NOT NULL,               -- OBSOLETE: Stored for legacy analytics (NEVER queried)
  user_email TEXT NOT NULL,               -- User identifier
  conversation_id TEXT NOT NULL,          -- PRIMARY QUERY KEY: Thread grouping for messages AND card context
  question TEXT NOT NULL,                 -- User input
  answer TEXT,                            -- AI response
  created_at TIMESTAMP WITH TIME ZONE DEFAULT now(),
  feedback SMALLINT DEFAULT 0,            -- -1, 0, 1
  session_expire_ts TIMESTAMP WITH TIME ZONE,  -- 24hr TTL
  metadata JSONB                          -- Tools, feedback, cache link, card context
);

-- Indexes
CREATE INDEX idx_user_sessions_conversation ON user_sessions(user_email, conversation_id, created_at DESC);
CREATE INDEX idx_user_sessions_feedback ON user_sessions((metadata->'feedback'->>'feedback_score'));

-- CRITICAL MIGRATION NOTE (2026-01-12):
-- All queries now use conversation_id (NOT session_id) for threading
-- session_id is stored but NEVER used in WHERE clauses
```

### Session Insert (PostgresSessionClient.ts)

**Location**: `src/mastra/databases/PostgresSessionClient.ts:insertSession()`

```typescript
async insertSession(params: {
  id: string;                     // messageId
  session_id: string;             // Browser session
  user_email: string;
  conversation_id: string;        // effectiveConversationId
  question: string;
  answer: string;
  metadata?: object;              // { cache_entry_id, tools, projects, time_period }
  session_expire_ts: Date;        // 24hr from now
}): Promise<void>
```

### History Retrieval (handler.ts)

**Location**: `src/mastra/api/handler.ts:getMsgHist()`

```typescript
async function getMsgHist(
  userEmail: string | undefined,
  conversationId: string,         // effectiveConversationId
  maxTurns: number = 4
): Promise<HistoryMessage[] | null>
```

**Query Logic**:
```sql
SELECT id, question, answer, feedback, created_at
FROM annotetreporting.user_sessions
WHERE user_email = $1
  AND conversation_id = $2
  AND session_expire_ts > NOW()
ORDER BY created_at DESC
LIMIT $3;
```

---

## 4. Caching System

### Architecture: 3-Layer Hybrid Cache

```
Layer 0: Feedback Invalidation (<1ms)
    ↓ Check if answer was previously disliked
Layer 1: Milvus Vector Search (<100ms)
    ↓ Semantic similarity with metadata validation
Layer 2: PostgreSQL Exact Match (~50ms)
    ↓ Fallback when Milvus unavailable
Layer 3: Full Workflow (2-8s)
    ↓ Cache miss - generate new answer
```

### Milvus Configuration

**Location**: `src/mastra/databases/MilvusClient.ts`

**Collection**: `agent_cache_qna_index_v2` (from env `MILVUS_COLLECTION_NAME`)

**Schema Fields**:
```typescript
{
  id: string;                     // UUID
  question_vector: number[];      // 1536 dimensions (text-embedding-3-small)
  user_question: string;          // Original question
  user_answer: string;            // docID reference
  ts_epoch_created: number;       // Creation timestamp
  ts_epoch_expiry: number;        // TTL (3hr default)
  projects: string;               // JSON array: ["CMDM", "CPTK"]
  time_period: string;            // "last week", "30 days"
}
```

### Similarity Thresholds

**Location**: `MilvusClient.ts:33-35`

```typescript
const DIRECT_MATCH_THRESHOLD = 0.90;   // Immediate hit, no LLM verification
const SMART_MATCH_THRESHOLD = 0.80;    // Requires metadata validation
const CACHE_MIN_THRESHOLD = 0.70;      // Below this = cache miss
```

### Cache Lookup Flow

```typescript
// MilvusClient.ts:searchCache()
1. Generate embedding for user question
2. Search Milvus for similar vectors (top 3)
3. For each result:
   - If similarity >= 0.90: Direct match (no LLM)
   - If similarity 0.80-0.89: Smart match (metadata validation)
   - If similarity < 0.80: Cache miss
4. Return { answer, originalQuestion, cacheEntryId, embedding }
```

### Cache is GLOBAL (Not Conversation-Scoped)

**Design Decision**: Cache is shared across all users/conversations for maximum hit rate.

**Why?**:
- Same questions from different users get same answers
- Reduces redundant LLM calls
- 25.6% overall hit rate with metadata validation

**Differentiation**:
- `projects` metadata prevents cross-project false positives
- `time_period` metadata ensures time-relevant answers

---

## 5. Context Intelligence

### Mode: "default" vs "card"

| Mode | Context Retrieved | Use Case |
|------|-------------------|----------|
| `default` | Message history + Feedback + Cards (if available) | General Q&A |
| `card` | Message history + Feedback + **Required** Cards | Follow-up on card data |

### Card Context Retrieval

**Location**: `src/mastra/databases/CardContextClient.ts`

```typescript
// Retrieves last N cards from conversation thread for context injection
// ✅ MIGRATED 2026-01-12: Changed from sessionId to conversationId
async getAllCardsInSession(
  conversationId: string,    // ✅ Changed from sessionId
  userEmail: string,
  limit: number = 2          // MAX_CONTEXT_ITEMS
): Promise<CardContext[]>
```

**Query Pattern** (PostgreSQL):
```sql
SELECT metadata FROM annotetreporting.user_sessions
WHERE conversation_id = $1    -- ✅ Changed from session_id = $1
  AND session_expire_ts > NOW()
ORDER BY created_at DESC
LIMIT $2;
```

### Context Injection Points

**1. Chat Endpoints (agentsApi.ts, v2Api.ts)**:
```typescript
// Before workflow execution
// ✅ MIGRATED 2026-01-12: Changed from session_id to effectiveConversationId
cardContext = await cardContextClient.getAllCardsInSession(
  effectiveConversationId,              // ✅ Changed from session_id
  user_email || effectiveConversationId, // ✅ Changed from session_id
  MAX_CONTEXT_ITEMS
);

// Passed to workflow as context
workflowInput.cardContext = cardContext;
```

**2. Workflow Steps (steps.ts)**:
```typescript
// StepUserQuestionClassifier
// Injects card context into system prompt for LLM classification

// StepGenerateResponse
// Injects card data for accurate answers about card metrics
```

### Feedback Context

**Location**: `src/mastra/databases/PostgresSessionClient.ts`

**Negative Feedback** (Global scope, 0.35 threshold):
```typescript
async getSemanticNegativeFeedback(
  userQuestion: string,
  sessionId: string,
  userEmail: string,
  limit: number = 2
): Promise<FeedbackEntry[]>
```

**Positive Feedback** (Project-scoped, 0.40 threshold):
```typescript
async getSemanticPositiveFeedback(
  userQuestion: string,
  projectNames: string[],
  sessionId: string,
  userEmail: string,
  limit: number = 1
): Promise<FeedbackEntry[]>
```

---

## 6. Workflow Pipeline

### Main Workflow Structure

**Location**: `src/mastra/workflow/workflow.ts`

```
User Input
    ↓
┌─────────────────────────────┐
│ StepUserQuestionClassifier  │ → "direct", "followup", or "tools"
└─────────────────────────────┘
    ↓
┌─────────────────────┐     ┌─────────────────────────────────────────┐
│ classification ==   │ YES │ StepGreetingResponse                    │
│ "direct"|"followup" │────►│ (Fast path - no tool calls)             │
└─────────────────────┘     └─────────────────────────────────────────┘
    │ NO (tools)
    ↓
┌─────────────────────────────┐
│ StepCheckProjectName        │ → Fuzzy match project names (94% threshold)
└─────────────────────────────┘
    ↓
┌─────────────────────────────┐
│ StepUserQuestionIntent      │ → Determine which tools to call
└─────────────────────────────┘
    ↓
┌─────────────────────────────┐
│ StepToolCallConcurrent      │ → Execute MCP tools in parallel (max 5)
└─────────────────────────────┘
    ↓
┌─────────────────────────────┐
│ StepGenerateResponse        │ → LLM generates natural language answer
└─────────────────────────────┘
    ↓
┌─────────────────────────────┐
│ StepFinalAggregatedResponse │ → Build charts/tables for UI
└─────────────────────────────┘
```

### Step Responsibilities

| Step | Purpose | LLM Model | Latency |
|------|---------|-----------|---------|
| StepUserQuestionClassifier | Classify as direct/followup/tools | Gemini Flash | ~200ms |
| StepGreetingResponse | Return static greeting | None | <10ms |
| StepCheckProjectName | Fuzzy match project names | None (regex) | ~50ms |
| StepUserQuestionIntent | Select tools from 26+ available | GPT-4.1 | 1-2s |
| StepToolCallConcurrent | Execute MCP tools | None | 1-3s |
| StepGenerateResponse | Synthesize answer | GPT-4.1 | 2-4s |
| StepFinalAggregatedResponse | Build charts/tables | None | <100ms |

---

## 7. Feedback System

### Feedback API Endpoints

**Location**: `src/mastra/api/feedbackApi.ts`

| Endpoint | Method | Purpose |
|----------|--------|---------|
| `/v1/feedback/submit` | POST | Submit feedback for message |
| `/v1/feedback/user/:email` | GET | Get user's feedback history |
| `/v1/feedback/message/:id` | GET | Get feedback for specific message |
| `/v1/feedback/analytics` | GET | Aggregate feedback stats |

### Feedback Schema

```typescript
const SubmitFeedbackSchema = z.object({
  message_id: z.string().uuid(),    // messageId (chat_id from response)
  feedback: z.number().int().min(-1).max(1),  // -1, 0, 1
  feedback_text: z.string().optional(),
  user_email: z.string().email().optional()   // Backward compatible
});
```

### Feedback Processing Flow

```
User submits feedback
    ↓
1. Lookup session by message_id
    ↓
2. Update session.feedback column
    ↓
3. Update session.metadata.feedback with details
    ↓
4. If feedback == -1 (negative):
   │
   ├── Extract cache_entry_id from metadata
   │
   └── Call MilvusClient.checkCacheInvalidation()
       → Removes cache entry to prevent serving bad answer
```

### Cache Invalidation on Negative Feedback

**Location**: `feedbackApi.ts:219-241`

```typescript
// If negative feedback, invalidate the cache entry
if (feedback === -1 && session?.metadata?.cache_entry_id) {
  const cacheEntryId = session.metadata.cache_entry_id;
  await milvusClient.checkCacheInvalidation(cacheEntryId);
}
```

---

## 8. Card Context System

### ⚠️ CRITICAL MIGRATION (2026-01-12): conversationId Pattern

**Previous**: Card context used `session_id` for storage/retrieval (OBSOLETE)
**Current**: Card context uses `conversation_id` for threading (PRODUCTION)

**Impact**: 65+ changes across 4 files - session_id is now COMPLETELY OBSOLETE for queries.

### Card Storage (CardContextClient.ts)

**Location**: `src/mastra/databases/CardContextClient.ts`

**Purpose**: Store card data in conversation thread for follow-up questions about metrics

**Storage Table**: `annotetreporting.user_sessions` (stores cards in `metadata.cards[]` JSONB field)

**Key Methods**:

```typescript
// ✅ MIGRATED: Changed from sessionId to conversationId
async saveCardContext(
  conversationId: string,        // ✅ Changed from sessionId
  userEmail: string,
  cardContext: CardContext
): Promise<void>

// ✅ MIGRATED: Changed from sessionId to conversationId
async getAllCardsInSession(
  conversationId: string,        // ✅ Changed from sessionId
  userEmail: string,
  maxCards: number = MAX_CARDS_FOR_FOLLOWUP
): Promise<CardContext[]>
```

### Storage Pattern (PostgreSQL)

**Query for Existing Session**:
```sql
SELECT id, metadata, user_email
FROM annotetreporting.user_sessions
WHERE conversation_id = $1           -- ✅ Changed from session_id = $1
  AND session_expire_ts > NOW()
ORDER BY created_at DESC
LIMIT 1
FOR UPDATE;                          -- Row-level lock to prevent race conditions
```

**Card Storage in metadata.cards[]**:
```json
{
  "id": "msg-uuid-abc",
  "conversation_id": "conv-uuid-123",
  "session_id": "browser-session-xyz",  // Still stored but NEVER queried
  "metadata": {
    "cards": [                          // Array of card contexts
      {
        "cardType": "performance",
        "projectName": "CPTK",
        "cardData": { /* Full card metrics */ },
        "timePeriod": 30,
        "timestamp": 1736697600000
      },
      {
        "cardType": "functional",
        "projectName": "CPTK",
        "cardData": { /* Jira defects */ },
        "timePeriod": 30,
        "timestamp": 1736697700000
      }
    ],
    "cache_entry_id": "...",
    "projects": ["CPTK"],
    "time_period": "last 30 days"
  }
}
```

### Card Types

| Card Type | Data Source | Key Metrics |
|-----------|-------------|-------------|
| `application_info` | ServiceNow CMDB | Owner, criticality, classification |
| `operational` | Statuspage + Opsgenie | Uptime, incidents, MTTR/MTTA |
| `quality` | SonarQube | Coverage, reliability, maintainability |
| `functional` | Jira | Defects by severity, environment |
| `performance` | Datadog | P95 latency, page load, trends |
| `sprintdata` | Jira | Velocity, commitment accuracy |
| `vulnerability` | Snyk/Qualys | CVEs by severity, aging |

### Card Context Flow (Updated)

```
1. User fetches card via /get_all_metrics
    ↓
2. saveCardContextAsync(effectiveConversationId, ...) stores card data
    ↓   (Fire-and-forget async, non-blocking)
    ↓
3. Card stored in conversation thread (metadata.cards[])
    ↓   Query: WHERE conversation_id = $1
    ↓
4. User asks follow-up: "Why is latency so high?"
    ↓
5. Chat endpoint retrieves cardContext by conversation_id
    ↓   getAllCardsInSession(effectiveConversationId, ...)
    ↓
6. Context injected into LLM prompt (last 2 cards)
    ↓
7. LLM answers with specific card metrics from context
```

### Migration Details

**Files Changed** (2026-01-12):
1. **CardContextClient.ts**: 2 method signatures, 2 SQL WHERE clauses
2. **cardsApi.ts**: 1 function signature (saveCardContextAsync), 50+ call sites
3. **agentsApi.ts**: 2 getAllCardsInSession calls
4. **v2Api.ts**: 1 getAllCardsInSession call

**Total Changes**: 65+ across 4 files

**Backward Compatibility**:
- ✅ session_id STILL STORED in database for legacy analytics
- ✅ Old data remains accessible (no data migration required)
- ✅ API signatures unchanged (internal changes only)
- ❌ session_id NEVER USED in WHERE clauses (OBSOLETE for queries)

---

## 8.1. Card Context Migration FAQ

### Q1: When no conversation_id is present, what does the API return?

**Answer**: The API generates a new UUID and returns it.

**Code** (agentsApi.ts:388-393):
```typescript
const effectiveConversationId = (conversation_id && conversation_id.trim() !== "")
  ? conversation_id      // Use provided value
  : uuidv4();            // Generate new UUID for blank/null/undefined

// Response always includes:
{
  conversation_id: effectiveConversationId,  // e.g., "a1b2c3d4-5678-..."
  chat_id: messageId,
  ...
}
```

**Frontend Behavior**: Save this UUID and reuse it for subsequent messages in the same conversation thread.

### Q2: When "default_conversation" is present, what will the API return?

**Answer**: The API returns `"default_conversation"` unchanged, but this value triggers **bypass mode** (no database storage/retrieval).

**Code** (agentsApi.ts:388-391):
```typescript
const isBypassMode = conversation_id === "session_test" || conversation_id === "default_conversation";

// If bypass mode:
// - No message history retrieved (getMsgHist returns null)
// - No card context retrieved (getAllCardsInSession returns [])
// - No session saved to database (insertSession skipped)
```

**Use Case**: Testing and debugging without polluting production data.

### Q3: When genuine conversation_id is present, what will the API return?

**Answer**: The API returns the same `conversation_id` unchanged.

**Code** (agentsApi.ts:388-393):
```typescript
const effectiveConversationId = (conversation_id && conversation_id.trim() !== "")
  ? conversation_id      // Use the provided UUID
  : uuidv4();

// Response:
{
  conversation_id: "conv-uuid-abc-123",  // Same as input
  chat_id: messageId,                    // New UUID for this message
  ...
}
```

**Behavior**:
- Message history retrieved from this conversation thread
- Card context retrieved from this conversation thread
- New message added to this conversation thread

### Migration Status: session_id → conversation_id

**Completion Date**: 2026-01-12

**What Changed**:
- Card context storage/retrieval switched from `session_id` to `conversation_id`
- SQL queries changed from `WHERE session_id = $1` to `WHERE conversation_id = $1`
- 65+ code changes across 4 files

**What Stayed the Same**:
- `session_id` still stored in database (for legacy analytics)
- API signatures unchanged (no breaking changes)
- Old data remains accessible

**Critical Rule**: `session_id` is now **COMPLETELY OBSOLETE for queries**. Only `conversation_id` is used for threading.

---

## 9. Backward Compatibility

### Maintained Compatibility

| Feature | Old Behavior | New Behavior | Compatible? |
|---------|--------------|--------------|-------------|
| conversation_id | Optional | Optional (auto-generate if blank) | ✅ YES |
| chat_id | Sometimes missing | Always returned as messageId | ✅ YES |
| session_id | Required for history | **OBSOLETE for queries** (stored for analytics) | ✅ YES (still accepted) |
| Card context queries | Used session_id | **Now uses conversation_id** | ✅ YES (internal change) |
| mode | default | default (card mode works with conversation_id) | ✅ YES |
| include_tool_data | Optional | Optional | ✅ YES |
| Response format | JSON/NDJSON/SSE | Same formats | ✅ YES |

### Non-Breaking Changes

1. **Auto-generated conversation_id**: Clients not sending conversation_id get a UUID back
2. **Consistent chat_id**: All responses now include chat_id (was sometimes missing)
3. **effectiveConversationId**: Internal change, response format unchanged
4. **Feedback integration**: New endpoint, doesn't affect existing flows
5. **Card context migration** (2026-01-12): Uses conversation_id instead of session_id - internal change only

### Migration Notes

**For Frontend**:
- Save `conversation_id` from response for subsequent requests
- Use `chat_id` for feedback submission
- **Card follow-ups**: Reuse same `conversation_id` for questions about card data
- No code changes required if not using conversation threading

**For Backend Developers**:
- session_id is now OBSOLETE for all database queries
- Use effectiveConversationId for card context storage/retrieval
- session_id still accepted in API (stored but never queried)
- Migration completed 2026-01-12: 65+ changes across 4 files

---

## 10. Data Flow Diagrams

### Complete Request Flow

```
┌─────────────────────────────────────────────────────────────────────┐
│                          USER REQUEST                               │
│  { user_input, conversation_id?, session_id?, user_email?, mode }   │
└───────────────────────────────┬─────────────────────────────────────┘
                                │
                                ▼
┌─────────────────────────────────────────────────────────────────────┐
│                    CONVERSATION THREADING                           │
│  isBypassMode = conversation_id in ["session_test", "default_conv"] │
│  effectiveConversationId = conversation_id || uuidv4()              │
│  messageId = uuidv4()                                               │
└───────────────────────────────┬─────────────────────────────────────┘
                                │
                                ▼
┌─────────────────────────────────────────────────────────────────────┐
│                      PRE-CLASSIFICATION                             │
│  classificationHint = getClassificationHint(user_input)             │
│  LIKELY_GREETING → Fast-path (skip workflow)                        │
│  LIKELY_TOOLS → Full workflow                                       │
│  LIKELY_FOLLOWUP → Load history, full workflow                      │
└───────────────────────────────┬─────────────────────────────────────┘
                                │
           ┌────────────────────┴────────────────────┐
           │                                         │
           ▼                                         ▼
┌─────────────────────┐                ┌─────────────────────────────┐
│   GREETING PATH     │                │      FULL WORKFLOW PATH     │
│                     │                │                             │
│ 1. Return greeting  │                │ 1. Load msgHist             │
│ 2. Save session     │                │ 2. Load cardContext         │
│ 3. Return response  │                │ 3. Check cache              │
│                     │                │ 4. Load feedback context    │
└─────────────────────┘                │ 5. Execute workflow         │
                                       │ 6. Save session             │
                                       │ 7. Add to cache             │
                                       │ 8. Return response          │
                                       └─────────────────────────────┘
                                                    │
                                                    ▼
┌─────────────────────────────────────────────────────────────────────┐
│                          RESPONSE                                   │
│  {                                                                  │
│    user_input,                                                      │
│    conversation_id: effectiveConversationId,  // ALWAYS returned    │
│    chat_id: messageId,                        // ALWAYS returned    │
│    response: [{ text }],                                            │
│    is_response_success: boolean                                     │
│  }                                                                  │
└─────────────────────────────────────────────────────────────────────┘
```

### Session & Cache Relationship

```
┌────────────────────────────────────────────────────────────────────┐
│                     MILVUS CACHE (Global)                          │
│  Collection: agent_cache_qna_index_v2                              │
│  ┌─────────────────────────────────────────────────────────────┐   │
│  │ id: "cache-uuid-1"                                          │   │
│  │ question_vector: [0.023, -0.045, ...]                       │   │
│  │ user_question: "Critical bugs in CPTK last week?"           │   │
│  │ user_answer: "docID-for-answer"                             │   │
│  │ projects: "[\"CPTK\"]"                                      │   │
│  │ time_period: "last week"                                    │   │
│  └─────────────────────────────────────────────────────────────┘   │
└────────────────────────────────────────────────────────────────────┘
         │
         │ Cache hit → link via cacheEntryId
         ▼
┌────────────────────────────────────────────────────────────────────┐
│                  POSTGRESQL SESSIONS (Per User)                    │
│  Table: annotetreporting.user_sessions                             │
│  ┌─────────────────────────────────────────────────────────────┐   │
│  │ id: "msg-uuid-1" (messageId)                                │   │
│  │ session_id: "browser-session-123"  ← OBSOLETE (analytics)   │   │
│  │ user_email: "user@example.com"                              │   │
│  │ conversation_id: "conv-uuid-abc"   ← PRIMARY QUERY KEY      │   │
│  │ question: "Critical bugs in CPTK last week?"                │   │
│  │ answer: "There are 5 critical bugs..."                      │   │
│  │ metadata: {                                                 │   │
│  │   cache_entry_id: "cache-uuid-1",  ← Links to cache         │   │
│  │   projects: ["CPTK"],                                       │   │
│  │   time_period: "last week",                                 │   │
│  │   feedback: { feedback_score: 1, ... },                     │   │
│  │   cards: [                          ← Card context storage  │   │
│  │     {                                                       │   │
│  │       cardType: "functional",                               │   │
│  │       projectName: "CPTK",                                  │   │
│  │       cardData: { /* metrics */ }                           │   │
│  │     }                                                       │   │
│  │   ]                                                         │   │
│  │ }                                                           │   │
│  └─────────────────────────────────────────────────────────────┘   │
│  ┌─────────────────────────────────────────────────────────────┐   │
│  │ id: "msg-uuid-2" (next message in same conversation)        │   │
│  │ conversation_id: "conv-uuid-abc" ← Same thread              │   │
│  │ ...                                                         │   │
│  └─────────────────────────────────────────────────────────────┘   │
│                                                                    │
│  ✅ ALL QUERIES USE: WHERE conversation_id = $1                   │
│  ❌ NEVER QUERY: WHERE session_id = $1 (OBSOLETE)                 │
└────────────────────────────────────────────────────────────────────┘
```

---

## Audit Results

### Files Audited

| File | Status | Notes |
|------|--------|-------|
| `apiSchema.ts` | ✅ PASS | conversation_id optional, proper schema |
| `PostgresSessionClient.ts` | ✅ PASS | Correct insertion/retrieval logic |
| `handler.ts` | ✅ PASS | getMsgHist uses effectiveConversationId |
| `agentsApi.ts /v1/chat` | ✅ PASS | effectiveConversationId throughout |
| `agentsApi.ts /v1/chat/stream` | ✅ PASS | effectiveConversationId throughout |
| `v2Api.ts /v2/chat/stream` | ✅ PASS | effectiveConversationId throughout |
| `cardsApi.ts /get_all_metrics` | ✅ PASS | effectiveConversationId in all responses |
| `CardContextClient.ts` | ✅ PASS | ✅ MIGRATED to conversationId (2026-01-12) |
| `MilvusClient.ts` | ✅ PASS | Global cache by design |
| `feedbackApi.ts` | ✅ PASS | Uses message_id correctly |
| `workflow.ts` | ✅ PASS | Proper step structure |

### Previous Bugs (Now Fixed)

| Bug | Location | Status | Fixed Date |
|-----|----------|--------|------------|
| Greeting fast-path used raw conversation_id | agentsApi.ts | ✅ FIXED | 2026-01-12 |
| Missing conversation_id in cardsApi responses (18 locations) | cardsApi.ts | ✅ FIXED | 2026-01-12 |
| Card context used sessionId instead of conversationId | CardContextClient.ts, cardsApi.ts, agentsApi.ts, v2Api.ts | ✅ FIXED | 2026-01-12 |

### Current Issues: NONE

All endpoints correctly implement:
- effectiveConversationId generation before any processing
- messageId generation per request
- Bypass mode detection
- Response includes both conversation_id and chat_id
- Session storage with proper IDs
- Cache linking via cacheEntryId
- Card context uses conversationId (NOT sessionId) ✅ MIGRATED 2026-01-12

**Migration Completed**: 65+ changes across 4 files to switch card context from sessionId to conversationId pattern. session_id is now OBSOLETE for queries and stored for legacy analytics only.

---

**Document Generated**: 2026-01-12 (Post-Migration)
**Migration Completed**: 2026-01-12 (Card Context: sessionId → conversationId)
**Audit Completed By**: Claude Sonnet 4.5
**Changes**: 65+ code changes across 4 files + comprehensive documentation update
**Status**: ✅ Production-ready - All systems using conversationId pattern
