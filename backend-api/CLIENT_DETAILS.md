# CLIENT_DETAILS.md - MCP Client Complete Reference

**Last Updated**: 2026-03-18

> This document provides comprehensive documentation for the MCP Client repository architecture, including all APIs, workflow steps, database clients, caching system, feedback system, services layer, RBAC permission gate, historical context injection, structured answer parsing, LLM integration, data import scheduler, and alert framework.

---

## Table of Contents

1. [Overview](#1-overview)
2. [Architecture](#2-architecture)
3. [API Endpoints Reference](#3-api-endpoints-reference)
4. [Workflow Steps](#4-workflow-steps)
5. [Database Clients](#5-database-clients)
6. [Caching System](#6-caching-system)
7. [Feedback System](#7-feedback-system)
8. [Services Layer](#8-services-layer)
9. [LLM Integration](#9-llm-integration)
10. [Permission Gate (RBAC)](#10-permission-gate-rbac)
11. [Historical Context Injection](#11-historical-context-injection)
12. [Structured Answer Parsing](#12-structured-answer-parsing)
13. [Configuration](#13-configuration)
14. [Performance Metrics](#14-performance-metrics)
15. [Error Handling](#15-error-handling)
16. [Data Import Scheduler](#16-data-import-scheduler)
17. [Alert Framework](#17-alert-framework)
18. [Code Reference Index](#18-code-reference-index)

---

## 1. Overview

### Stack Summary

| Component | Technology | Version |
|-----------|------------|---------|
| **Runtime** | Bun | 1.x |
| **Framework** | Hono | 4.9.7 |
| **Workflow Engine** | Mastra | 0.12.2 |
| **Language** | TypeScript | 5.x |
| **Port** | 4000 | - |
| **Swagger UI** | `/docs` | - |
| **OpenAPI Spec** | `/openapi` | - |

### Quick Start

```bash
# Start the MCP Client
cd /mnt/c/Users/'ABHIK MAITI'/OneDrive/Desktop/demo/annotetsec-mcp-client-performance-repo--main
bun run dev

# Test endpoints
curl http://localhost:4000/v1/ping         # Health check
curl http://localhost:4000/health          # Comprehensive health
curl http://localhost:4000/docs            # Swagger UI
```

### Repository Structure

```
annotetsec-mcp-client-performance-repo--main/
├── src/mastra/
│   ├── index.ts                    # Main app, route mounting
│   ├── setup.ts                    # Initialization (Milvus, MCP client)
│   │
│   ├── api/                        # API Endpoints (27+ endpoints)
│   │   ├── agentsApi.ts (2245)     # Chat APIs, StreamingAdapter
│   │   ├── v2Api.ts (1233)         # SSE streaming endpoint
│   │   ├── cardsApi.ts (7015)      # Card generation, insights
│   │   ├── feedbackApi.ts (1029)   # Feedback submission/retrieval
│   │   ├── healthApi.ts (359)      # Health checks
│   │   ├── reportsApi.ts           # Report generation
│   │   ├── conversationsApi.ts     # Conversation listing
│   │   ├── suggestionsApi.ts       # Suggested questions
│   │   ├── metricsApi.ts           # Internal metrics
│   │   ├── handler.ts (733)        # Shared handlers
│   │   ├── handler_reports.ts (2771) # Report generation logic
│   │   ├── apiSchema.ts            # Zod schemas
│   │   ├── helpers/
│   │   │   └── intentExtraction.ts (992) # LLM intent extraction
│   │   └── middleware/
│   │       ├── permissionGate.ts   # RBAC permission gate (549 lines)
│   │       ├── permissionService.ts # DB role → tools lookup (145 lines)
│   │       ├── opaAuthz.ts         # OPA authorization middleware (154 lines)
│   │       ├── opaClient.ts        # OPA REST API client (174 lines)
│   │       ├── auth.ts             # Auth middleware
│   │       ├── jwtAuth.ts          # JWT extraction & validation (179 lines)
│   │       ├── jwtHelpers.ts       # JWT override helpers
│   │       └── requestLogger.ts    # Request logging
│   │
│   ├── workflow/                   # Mastra Workflow (9829 lines total)
│   │   ├── workflow.ts (217)       # Workflow builder
│   │   ├── steps.ts (3654)         # 7 workflow steps
│   │   ├── prompts.ts (5416)       # 11+ LLM prompts
│   │   └── persona.ts (542)        # AI persona & knowledge base
│   │
│   ├── agents/                     # LLM Agents
│   │   └── agents.ts (200+)        # 6 agent definitions
│   │
│   ├── databases/                  # Database Clients (18 clients)
│   │   ├── MilvusClient.ts (844)   # Vector cache
│   │   ├── PostgresSessionClient.ts (1294) # Sessions + feedback
│   │   ├── PostgresClient.ts       # Cache table operations
│   │   ├── DatadogPerformanceClient.ts (1078) # Datadog metrics
│   │   ├── SnykVulnerabilityClient.ts (756) # Snyk vulnerabilities
│   │   ├── VulnerabilityMetricsClient.ts (3807) # Vuln aggregation
│   │   ├── CodeQualityMetricsClient.ts (456) # SonarQube metrics
│   │   ├── SprintDataClient.ts (474) # Sprint velocity
│   │   ├── JiraDefectsClient.ts    # Jira defects
│   │   ├── CardCacheClient.ts (563) # Card data caching
│   │   ├── CardContextClient.ts (709) # Card context storage
│   │   ├── SharedPoolManager.ts (743) # PostgreSQL pool singleton
│   │   └── ... (4 more clients)
│   │
│   ├── services/                   # Analysis Services (14 services)
│   │   ├── VulnerabilityAnalysisService.ts (2461)
│   │   ├── PerformanceAnalysisService.ts (2567)
│   │   ├── FunctionalDefectsAnalysisService.ts (1771)
│   │   ├── CodeQualityAnalysisService.ts (1355)
│   │   ├── SprintDataAnalysisService.ts (1284)
│   │   ├── OperationalAnalysisService.ts (1512)
│   │   ├── TeamComparisonService.ts (937)
│   │   ├── PerformanceComparisonService.ts (777)
│   │   └── ... (6 more services)
│   │
│   ├── config/
│   │   └── feedback.config.ts      # Feedback system settings
│   │
│   ├── utils/                      # Utility Functions
│   │   ├── structuredAnswerParser.ts # structured_answer JSON parser (867 lines)
│   │   ├── tokenBudget.ts          # Token budget enforcement
│   │   ├── semantic-similarity.ts  # Cross-session matching
│   │   ├── hybrid-similarity.ts    # Metadata validation
│   │   ├── chart_adapter.ts        # Chart transformation
│   │   ├── cardFormatting.ts       # Card→JSON for LLM context (72 lines)
│   │   └── ... (10+ utilities)
│   │
│   ├── types/
│   │   └── cardContext.ts           # Card context types & constants (256 lines)
│   │
│   └── latency/
│       └── index.ts                # Latency tracking
│
├── docs/                           # Documentation
│   ├── CACHING.md                  # Caching architecture
│   ├── FEEDBACK_DOCUMENTATION.md   # Feedback system
│   ├── STREAMING.md                # Streaming endpoints
│   ├── SESSIONS.md                 # Session management
│   └── insights.md                 # Insights architecture
│
└── package.json
```

---

## 2. Architecture

### Data Flow Diagram

```
User Query
    │
    ▼
┌─────────────────────────────────────────────────────────────────────┐
│                         MCP Client (Port 4000)                       │
│                                                                       │
│  ┌──────────────┐   ┌──────────────┐   ┌──────────────┐             │
│  │  /v1/chat    │   │ /v1/chat/    │   │ /v2/chat/    │             │
│  │   (JSON)     │   │   stream     │   │   stream     │             │
│  │              │   │  (NDJSON)    │   │   (SSE)      │             │
│  └──────┬───────┘   └──────┬───────┘   └──────┬───────┘             │
│         │                  │                  │                      │
│         └──────────────────┼──────────────────┘                      │
│                            │                                         │
│                            ▼                                         │
│  ┌────────────────────────────────────────────────────────────────┐ │
│  │              Layer 0: Feedback Invalidation                    │ │
│  │              Pre-check to prevent serving disliked answers     │ │
│  └─────────────────────────────┬──────────────────────────────────┘ │
│                                │                                     │
│                                ▼                                     │
│  ┌────────────────────────────────────────────────────────────────┐ │
│  │              Layer 1: Milvus Vector Search                     │ │
│  │   ≥0.95 → Direct Match (<100ms)                               │ │
│  │   0.80-0.89 → Smart Match (metadata validation, 2-4s)         │ │
│  └─────────────────────────────┬──────────────────────────────────┘ │
│                                │                                     │
│                    ┌───────────┴───────────┐                        │
│                    │      Cache Hit?       │                        │
│                    └───────────┬───────────┘                        │
│                          Yes   │   No                               │
│                    ┌───────────┴───────────┐                        │
│                    ▼                       ▼                        │
│  ┌─────────────────────┐   ┌────────────────────────────────────┐  │
│  │  Return Cached      │   │        Mastra Workflow             │  │
│  │  Response (<100ms)  │   │  ┌─────────────────────────────┐   │  │
│  └─────────────────────┘   │  │ StepUserQuestionClassifier  │   │  │
│                            │  │   (configurable, ~200ms)    │   │  │
│                            │  └──────────────┬──────────────┘   │  │
│                            │                 ▼                   │  │
│                            │  ┌─────────────────────────────┐   │  │
│                            │  │  StepCheckProjectName       │   │  │
│                            │  │     (Regex, ~50ms)          │   │  │
│                            │  └──────────────┬──────────────┘   │  │
│                            │                 ▼                   │  │
│                            │  ┌─────────────────────────────┐   │  │
│                            │  │  StepUserQuestionIntent     │   │  │
│                            │  │   (configurable, 1-2s)      │   │  │
│                            │  └──────────────┬──────────────┘   │  │
│                            │                 ▼                   │  │
│                            │  ┌─────────────────────────────┐   │  │
│                            │  │  StepToolCallConcurrent     │   │  │
│                            │  │     (Parallel, 1-3s)        │   │  │
│                            │  └──────────────┬──────────────┘   │  │
│                            │                 ▼                   │  │
│                            │  ┌─────────────────────────────┐   │  │
│                            │  │  StepGenerateResponse       │   │  │
│                            │  │   (configurable, 2-4s)      │   │  │
│                            │  └──────────────┬──────────────┘   │  │
│                            │                 ▼                   │  │
│                            │  ┌─────────────────────────────┐   │  │
│                            │  │ StepFinalAggregatedResponse │   │  │
│                            │  │     (Charts/Tables, <100ms) │   │  │
│                            │  └─────────────────────────────┘   │  │
│                            └────────────────────────────────────┘  │
│                                           │                        │
│                                           ▼                        │
│  ┌────────────────────────────────────────────────────────────────┐│
│  │                      MCP Server (Port 8000)                    ││
│  │  ┌──────────┐ ┌──────────┐ ┌──────────┐ ┌──────────┐          ││
│  │  │ Datadog  │ │  Snyk    │ │  Jira    │ │ SonarQube│  ...     ││
│  │  │SQL Agent │ │SQL Agent │ │  API     │ │SQL Agent │          ││
│  │  └──────────┘ └──────────┘ └──────────┘ └──────────┘          ││
│  └────────────────────────────────────────────────────────────────┘│
└─────────────────────────────────────────────────────────────────────┘
```

### Component Relationships

| Component | Depends On | Provides |
|-----------|-----------|----------|
| **agentsApi** | MilvusClient, PostgresSessionClient, Workflow | Chat endpoints |
| **Workflow** | Steps, Agents, MCP Client | Query orchestration |
| **MilvusClient** | PostgresClient, OpenAI Embeddings | Vector cache |
| **PostgresSessionClient** | PostgresBaseClient | Session storage |
| **Services** | Database Clients, LLM Agents | Analysis results |
| **cardsApi** | Services, Analysis Services | Card data |

---

## 3. API Endpoints Reference

### Summary Table

| Category | Count | Base Path | Key Endpoints |
|----------|-------|-----------|---------------|
| **Chat** | 3 | `/v1`, `/v2` | `/chat`, `/chat/stream` |
| **Cards** | 5+ | `/cards` | `/get_all_metrics`, `/v1/insights` |
| **Feedback** | 7 | `/v1/feedback` | `/submit`, `/analytics`, `/bad-reviews` |
| **Reports** | 1 | `/reports` | `/generate_report` |
| **Conversations** | 1 | `/v1/conversations` | `/list` |
| **Suggestions** | 1 | `/v1/suggestions` | `/questions` |
| **Health** | 3 | `/` | `/health`, `/v1/ping` |
| **Metrics** | 4 | `/metrics` | `/cache-writes`, `/circuit-breakers` |

---

### 3.1 Chat APIs

#### POST /v1/chat
**Non-streaming JSON response**

| Property | Value |
|----------|-------|
| **File** | `agentsApi.ts:420-1100` |
| **Content-Type** | `application/json` |
| **Latency** | 4-8s (miss), <100ms (hit) |

**Request Schema:**
```typescript
{
  user_input: string;           // Required - The user's question
  model_name?: SupportedModel;  // "gemini-2.5-flash" (default)
  conversation_id?: string;     // Thread identifier
  session_id?: string;          // Browser session
  user_email?: string;          // User identifier
  user_role?: string;           // RBAC role (default: "idp_super_admin")
  mode?: "default" | "card";    // Context mode
  include_tool_data?: boolean;  // Include raw tables/charts
}
```

**Response Schema:**
```typescript
{
  user_input: string;
  conversation_id: string;
  chat_id: string;              // Message UUID for feedback
  response: Array<{ text: string }>;
  toolData?: Array<{            // When include_tool_data: true
    toolName: string;
    toolData: any;
  }>;
  is_response_success: boolean;
  // Permission denied (HTTP 403):
  permission_denied?: boolean;
  denied_category?: string;
  allowed_categories?: string[];
}
```

---

#### POST /v1/chat/stream
**NDJSON streaming response**

| Property | Value |
|----------|-------|
| **File** | `agentsApi.ts:1142-2100` |
| **Content-Type** | `application/x-ndjson` |
| **Latency** | TTFB <1s |

**Stream Event Types:**
```
{"type":"status","data":"Understanding your question..."}
{"type":"token","data":"CMDM is performing well..."}
{"type":"table","data":{"format":"table","headers":[...],"rows":[...]}}
{"type":"chart","data":{"format":"chart","chartType":"bar","data":[...]}}
{"type":"done","data":{"is_response_success":true,"chat_id":"uuid"}}
```

---

#### POST /v2/chat/stream
**SSE (Server-Sent Events) streaming response**

| Property | Value |
|----------|-------|
| **File** | `v2Api.ts:58-1230` |
| **Content-Type** | `text/event-stream` |
| **Latency** | TTFB <1s |
| **Browser Support** | Native EventSource |

**SSE Event Format:**
```
event: progress
data: {"type":"progress","data":"Understanding..."}

event: message
data: {"type":"answer","data":"CMDM is performing..."}

event: message
data: {"type":"structured_answer","data":{...StructuredAnswer JSON...}}

event: message
data: {"type":"table","data":{"format":"table",...}}

event: message
data: {"type":"chart","data":{"format":"chart",...}}

event: message
data: {"type":"card","data":{...CardContext...}}

event: error
data: {"type":"error","data":"Permission denied message","chat_id":"uuid"}

event: end
data: {"type":"end","data":"Stream ended","chat_id":"uuid","conversation_id":"uuid"}
```

**StreamingAdapter** (`agentsApi.ts:95-246` - class definition):
- Unified interface for both NDJSON and SSE formats
- Methods: `writeAnswer()`, `writeStructuredAnswer()` (SSE only), `writeProgress()`, `writeChart()`, `writeTable()`, `writeCard()`, `writeError()`, `writeEnd()`
- `writeStructuredAnswer()`: Emits parsed `structured_answer` JSON (see Section 12)
- `writeError()`: Used for permission denials (C3 FIX) and streaming errors

---

### 3.2 Card APIs

#### POST /cards/get_all_metrics
**Card data retrieval (no LLM calls)**

| Property | Value |
|----------|-------|
| **File** | `cardsApi.ts:3265-3500` |
| **Latency** | 1-2s (cache miss), 50-200ms (cache hit) |

**Request:**
```typescript
{
  projectName: string;          // e.g., "CMDM", "SFDC"
  cardType: "vulnerability" | "performance" | "codeQuality" |
            "operational" | "sprint" | "functional";
  session_id?: string;
  conversation_id?: string;
  user_email?: string;
  user_role?: string;           // RBAC role (default: "idp_super_admin")
}
```

**Permission Gate**: Cards API enforces RBAC on both query-mode and direct metricName paths. Returns HTTP 403 with `error: "permission_denied"` if user's role does not have access to the requested card type. Cache invalidation (`/cache/invalidate`) and cache status (`/cache/status`) require admin role.

---

#### POST /v1/insights
**LLM-generated insights (separated from card data)**

| Property | Value |
|----------|-------|
| **File** | `cardsApi.ts:5713-5900` |
| **Latency** | 3-5s |
| **Purpose** | Fresh insights + suggested questions |

**Impact**: 60-75% faster card loading (data: 1-2s, insights: 3-5s parallel)

---

### 3.3 Feedback APIs

| Endpoint | Method | Description | File Line |
|----------|--------|-------------|-----------|
| `/v1/feedback/submit` | POST | Submit feedback for message | `feedbackApi.ts:140-350` |
| `/v1/feedback/user/:email` | GET | Get user's feedback history | `feedbackApi.ts:356-485` |
| `/v1/feedback/analytics` | GET | Aggregate statistics | `feedbackApi.ts:491-608` |
| `/v1/feedback/message/:id` | GET | Get feedback for message | `feedbackApi.ts:614-750` |
| `/v1/feedback/ping` | GET | Health check | `feedbackApi.ts:756-772` |
| `/v1/feedback/bad-reviews` | POST | Clustered negative feedback | `feedbackApi.ts:825-894` |
| `/v1/feedback/quality-metrics` | POST | Quality metrics summary | `feedbackApi.ts:950-1026` |

**Submit Feedback Request:**
```typescript
{
  message_id: string;           // UUID from chat_id
  feedback: -1 | 0 | 1;         // Thumbs down/neutral/up
  feedback_text?: string;       // Optional comment
  user_email?: string;          // For ownership validation
}
```

**Cache Invalidation**: Negative feedback (-1) automatically invalidates the cached answer to prevent serving disliked responses.

---

### 3.4 Reports API

#### POST /reports/generate_report
| Property | Value |
|----------|-------|
| **File** | `reportsApi.ts:7-118`, `handler_reports.ts` (2771 lines) |
| **Purpose** | Generate HTML reports for multiple projects |

**Request:**
```typescript
{
  projectNames: string[];       // ["CMDM", "SFDC", "Core Services"]
  last_n_days: number;          // 1-365 (default: 30)
  teamName: string;             // "Customer Engineering"
  channelEmail: string;         // Recipient email
}
```

---

### 3.5 Health APIs

| Endpoint | Description | Response |
|----------|-------------|----------|
| `GET /health` | Comprehensive health check | `{status, checks, uptime}` |
| `GET /v1/ping` | Simple ping | `"pong -- Agents API"` |

**Health Check Components** (`healthApi.ts:238-356`):
- `postgres_data`: Data database connectivity
- `postgres_cache`: Cache database connectivity
- `milvus`: Vector database connectivity
- `mcp_server`: MCP Server connectivity
- `cache_write_queue`: Queue capacity status

---

### 3.6 Conversations API

#### POST /v1/conversations/list
| Property | Value |
|----------|-------|
| **File** | `conversationsApi.ts` |
| **Purpose** | List user's conversations |

**Request:**
```typescript
{
  user_email: string;
  limit?: number;               // Default: 50
}
```

---

### 3.7 Metrics APIs

| Endpoint | Description |
|----------|-------------|
| `GET /metrics/cache-writes` | Pending cache write queue stats |
| `GET /metrics/auto-repair` | Auto-repair statistics |
| `GET /metrics/circuit-breakers` | Circuit breaker states |

---

## 4. Workflow Steps

### Overview

The Mastra workflow processes user questions through 7 steps. Total latency: **4-8s** (cache miss), **<100ms** (cache hit).

| Step | Agent/Method | Latency | Purpose |
|------|--------------|---------|---------|
| 1. **StepUserQuestionClassifier** | Configurable (default: gemini-2.5-flash) | ~200ms | Classify: "tools"/"direct"/"followup" |
| 2. **StepCheckProjectName** | Regex + Fuzzy | ~50ms | Resolve project names |
| 3. **StepUserQuestionIntent** | Configurable (default: gemini-2.5-flash) | 1-2s | Tool selection from 26+ tools |
| 4. **StepToolCallConcurrent** | Parallel Execution | 1-3s | Execute MCP calls (max 5 parallel) |
| 5. **StepGenerateResponse** | Configurable (default: gemini-2.5-flash) | 2-4s | Natural language synthesis |
| 6. **StepFinalAggregatedResponse** | N/A | <100ms | Charts/tables generation |
| 7. **StepGreetingResponse** | Configurable (default: gemini-2.5-flash) | 1-3s | Direct Q&A (bypass tools) |

> **Note**: All LLM steps use `runtimeContext.get("selectedModel")` which defaults to `gemini-2.5-flash` but can be overridden per request via the `model_name` parameter. See `agents.ts:55-75` for model selection logic.

### Step Details

#### StepUserQuestionClassifier
**File**: `steps.ts:1891-2012`

**Input**: User question, conversation history
**Output**: Classification ("tools" | "direct" | "followup")

**Classification Logic**:
- `tools`: Question requires MCP tools (bugs, vulnerabilities, metrics)
- `direct`: General question or greeting
- `followup`: References previous conversation

**System Prompt**: `PROMPT_COMBINED_CLASSIFIER` (`prompts.ts`)

---

#### StepCheckProjectName
**File**: `steps.ts:2267-2302`

**Input**: Question with project references
**Output**: Resolved project names

**Features**:
- Regex pattern matching for project names
- Fuzzy matching (94% threshold) via `thefuzz`
- Maps synonyms: "chair person tool kit" → "demo/bookfairs-cptk"

---

#### StepUserQuestionIntent
**File**: `steps.ts:2307-2442`

**Input**: Question, resolved projects
**Output**: Intent, tool selection, question type

**System Prompt**: `PROMPT_INTENT_N_QUESTYPE` (`prompts.ts`)

**Tool Selection**: Selects from 26+ available MCP tools based on:
- Domain (Datadog, Snyk, Jira, SonarQube, etc.)
- Metric type (bugs, vulnerabilities, latency)
- Time period

---

#### StepToolCallConcurrent
**File**: `steps.ts:2444-2499`

**Input**: Selected tools, parameters
**Output**: Tool results (raw data)

**Features**:
- Parallel execution (up to 5 concurrent calls)
- Timeout handling per tool
- Error aggregation

---

#### StepGenerateResponse
**File**: `steps.ts:2501-3084`

**Input**: Tool results, question context
**Output**: Natural language response

**System Prompts**:
- `PROMPT_FINAL_INDIVIDUAL_RESPONSE`: Standard response formatting
- `TABLE_FORMATTING_CONTEXTUAL`: Smart row/column selection
- `OUTPUT_STRUCTURE_STANDARD`: Response structure

**Table Summarization**:
- ≤8 rows: Show all
- >8 rows: Select 4-6 most relevant (CRITICAL/HIGH priority)
- >5 columns: Reduce to 3-5 most relevant

---

#### StepFinalAggregatedResponse
**File**: `steps.ts:3215-3654`

**Input**: Individual responses, tool data
**Output**: Final response with charts/tables

**Chart Generation**:
- Uses `transformToChartSchema()` from `chart_adapter.ts`
- Supported types: bar, line, pie, radar

---

#### StepGreetingResponse
**File**: `steps.ts:2014-2265`

**Input**: Direct/followup question
**Output**: Conversational response

**System Prompt**: `PROMPT_DIRECT_QNA` (`prompts.ts`)

---

### Workflow Branching

```
User Question
     │
     ▼
StepUserQuestionClassifier
     │
     ├─── classification = "direct" ───► StepGreetingResponse
     │
     ├─── classification = "followup" ─► StepGreetingResponse
     │
     ├─── classification = "out_of_scope" ──► Return OUT_OF_SCOPE_RESPONSE (static)
     │
     └─── classification = "tools" ────► StepCheckProjectName
                                              │
                                              ▼
                                        StepUserQuestionIntent
                                              │
                                              ▼
                                        StepToolCallConcurrent
                                              │
                                              ▼
                                        StepGenerateResponse
                                              │
                                              ▼
                                        StepFinalAggregatedResponse
```

### Advanced Workflow Features

#### Combined Classifier Optimization
**File**: `steps.ts:1891-2012`

The classifier extracts BOTH classification AND intent in a single LLM call when possible, reducing API calls.

#### SafetyNet / Vague Query Logic
**File**: `steps.ts:2335-2359`

Handles ambiguous comparison queries like "compare with X", "vs Y" patterns:
- Detects vague queries with no conversation history
- Prompts for clarification instead of making assumptions

#### Out-of-Scope Detection
**File**: `steps.ts:1973-1975`

Returns a static polite decline response from `persona.ts:OUT_OF_SCOPE_RESPONSE` for queries outside the system's capabilities.

#### Team Comparison Service
**File**: `steps.ts:3361-3406`

Dedicated LLM calls for team/project comparison scenarios with specialized prompts.

#### Query Decomposition
**File**: `steps.ts` (flow)

The `queryDecomposed` flag tracks when multi-project queries have been split for parallel processing.

---

## 5. Database Clients

### Summary Table

| Client | Table/Collection | Lines | Purpose |
|--------|-----------------|-------|---------|
| **MilvusCacherClient** | `agent_cache_qna_index` | 844 | Vector semantic cache |
| **PostgresSessionClient** | `annotetreporting.user_sessions` | 1294 | Sessions + feedback |
| **PostgresClient** | `annotetreporting.user_cache` | 209 | Q&A cache entries |
| **PostgresBaseClient** | N/A (base class) | 240 | Base class for PostgreSQL clients |
| **PostgresUserRoleClient** | `user_roles` | 48 | User role management |
| **DatadogPerformanceClient** | `application_performance_metrics` | 1078 | Datadog APM/RUM |
| **SnykVulnerabilityClient** | `code_vulnerabilities` | 756 | Snyk vulnerabilities |
| **VulnerabilityMetricsClient** | `code_vulnerabilities` | 3807 | Vuln aggregation |
| **CodeQualityMetricsClient** | `code_quality_metrics` | 456 | SonarQube metrics |
| **SprintDataClient** | `sprint_jira_data` | 474 | Sprint velocity |
| **JiraDefectsClient** | `sprint_jira_defects` | 377 | Jira defects |
| **JiraProjectClient** | `jira_projects` | 201 | Jira project operations |
| **CardCacheClient** | `card_cache` | 563 | Card data cache |
| **CardContextClient** | `card_contexts` | 709 | Card context storage |
| **FunctionalDefectsMetricsClient** | `functional_defects_metrics` | 1375 | Defect analysis |
| **VulnerabilityRemediationInsightsClient** | `remediation_insights` | 1021 | Remediation data |
| **ConversationCoordinator** | N/A (utility) | 159 | Conversation state management |
| **SharedPoolManager** | N/A (utility) | 743 | PostgreSQL pool singleton |

---

### 5.1 MilvusCacherClient

**File**: `databases/MilvusClient.ts` (844 lines)

**Purpose**: Vector semantic caching with metadata validation

**Collection Schema** (`agent_cache_qna_index`):
```typescript
{
  id: string;                   // UUID
  question_vector: number[];    // 1536 dimensions (OpenAI embedding)
  user_question: string;        // Original question text
  user_answer: string;          // docID reference
  ts_epoch_created: number;     // Creation timestamp
  ts_epoch_expiry: number;      // TTL (3hr default)
  projects: string;             // JSON array: '["CMDM","SFDC"]'
  time_period: string;          // e.g., "last week", "last 7 days"
}
```

**Key Methods**:

| Method | Purpose | Latency |
|--------|---------|---------|
| `searchSemanticCache()` | Vector similarity search | <100ms |
| `addToCache()` | Insert new cache entry | ~200ms |
| `compareProjects()` | Project name validation | <1ms |
| `checkSchemaFields()` | Schema detection (backward compat) | ~50ms |

**Thresholds** (defined in `feedback.config.ts:62-66`, used by `MilvusClient.ts`):
```typescript
DIRECT_MATCH: 0.90,      // ≥0.90: Direct cache hit
SMART_MATCH: 0.80,       // 0.80-0.89: Smart validation
LLM_VERIFICATION: 0.70,  // 0.70-0.79: Optional LLM fallback
```

---

### 5.2 PostgresSessionClient

**File**: `databases/PostgresSessionClient.ts` (1294 lines)

**Purpose**: Session storage, feedback management, cross-session learning

**Table Schema** (`annotetreporting.user_sessions`):
```sql
CREATE TABLE annotetreporting.user_sessions (
  id UUID PRIMARY KEY,              -- Message UUID
  session_id VARCHAR(255),          -- Browser session
  user_email VARCHAR(255),          -- User identifier
  conversation_id VARCHAR(255),     -- Thread ID
  question TEXT,                    -- User question
  answer TEXT,                      -- AI response
  feedback SMALLINT,                -- Legacy: -1, 0, 1
  metadata JSONB,                   -- Extended data
  created_at TIMESTAMP,
  session_expire_ts TIMESTAMP       -- 24hr TTL
);

-- Metadata structure:
{
  cache_entry_id: "uuid",           -- Link to cache
  projects: ["CMDM", "SFDC"],       -- Extracted projects
  time_period: "last week",         -- Time reference
  tools: [...],                     -- Tools used
  feedback: {                       -- Detailed feedback
    feedback_score: -1,
    feedback_text: "outdated data",
    timestamp: 1735657200000,
    user_email: "user@example.com"
  }
}
```

**Key Methods**:

| Method | Purpose | File Line |
|--------|---------|-----------|
| `insertSession()` | Store new session | 67-119 |
| `getConversations()` | Retrieve history | 121-174 |
| `updateFeedback()` | Update feedback | 188-270 |
| `getSemanticNegativeFeedback()` | Cross-session negative | 662-780 |
| `getSemanticNegativeFeedbackViaMilvus()` | Milvus-based negative (O(1)) | 794-890 |
| `getSemanticPositiveFeedback()` | Project-scoped positive | 911-1005 |
| `getFeedbackAnalytics()` | Aggregate stats | - |

---

### 5.3 DatadogPerformanceClient

**File**: `databases/DatadogPerformanceClient.ts` (1078 lines)

**Purpose**: Direct PostgreSQL queries for Datadog APM/RUM metrics

**Table**: `public.application_performance_metrics`

**Key Methods**:
- `getP95Latency()`: P95 latency percentile
- `getErrorRate()`: Error rate percentage
- `getPageLoadTime()`: RUM page load metrics
- `getServicePerformance()`: Service-level metrics

---

### 5.4 SnykVulnerabilityClient

**File**: `databases/SnykVulnerabilityClient.ts` (756 lines)

**Purpose**: Vulnerability data from Snyk

**Table**: `public.code_vulnerabilities`

**Key Methods**:
- `getVulnerabilitiesBySeverity()`: Group by CRITICAL/HIGH/MEDIUM/LOW
- `getCriticalVulnerabilities()`: Critical issues only
- `getVulnerabilityTrends()`: Time-series data

---

## 6. Caching System

### Overview

**Documentation**: [`docs/CACHING.md`](./docs/CACHING.md)

**Architecture**: Hybrid multi-layer with metadata-enhanced validation

| Layer | Source | Threshold | Latency | Description |
|-------|--------|-----------|---------|-------------|
| 0 | Feedback Invalidation | N/A | <1ms | Pre-check for disliked answers |
| 1a | Milvus Direct | ≥0.90 | <100ms | High confidence semantic match |
| 1b | Milvus Smart | 0.80-0.89 | 2-4s | Metadata validation required |
| 1c | LLM Verification | 0.70-0.79 | 3-5s | Optional LLM fallback (controlled by `USE_LLM_FOR_CACHING` env var) |
| 2 | PostgreSQL Exact | 1.0 | ~50ms | Fallback text match |
| 3 | Full Workflow | N/A | 4-8s | Cache miss, generate new |

> **Note**: The 6-layer system has 4 active tiers (0, 1a, 2, 3) and 2 optional tiers (1b smart match, 1c LLM verification). Thresholds defined in `feedback.config.ts:62-66`.

### Metadata-Enhanced Caching

**Problem Solved**: Without metadata, "Critical bugs in CPTK?" matched "Critical bugs in CMDM?" (wrong project!)

**Solution**: Extract and validate `projects` and `time_period` metadata.

**Extraction** (`semantic-similarity.ts:extractMetadataFromQuestion()`):
```typescript
// Input: "Show critical vulnerabilities in CMDM from last week"
// Output: { projects: ["CMDM"], time_period: "last week" }
```

**Validation Flow**:
```
User: "Critical bugs in CPTK?"
  ├─ User metadata: { projects: ["CPTK"], time_period: "NA" }
  │
  ▼
Cache finds: "Critical bugs in CMDM?" (similarity: 0.95)
  ├─ Cached metadata: { projects: ["CMDM"], time_period: "NA" }
  │
  ▼
Validation: projects ["CPTK"] vs ["CMDM"] → NO MATCH
  │
  ▼
Result: ✅ Cache MISS (correctly forces new query)
```

### Dual-Path Matching

**Direct Match Path** (≥0.90 similarity):
1. Vector search finds high-confidence match
2. Metadata validation only (no LLM)
3. Return cached answer immediately
4. Latency: <100ms

**Smart Match Path** (0.80-0.89 similarity):
1. Vector search finds moderate match
2. Extract metadata from both questions
3. Validate project and time_period overlap
4. Return if validated, else continue to workflow
5. Latency: 2-4s

### Cache Population

**File**: `handler.ts:addQuestionAnswerToMilvusNPGDB()`

```typescript
// Only cache when:
// - mode !== "card" (card context varies)
// - validated_session_id exists
// - hasAllToolsSucceeded(toolDataArray) is true
```

**Milvus Entry Creation**:
```typescript
{
  id: uuidv4(),
  question_vector: await embed(user_input),  // 1536 dims
  user_question: user_input,
  user_answer: answer_doc_id,
  ts_epoch_expiry: now + (3 * 60 * 60),  // 3hr TTL
  projects: JSON.stringify(extractedProjects),
  time_period: extractedTimePeriod
}
```

---

## 7. Feedback System

### Overview

**Documentation**: [`docs/FEEDBACK_DOCUMENTATION.md`](./docs/FEEDBACK_DOCUMENTATION.md)

**Architecture**: Cross-session semantic matching with project-scoped positive feedback

### Feedback Types

| Type | Scope | Threshold | Limit | Rationale |
|------|-------|-----------|-------|-----------|
| **Negative** | Global (all projects) | 0.25 | 2 items | Mistakes apply universally |
| **Positive** | Project-scoped | 0.25 | 1 item | Success patterns are project-specific |

> **Note**: Both thresholds standardized to 0.25 in `feedback.config.ts:52` and `PostgresSessionClient.ts:671,920`. Documentation referring to 0.35/0.40 is outdated.

### Configuration

**File**: `config/feedback.config.ts`

```typescript
export const FEEDBACK_CONFIG = {
  ttlDays: 1,                    // Look back 1 day
  negativeFeedbackLimit: 2,       // Max 2 negative
  positiveFeedbackLimit: 1,       // Max 1 positive
  minSimilarity: 0.25,            // 25% minimum similarity
  cacheSimilarityThresholds: {
    DIRECT_MATCH: 0.90,
    SMART_MATCH: 0.80,
    LLM_VERIFICATION: 0.70,
  },
};
```

### Token Budget System

**File**: `utils/tokenBudget.ts`

| Setting | Value | Purpose |
|---------|-------|---------|
| **Max Tokens** | 1000 | ~4000 characters |
| **Ratio** | 2:1 | 2 negative + 1 positive |
| **Priority** | neg1 → neg2 → pos1 | Defensive bias |

**Impact**: 0.8% of GPT-4 context (vs 25% without budget)

### Cross-Session Matching

**File**: `PostgresSessionClient.ts:662-1005`

**Negative Feedback** (`getSemanticNegativeFeedback()` at line 662, `getSemanticNegativeFeedbackViaMilvus()` at line 794):
1. Vector search in Milvus for similar questions
2. Filter by negative feedback (score = -1)
3. Global scope (all users, all projects)
4. Return up to 2 items

**Positive Feedback** (`getSemanticPositiveFeedback()`):
1. Word-based similarity matching
2. Filter by positive feedback (score = 1)
3. **Project-scoped**: Only match same project
4. Return up to 1 item

**Project Scoping Logic** (`PostgresSessionClient.ts:400-453`):
```typescript
const hasProjectOverlap =
  projectNames.length === 0 ||
  cachedProjects.length === 0 ||
  projectNames.some(p => cachedProjects.includes(p));
```

### Cache Invalidation

When negative feedback is submitted (`feedbackApi.ts:286-308`):
1. Look up session's `metadata.cache_entry_id`
2. Call `pgClient.invalidateCacheEntry()`
3. Mark cache entry as invalid in Milvus
4. Future queries skip this answer

---

## 8. Services Layer

### Summary Table

| Service | Lines | Purpose |
|---------|-------|---------|
| **VulnerabilityAnalysisService** | 2461 | Vulnerability aggregation & insights |
| **PerformanceAnalysisService** | 2567 | Datadog performance metrics |
| **FunctionalDefectsAnalysisService** | 1771 | Jira defect analysis |
| **CodeQualityAnalysisService** | 1355 | SonarQube code quality |
| **SprintDataAnalysisService** | 1284 | Sprint velocity & metrics |
| **OperationalAnalysisService** | 1512 | MTTR, MTTA, incidents |
| **TeamComparisonService** | 937 | Sprint team comparisons |
| **PerformanceComparisonService** | 777 | Cross-project performance |
| **VulnerabilityTrendAnalysisService** | 438 | Vulnerability trends |
| **RemediationProgressService** | 449 | CVE remediation tracking |
| **VulnerabilityRemediationService** | 452 | Remediation insights |
| **VulnerabilityInsightsService** | 417 | Platform-specific insights |
| **SprintDataService** | 191 | Sprint data formatting |
| **HealthMonitor** | 630 | System health monitoring |

### Service Pattern

All services follow a singleton pattern:

```typescript
// Usage
import { getVulnerabilityAnalysisService } from "../services/VulnerabilityAnalysisService";

const service = getVulnerabilityAnalysisService();
const result = await service.analyzeVulnerabilities(projectName, options);
```

### Key Services

#### VulnerabilityAnalysisService
**File**: `services/VulnerabilityAnalysisService.ts` (2461 lines)

**Methods**:
- `getVulnerabilitySummary()`: Severity breakdown
- `getPlatformOverview()`: Windows/Linux/Container stats
- `getAgingAnalysis()`: Vulnerability age buckets
- `getTrendAnalysis()`: Time-series trends

#### PerformanceAnalysisService
**File**: `services/PerformanceAnalysisService.ts` (2567 lines)

**Methods**:
- `getPerformanceMetrics()`: P95 latency, error rates
- `getPagePerformance()`: RUM page metrics
- `getServicePerformance()`: APM service metrics
- `getPerformanceTrends()`: Historical trends

#### TeamComparisonService
**File**: `services/TeamComparisonService.ts` (937 lines)

**Methods**:
- `compareTeams()`: Compare 2+ teams
- `getTopTeams()`: Rank by velocity
- `getAllTeams()`: Full team list
- `buildComparisonResult()`: Structure comparison data

---

## 9. LLM Integration

### Providers

| Provider | Models | Use Case | Config Variable |
|----------|--------|----------|-----------------|
| **Google Vertex** | `gemini-2.5-flash` (default), `gemini-2.5-pro` | Classification, Q&A | `GEMINI_API_KEY` |
| **OpenAI** | `gpt-4.1`, `gpt-4.1-mini` | Tool selection, synthesis | `OPENAI_API_KEY` |
| **AWS Bedrock** | `us.anthropic.claude-sonnet-4-20250514-v1:0` | Alternative | `AWS_ACCESS_KEY_ID` |
| **OpenAI** | `text-embedding-3-small` | 1536-dim embeddings | `OPENAI_API_KEY` |

### Model Selection

**File**: `agents/agents.ts:55-75`

```typescript
export const getModelForAgent = (modelName: SupportedModel): LanguageModel => {
  switch (modelName) {
    case "gpt-4.1":
      return openai(modelName);
    case "gpt-4.1-mini":
      return openai(modelName);
    case "gemini-2.5-pro":
      return geminiModel(modelName);
    case "gemini-2.5-flash":
      return geminiModel(modelName);
    case "claude-sonnet-4":
      return bedrock("us.anthropic.claude-sonnet-4-20250514-v1:0");
    default:
      return geminiModel("gemini-2.5-flash");
  }
};
```

### Agents

| Agent | Model | Purpose | File Line |
|-------|-------|---------|-----------|
| **AgentQnA** | Configurable (gemini-2.5-flash default) | General Q&A | `agents.ts:42-46` |
| **AgentQnAGreetings** | Configurable | Direct/greeting responses | `agents.ts:135-145` |
| **AgentNodeQuesClassifier** | Configurable | Question classification | `agents.ts:171-182` |
| **AgentQueryDecomposer** | Configurable | Query decomposition | `agents.ts:190-200` |
| **AgentTestGemini** | gemini-2.5-flash | Testing/debugging | `agents.ts:30-35` |
| **AgentTestBedrock** | claude-sonnet-4 | Testing/debugging | `agents.ts:36-40` |

### System Prompts

**File**: `workflow/prompts.ts` (5416 lines)

| Prompt | Purpose | ~Tokens |
|--------|---------|---------|
| `PROMPT_COMBINED_CLASSIFIER` | Classification (tools/direct/followup) | ~500 |
| `PROMPT_DIRECT_QNA` | Direct Q&A responses | ~800 |
| `PROMPT_INTENT_N_QUESTYPE` | Intent detection + tool selection | ~1200 |
| `PROMPT_TOOL_CALLING` | Tool parameter generation | ~600 |
| `PROMPT_FINAL_INDIVIDUAL_RESPONSE` | Response synthesis | ~1000 |
| `TABLE_FORMATTING_CONTEXTUAL` | Table row/column selection | ~800 |
| `OUTPUT_STRUCTURE_STANDARD` | Response structure | ~300 |
| `PROMPT_APP_ANALYSIS` | Application analysis | ~500 |
| `PROMPT_COMPARISON_MODE_INSTRUCTION` | Comparison queries | ~400 |
| `PROMPT_COMPARISON_SQL_AGENT` | SQL agent comparisons | ~400 |

### AI Persona

**File**: `workflow/persona.ts` (542 lines)

**Exports**:
- `PROJECT_KNOWLEDGE`: Known projects (37+)
- `SERVICE_CAPABILITIES`: Supported services (9)
- `OUT_OF_SCOPE_RESPONSE`: Polite decline for out-of-scope queries

---

## 10. Permission Gate (RBAC)

### Overview

Token-based role-based access control (RBAC) enforced across **all** API endpoints: chat, cards, insights, suggestions, and cache management. The permission gate resolves JWT groups from Okta into allowed MCP server categories, then checks each user request against those permissions before any data is returned.

**Key Files**:

| File | Lines | Purpose |
|------|-------|---------|
| `middleware/permissionGate.ts` | 549 | Core gate: `resolvePermissions()`, `checkPermission()`, Okta normalization |
| `middleware/permissionService.ts` | 145 | `ALL_MCP_SERVERS` constant, `getPermissionsForRole()`, `canAccessMcpServer()` |
| `middleware/opaAuthz.ts` | 154 | OPA middleware, re-exports `COMPARISON_TO_BASE_MCP` |
| `middleware/opaClient.ts` | 174 | OPA REST API client |
| `middleware/jwtAuth.ts` | 179 | JWT extraction & validation |

### Architecture

```
JWT Token (Okta groups) → normalizeOktaGroup() → resolvePermissions()
                                                        ↓
                                           ┌────────────┴────────────┐
                                           │ OPA enabled?            │
                                           ├─── YES → OPA authz     │
                                           ├─── NO  → DB lookup     │
                                           └─── No role → allow all │
                                                        ↓
                                              ResolvedPermissions
                                              {allowedMcpServers, resolvedRole, source, dbTools}
                                                        ↓
                                              checkPermission(permissions, metricCategory)
                                                        ↓
                                              PermissionGateResult {allowed, denialResponse}
```

### Types

```typescript
// permissionGate.ts:53-66
interface ResolvedPermissions {
  allowedMcpServers: string[];   // e.g. ["performance", "functional", "snyk"]
  resolvedRole: string;          // Normalized DB role name
  source: "opa" | "db" | "default" | "disabled";
  gateActive: boolean;
  dbTools?: string[] | null;     // C4 FIX: Raw DB tool list (avoids second DB call)
}

interface PermissionGateResult {
  allowed: boolean;
  permissions: ResolvedPermissions;
  denialResponse?: string;       // User-friendly denial message
  deniedCategory?: string;       // The MCP category that was denied
}
```

### ALL_MCP_SERVERS (9 categories)

```typescript
// permissionService.ts:18-28
export const ALL_MCP_SERVERS = [
  "sprintdata",      // Sprint & Agile Metrics
  "quality",         // Code Quality (SonarQube)
  "functional",      // Defect Tracking (Jira)
  "performance",     // Performance Monitoring (Datadog)
  "vulnerability",   // Infrastructure Vulnerabilities (Qualys/WIZ)
  "snyk",            // Security Scanning (Snyk)
  "operational",     // Operations (ServiceNow, Statuspage, Site24x7, Opsgenie)
  "infrastructure",  // Infrastructure Services
  "security",        // Security (alias/additional)
];
```

### Okta Group Normalization

`normalizeOktaGroup()` converts Okta SSO group names to database role names. The function uses a priority-ordered matching strategy:

| Priority | Pattern | Example Input | Output |
|----------|---------|---------------|--------|
| 1 | Direct match | `"admin"` | `"admin"` |
| 2 | `idp_` prefix with `admin` | `"idp_super_admin"` | `"admin"` |
| 3 | `annotetpulse` keyword + role | `"SSO_AnnotetPulse_CSecAdmin"` | `"security"` |
| 4 | Generic `security`/`csec` | `"SSO_SecurityViewer"` | `"security"` |
| 5 | Generic `functional`/`defect` | `"SSO_FunctionalTeam"` | `"functional"` |
| 6 | Generic `performance` | `"SSO_PerformanceLead"` | `"performance"` |
| 7 | Generic `operational`/`operations` | `"Ops_Team_Lead"` | `"operational"` |
| 8 | Generic `quality`/`sonar` | `"CodeQualityReviewer"` | `"quality"` |
| 9 | Generic `vulnerability`/`qualys`/`wiz` | `"VulnScanner"` | `"vulnerability"` |
| 10 | Generic `infrastructure`/`infra` | `"InfraTeam"` | `"infrastructure"` |
| 11 | Generic `sprint`/`agile` | `"AgileCoach"` | `"sprintdata"` |
| 12 | Generic `admin`/`super` (catch-all) | `"SuperUser"` | `"admin"` |
| 13 | No match | `"UnknownGroup"` | Raw value (logged as warning) |

**BUG-13 FIX**: Security/functional keywords are checked **before** the admin catch-all, preventing `"SSO_SecurityAdmin"` from matching `"admin"` instead of `"security"`.

### Resolution Flow (`resolvePermissions()`)

```typescript
// permissionGate.ts:221-363
async function resolvePermissions(
  jwtGroups: string[] | undefined,
  jwtEmail: string | undefined,
  bodyRole: string | undefined
): Promise<ResolvedPermissions>
```

**Resolution order**:

| Step | Condition | Action | Source |
|------|-----------|--------|--------|
| 1 | Gate disabled (`PERMISSION_GATE_ENABLED=false`) | Allow all, zero overhead | `"disabled"` |
| 2 | OPA enabled + groups exist | OPA authorization call | `"opa"` |
| 3 | OPA disabled + groups exist | Normalize first matching group → DB lookup | `"db"` |
| 4 | No groups, bodyRole exists | Normalize bodyRole → DB lookup | `"db"` |
| 5 | No groups + no bodyRole | Allow all (backward compat) | `"default"` |

**Fail-closed behavior**:
- OPA error → deny (empty `allowedMcpServers`)
- DB error → deny all (empty `allowedMcpServers`, logged)
- DB returns `null` for unknown role → deny

**H4 FIX**: Iterates all JWT groups (not just first) and uses the first that normalizes to a known role.

**C4 FIX**: `dbTools` field on `ResolvedPermissions` caches the raw DB tool list, avoiding a second `getAllowedToolsList()` call in downstream code.

### DB Tool → MCP Category Mapping

```typescript
// permissionGate.ts:87-111
const DB_TOOL_TO_MCP: Record<string, string> = {
  jira: "functional",        snyk: "snyk",
  sonar: "quality",          sonarqube: "quality",
  datadog: "performance",    qualys: "vulnerability",
  wiz: "vulnerability",      servicenow: "operational",
  statuspage: "operational", site24x7: "operational",
  opsgenie: "operational",   sprint: "sprintdata",
  security: "snyk",          // BUG-9 FIX: pre-classifier returns "security"
  // Pass-through for values already in MCP format
  functional: "functional",  performance: "performance",
  quality: "quality",        operational: "operational",
  vulnerability: "vulnerability", infrastructure: "infrastructure",
  sprintdata: "sprintdata",
};
```

### Comparison Category Resolution

Comparison queries (e.g., `"teamcomparison"`) are mapped back to base MCP servers for permission checks:

```typescript
// permissionGate.ts:29-39
const COMPARISON_TO_BASE_MCP: Record<string, string> = {
  teamcomparison: "sprintdata",
  performancecomparison: "performance",
  qualitycomparison: "quality",
  functionalcomparison: "functional",
  securitycomparison: "snyk",
  vulnerabilitycomparison: "vulnerability",
  operationalcomparison: "operational",
  infrastructurecomparison: "infrastructure",
};
```

### Permission Check (`checkPermission()`)

```typescript
// permissionGate.ts:373-405
function checkPermission(
  permissions: ResolvedPermissions,
  metricCategory: string | null
): PermissionGateResult
```

| Condition | Result |
|-----------|--------|
| Gate not active | Always allowed |
| `metricCategory` is `null` | Allowed (unknown intent, downstream constrains) |
| Category in `allowedMcpServers` | Allowed |
| Category NOT in list | Denied with user-friendly message |

### Denial Response Format

```markdown
I'm sorry, but your current role does not have access to **Performance Monitoring (Datadog)** data.

You have access to the following services:
- Defect Tracking (Jira)
- Security Scanning (Snyk)

Please contact your administrator if you need access to additional services.
```

### API Integration Points

| Endpoint | Gate Location | Denial Behavior | Fix |
|----------|--------------|-----------------|-----|
| `POST /v1/chat` | `agentsApi.ts:542-574` | HTTP 403 JSON | C2 FIX (was 200) |
| `POST /v1/chat/stream` | `agentsApi.ts` (NDJSON path) | NDJSON error event | |
| `POST /v2/chat/stream` | `v2Api.ts` | SSE `error` event via `writeError()` | C3 FIX (was `writeAnswer()`) |
| `POST /v1/cards/get_all_metrics` | `cardsApi.ts` (query + direct) | HTTP 403 JSON | BUG-15 audit logging |
| `POST /v1/insights` | `cardsApi.ts` | HTTP 403 JSON | |
| `POST /cache/invalidate` | `cardsApi.ts` | HTTP 403 (admin-only) | |
| `GET /cache/status` | `cardsApi.ts` | HTTP 403 (admin-only) | |
| `GET /v1/suggestions` | `suggestionsApi.ts` | Filtered questions | Permission-filtered |

**Suggestions API**: Instead of denying, filters suggested questions to only include categories the user can access. Uses `mapMcpServersToQuestionCategories()` to map MCP servers to question template categories.

### Filtered Greeting & Capability Responses

When the user sends a greeting or asks "what can you do?", the response is filtered to show only services they can access:

```typescript
// permissionGate.ts:457-493
getFilteredGreetingResponse(input, allowedMcpServers): string
// Shows bullets for only permitted services

// permissionGate.ts:510-548
getFilteredCapabilityResponse(input, allowedMcpServers): string | null
// Shows capability table filtered by role
```

### Environment Variables

| Variable | Default | Purpose |
|----------|---------|---------|
| `PERMISSION_GATE_ENABLED` | `true` | Master gate toggle. Set `false` to disable (escape hatch) |
| `OPA_ENABLED` | `false` | Enable OPA policy engine for authorization |
| `OPA_URL` | - | OPA server URL (required if OPA_ENABLED=true) |
| `JWT_ENABLED` | - | Enable JWT token extraction from Authorization header |

---

## 11. Historical Context Injection

### Overview

The **CardContextClient** enables follow-up questions on previously generated cards by storing card data in session metadata and injecting it into the LLM workflow. When a user views a card (e.g., performance metrics for CMDM) and then asks a follow-up question in chat, the system retrieves the card data and provides it as context to the LLM.

**Key Files**:

| File | Lines | Purpose |
|------|-------|---------|
| `databases/CardContextClient.ts` | 709 | Singleton DB client: save, retrieve, format card context |
| `types/cardContext.ts` | 256 | Types, Zod schemas, constants (`MAX_CARDS_FOR_FOLLOWUP=2`) |

### Architecture

```
Card Generation (/v1/cards/get_all_metrics)
  ↓
saveCardContext(conversationId, email, cardContext)  ← Fire-and-forget
  ↓
Stored in: annotetreporting.user_sessions.metadata.cards[]
  ↓
Follow-up Chat (/v1/chat or /v2/chat/stream, mode="card")
  ↓
getAllCardsInSession(conversationId, email, maxCards=2)
  ↓
formatAsDataframe(card) → inject into LLM prompt
```

### CardContext Interface

```typescript
// types/cardContext.ts:82-117
interface CardContext {
  cardId: string;              // UUID
  cardType: CardType;          // 'performance' | 'functional' | 'quality' | ...
  projectName: string;         // e.g., "cmdm"
  timePeriod: number | string; // e.g., 30 or "NA"
  generatedAt: string;         // ISO timestamp
  rawData: CardRawData;        // dataframe, chartData, tableData, metrics
  toolsUsed: string[];         // MCP tools used to generate
  toolResults?: ToolResult[];  // Optional (may be truncated for size)
  uiCard: CardUIHints;         // UI rendering hints
  lastAccessedAt?: string;     // Access tracking
  accessCount?: number;        // Follow-up usage count
  sizeBytes?: number;          // Cached size for eviction
}
```

**Supported Card Types**: `performance`, `functional`, `quality`, `operational`, `sprintdata`, `vulnerability`, `application_info`, `all`, `dashboard`

### Storage Model

Card context is stored in the `metadata` JSONB field of `annotetreporting.user_sessions`:

```json
{
  "tools": [...],
  "cards": [
    {
      "cardId": "uuid-1",
      "cardType": "performance",
      "projectName": "cmdm",
      "timePeriod": 30,
      "generatedAt": "2026-03-09T12:00:00Z",
      "rawData": {
        "dataframe": [{"service": "cmdm-api", "p95_ms": 1250, "error_rate": 0.01}],
        "metrics": {"avg_latency_ms": 805}
      },
      "toolsUsed": ["datadog_query_datadog_natural_language"],
      "uiCard": {"title": "Performance", "contentType": "chart"}
    }
  ]
}
```

### Constants & Limits

| Constant | Value | Purpose |
|----------|-------|---------|
| `MAX_CARD_SIZE_BYTES` | 100KB | Max size per card (truncation kicks in above) |
| `MAX_DATAFRAME_ROWS` | 500 | Max rows stored in dataframe |
| `MAX_CARDS_PER_SESSION` | 10 | Max cards stored per session |
| `MAX_CARDS_FOR_FOLLOWUP` | 2 | Max cards injected into follow-up prompts |
| `MAX_CHAT_HISTORY_TURNS` | 4 | Max conversation turns fetched (decoupled from cards) |
| `MAX_PROMPT_SIZE_CHARS` | 50,000 | Max prompt size limit |
| `TRANSACTION_TIMEOUT_MS` | 30,000 | Transaction timeout for save operations |

### Singleton Pattern

Two separate singletons exist (each manages its own DB pool):

| Singleton | File | Pool |
|-----------|------|------|
| `getCardContextClient()` | `databases/CardContextClient.ts:703-709` | PostgresBaseClient pool (annotetreporting) |
| Local `getCardContextClient()` | `api/cardsApi.ts:282-287` | Separate instance (same pool config) |

Both use the PostgresBaseClient pool reuse pattern — pool is created once on first query and reused for all subsequent calls.

### Save Flow (`saveCardContext`)

```typescript
// CardContextClient.ts:143-221
async saveCardContext(
  conversationId: string,
  userEmail: string,
  cardContext: CardContext
): Promise<void>
```

1. **Input validation**: Zod schema + regex format checks (injection prevention)
2. **Retry wrapper**: Max 3 attempts with exponential backoff (100ms, 200ms, 400ms)
3. **Transaction timeout**: 30s via `Promise.race()`
4. **Inside transaction** (`BEGIN` → `FOR UPDATE` lock → `INSERT/UPDATE` → `COMMIT`):
   - Query existing session by `conversation_id` (not `session_id`)
   - If no session exists → CREATE new session with 24h TTL
   - If session exists → Append card to `metadata.cards[]`
   - Size enforcement: Loop removes oldest cards if metadata exceeds limit
   - Single-card truncation: Reduces dataframe to 10 rows, removes chart/table data
5. **Transient error retry**: Connection failures, deadlocks, serialization failures

**Conversation Threading Migration (2026-01-12)**: Changed from `session_id` to `conversation_id` as the primary key for card context lookup. This ensures cards are grouped by conversation thread regardless of email differences.

### Retrieve Flow (`getAllCardsInSession`)

```typescript
// CardContextClient.ts:525-605
async getAllCardsInSession(
  conversationId: string,
  userEmail: string,
  maxCards: number = 2  // MAX_CARDS_FOR_FOLLOWUP
): Promise<CardContext[]>
```

1. Query `user_sessions` by `conversation_id` (not email), `ORDER BY created_at DESC LIMIT 2`
2. Validate each row's metadata with `SessionMetadataSchema.safeParse()`
3. Aggregate cards from all rows, deduplicate by `cardId` using `Map` (O(n))
4. Return most recent cards first

### Dataframe Formatting (`formatAsDataframe`)

Converts card data to a tabular format for LLM consumption:

```typescript
// CardContextClient.ts:616-694
formatAsDataframe(cardContext: CardContext): Dataframe
```

**Priority order**: `rawData.dataframe` → `rawData.chartData.data` → `rawData.tableData.rows` → `rawData.metrics` (key-value) → empty

**Output**:
```typescript
interface Dataframe {
  data: any[];        // Row objects
  columns: string[];  // Column names
  metadata: {
    projectName: string;
    timePeriod: number;
    cardType: CardType;
    rowCount?: number;
    truncated?: boolean;
  };
}
```

### Workflow Integration

When `mode="card"` in a chat request:
1. `getAllCardsInSession()` retrieves up to 2 recent cards
2. Each card is formatted via `formatAsDataframe()`
3. The formatted data is injected into the LLM system prompt as historical context
4. The LLM can reference this data when answering follow-up questions

---

## 12. Structured Answer Parsing

### Overview

The **Structured Answer Parser** converts LLM-generated markdown responses (following the 3-section `OUTPUT_STRUCTURE_STANDARD` format) into a typed JSON object. This JSON is emitted as an SSE `structured_answer` event in `/v2/chat/stream` only — NDJSON (`/v1/chat/stream`) does not receive this event.

**Key Files**:

| File | Lines | Purpose |
|------|-------|---------|
| `utils/structuredAnswerParser.ts` | 867 | Pure parser: `parseStructuredAnswer()`, `isStructuredAnswerCompatible()` |
| `workflow/prompts.ts` | 5416 | `OUTPUT_STRUCTURE_STANDARD` template, per-domain sample responses |
| `api/agentsApi.ts` | 119-126 | `StreamingAdapter.writeStructuredAnswer()` (SSE only) |
| `api/v2Api.ts` | 945-946, 1248-1249 | Parse + emit structured_answer for cache hits and workflow results |

### LLM Output Format (`OUTPUT_STRUCTURE_STANDARD`)

The LLM is instructed to produce responses in exactly 3 sections:

```markdown
### 📋 Executive Summary
{Project} is **{🔴 Red|🟡 Yellow|🟢 Green}** — [2-3 sentences with specific numbers]
> 💡 **Quick Insight**: [10-15 word actionable recommendation]

---

### 📊 {Domain} Breakdown
**Status Assessment:**
- **{Metric} breakdown**: Metric1: X, Metric2: Y | **Total**: N
- **Status assessment**: {🔴|🟡|🟢} STATUS - metric: current vs threshold: target
- **Trend**: {↑ Worsening|→ Stable|↓ Improving} X% since timeframe
- **Top concern**: [description]

| Column1 | Column2 | ... |
|---------|---------|-----|
| data    | data    | ... |

---

### 🎯 Key Findings & Recommended Actions
#### 1. 🚨 CRITICAL · TIER 1 — Finding Title
**Affects**: Project · Additional detail
Description text...
**Key Metrics**: metric1, metric2
**Targets**:
**[HIGH IMPACT]** Recommendation text
> **Scenario**: Title | Timeline
> **Metrics**: Label: Value · Label: Value
> **Current**: Key: Value · Key: Value
> **Projected**: Key: Value · Key: Value
> **Investment**: Label: Value · Label: Value
> **Improvements**: Label: Value · Label: Value
> **Business Impact**: ROI: X · Savings: Y · Benefit: Z
```

### Per-Domain Sample Responses

| Constant | Domain | Lines |
|----------|--------|-------|
| `SAMPLE_RESPONSE_PERFORMANCE` | Datadog APM/RUM | `prompts.ts:793-` |
| `SAMPLE_RESPONSE_CODE_QUALITY` | SonarQube | `prompts.ts:956-` |
| `SAMPLE_RESPONSE_DEFECTS` | Jira bugs | `prompts.ts:1129-` |
| `SAMPLE_RESPONSE_VULNERABILITY` | Snyk CVEs | `prompts.ts:1307-` |
| `SAMPLE_RESPONSE_INFRASTRUCTURE` | Qualys/WIZ | `prompts.ts` |

These are injected token-efficiently via `TOOL_SAMPLE_RESPONSE` mapping (only the relevant domain's sample is included in the prompt).

### Compatibility Check (`isStructuredAnswerCompatible`)

```typescript
// structuredAnswerParser.ts:98-120
function isStructuredAnswerCompatible(text: string): boolean
```

All 5 conditions must be true:

| Check | Regex | Purpose |
|-------|-------|---------|
| Has Executive Summary | `/^### 📋/m` | Section 1 present |
| Exactly ONE Breakdown | `/^### 📊/gm` (count === 1) | Blocks comparison answers (multi-📊) |
| Has Status Assessment | `/\*\*Status Assessment:\*\*/m` | Breakdown has required subsection |
| Has Key Findings | `/^### 🎯/m` | Section 3 present |
| Has at least one Finding | `/^#### \d+\./m` | Findings section has content |

### Parse Flow (`parseStructuredAnswer`)

```typescript
// structuredAnswerParser.ts:128-190
function parseStructuredAnswer(text: string): StructuredAnswer | null
```

1. **Compatibility check** → return `null` if fails
2. **Split** into H3 blocks by `\n(?=### )`
3. **Route** blocks by emoji prefix: `📋` → exec, `📊` → breakdown, `🎯` → findings
4. **Parse each section** independently (pure functions, never throw)
5. **Word coverage gate**: Compute overlap between original markdown tokens and JSON tokens. If <90%, return `null` (too much content lost in parsing)
6. **Return** `StructuredAnswer` with `meta.source = "PARSED_STRUCTURED"`

### Output Types

```typescript
interface StructuredAnswer {
  sections: [ExecutiveSummarySection, BreakdownSection, KeyFindingsSection];
  meta: { source: "PARSED_STRUCTURED" };
}

interface ExecutiveSummarySection {
  id: "executive-summary";
  title: string;
  summary: string;
  quickInsight: string | null;
}

interface BreakdownSection {
  id: string;                    // Slugified title
  title: string;
  filters: string | null;
  statusAssessment: {
    status: string;
    statusColor: "red" | "green" | "yellow" | null;
    trend: string;
    trendDirection: "improving" | "worsening" | "stable" | null;
    topConcern: string;
    [key: string]: string | null; // Additional domain-specific fields
  };
  dataTable: {
    headers: string[];
    rows: Record<string, string | number | boolean>[];
    footnote: string | null;
  };
}

interface KeyFindingsSection {
  id: "key-findings";
  title: string;
  findings: Finding[];
}

interface Finding {
  number: number;
  severityIcon: string;        // e.g., "🚨"
  severity: string;            // e.g., "CRITICAL"
  tier: string | null;         // e.g., "TIER 1"
  title: string;
  affects: string;
  affectsDetail: string | null;
  description: string;
  keyMetrics: string[];
  recommendations: Recommendation[];
  footnote: string | null;
}
```

### Explore Scenario Blocks

Each recommendation can optionally contain an **Explore Scenario** block (parsed from blockquote `>` lines):

```typescript
interface Recommendation {
  keyMetric: string | null;
  target: { impact: string; header: string | null; description: string };
  // Explore Scenario fields (null when absent)
  metrics: Array<{ label: string; value: string }> | null;
  scenario: {
    title: string;
    timeline: string;
    current: Record<string, string>;
    projected: Record<string, string>;
  } | null;
  investment: Array<{ label: string; value: string }> | null;
  improvements: Array<{ label: string; value: string }> | null;
  businessImpact: {
    roi: string;
    savings: string;
    benefit: string;
    metric: string;
    metricValue: string;
  } | null;
}
```

### Data Table Parsing

- Headers extracted from first `|`-delimited row
- Header names converted to camelCase keys via `headerToCamelKey()` (e.g., `"Avg Load (ms)"` → `"avgLoadMs"`)
- Cell values coerced: pure numbers → `number`, `"true"`/`"false"` → `boolean`, rest → `string`
- Aggregate rows (cells wrapped in `**bold**`) get `isAggregate: true` flag
- Separator rows (`|---|---|`) are skipped

### Status Color & Trend Extraction

**Status Color** (from status assessment text):
- `🔴` or contains `" red"` → `"red"`
- `🟢` or contains `" green"` → `"green"`
- `🟡`/`🟠` or contains `" yellow"`/`" amber"` → `"yellow"`

**Trend Direction** (from trend text):
- `↓` or `/improv/i` → `"improving"`
- `↑` or `/worsen/i` → `"worsening"`
- `→` or `/stable/i` → `"stable"`
- Numeric: `-X%` → `"improving"`, `+X%` → `"worsening"`

### Word Coverage Gate

The parser computes token-level overlap between the original markdown and the JSON output:

1. **Normalize**: Split camelCase, strip markdown/JSON syntax, lowercase
2. **Tokenize**: Split on whitespace, keep words ≥3 characters
3. **Coverage**: `matched_tokens / original_tokens`
4. **Threshold**: <90% → return `null` (fallback to raw markdown)

This prevents silently dropping significant content during parsing.

### SSE Integration

The `structured_answer` event is SSE-only (`/v2/chat/stream`):

```typescript
// agentsApi.ts:119-126 (StreamingAdapter)
async writeStructuredAnswer(stream, structuredData) {
  // SSE-only feature — NDJSON format does not get structured_answer events
  if (this.format === "sse") {
    await stream.write(formatSSE("message", { type: "structured_answer", data: structuredData }));
  }
}
```

**Emission points** in `v2Api.ts`:
1. **Cache hit path** (line 945-946): Parse cached answer → emit if parseable
2. **Workflow result path** (line 1248-1249): Parse final workflow response → emit if parseable

**SSE Event**:
```
event: message
data: {"type":"structured_answer","data":{"sections":[...],"meta":{"source":"PARSED_STRUCTURED"}}}
```

### Design Properties

- **Pure TypeScript**: No imports, no dependencies, no async
- **Never throws**: All parse functions return `null` on failure
- **Deterministic**: Same input always produces same output
- **Single-📊 gate**: Rejects comparison answers (multiple breakdown sections) to ensure clean parsing
- **Backward compatible**: Returns `null` for non-conforming LLM output → frontend falls back to raw markdown

---

## 13. Configuration

### Environment Variables

| Variable | Required | Default | Purpose |
|----------|----------|---------|---------|
| **LLM Providers** | | | |
| `OPENAI_API_KEY` | Yes | - | OpenAI API access |
| `GEMINI_API_KEY` | Yes | - | Google Vertex credentials (private key) |
| `GEMINI_PROJECT_ID` | Yes | - | Google Cloud project ID |
| `GEMINI_CLIENT_EMAIL` | Yes | - | Service account email |
| `AWS_ACCESS_KEY_ID` | No | - | AWS Bedrock access |
| `AWS_SECRET_ACCESS_KEY` | No | - | AWS Bedrock secret |
| `AWS_REGION` | No | - | AWS region |
| **Databases** | | | |
| `DB_HOST` | Yes | - | PostgreSQL host |
| `DB_USER` | Yes | - | Cache tables user |
| `DB_PASSWORD` | Yes | - | Cache tables password |
| `DATA_DB_USER` | Yes | - | Data tables user |
| `DATA_DB_PASSWORD` | Yes | - | Data tables password |
| `MILVUS_HOST` | Yes | - | Milvus host |
| `MILVUS_PORT` | No | 19530 | Milvus port |
| `MILVUS_COLLECTION_NAME` | No | `agent_cache_qna_index` | Collection name |
| **MCP Server** | | | |
| `MCP_SERVER_URL` | Yes | - | MCP Server endpoint |
| **Features** | | | |
| `CACHE_ENABLED` | No | `true` | Enable/disable caching |
| `JWT_ENABLED` | No | `false` | Enable JWT auth |
| `USE_LLM_FOR_CACHING` | No | `false` | LLM verification for 0.70-0.79 |
| `FEEDBACK_CACHE_INVALIDATION_ENABLED` | No | `true` | Auto-invalidate on negative |
| `APP_ENVIRONMENT` | No | `PROD` | `DEV` enables latency logging |
| **Permission Gate** | | | |
| `PERMISSION_GATE_ENABLED` | No | `true` | Master RBAC gate toggle (set `false` to disable) |
| `OPA_ENABLED` | No | `false` | Enable OPA policy engine for authorization |
| `OPA_URL` | No | - | OPA server URL (required if OPA_ENABLED=true) |
| `CACHE_MIN_THRESHOLD` | No | `0.70` | LLM verification tier threshold |
| `DISABLE_RATE_LIMIT` | No | `false` | Disable rate limiting (testing) |
| `CIRCUIT_BREAKER_HALF_OPEN_TIMEOUT` | No | `5000` | Half-open state timeout (ms) |
| `EMAIL_HOST` | No | - | SMTP host for report delivery |
| `EMAIL_PORT` | No | `587` | SMTP port |
| `EMAIL_USER` | No | - | SMTP username |
| `AUTO_REPAIR_ENABLED` | No | `false` | Enable health auto-repair |
| `ENABLE_TRUE_STREAMING` | No | `true` | Mastra streaming workaround |

### Sample .env

```bash
# LLM Providers
OPENAI_API_KEY=sk-proj-...
GEMINI_API_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n"
GEMINI_PROJECT_ID=your-project-id
GEMINI_CLIENT_EMAIL=your-service-account@project.iam.gserviceaccount.com

# PostgreSQL
DB_HOST=10.153.12.237
DB_USER=annotetrepuser
DB_PASSWORD=your-cache-password
DATA_DB_USER=svc_annot_dev
DATA_DB_PASSWORD=your-data-password

# Milvus
MILVUS_HOST=10.153.12.90
MILVUS_PORT=19530
MILVUS_COLLECTION_NAME=agent_cache_qna_index

# MCP Server
MCP_SERVER_URL=http://localhost:8000/server/mcp

# Features
CACHE_ENABLED=true
JWT_ENABLED=false
APP_ENVIRONMENT=DEV

# Permission Gate (RBAC)
PERMISSION_GATE_ENABLED=true
OPA_ENABLED=false
# OPA_URL=http://localhost:8181/v1/data/authz
```

---

## 14. Performance Metrics

### Response Time Summary

| Operation | Latency | vs Baseline |
|-----------|---------|-------------|
| Cache hit (≥0.90 direct) | <100ms | **40-160x faster** |
| Cache hit (0.80-0.89 smart) | 2-4s | **1-2x faster** |
| Full workflow (cache miss) | 4-8s | Baseline |
| Card data (cache hit) | 50-200ms | **10-40x faster** |
| Card data (cache miss) | 1-2s | - |
| Insights generation | 3-5s | Parallel (non-blocking) |

### Cache Performance

| Metric | Value |
|--------|-------|
| Overall Hit Rate | ~25.6% |
| Cache Hit Accuracy | 99.2% (with metadata) |
| Direct Match (<100ms) | ~15% of queries |
| Smart Match (2-4s) | ~10% of queries |

### Database Query Performance

| Operation | API Call | PostgreSQL | Speedup |
|-----------|----------|------------|---------|
| Datadog metrics | 2-5s | 100-300ms | **10-25x** |
| Snyk vulnerabilities | 500ms-3s | 50-200ms | **10-30x** |
| SonarQube quality | 300ms-1s | 50-200ms | **10-30x** |
| Qualys scans | 1-12s | 50-200ms | **20-60x** |

### Streaming Performance

| Metric | NDJSON (v1) | SSE (v2) |
|--------|-------------|----------|
| Overhead per message | ~1 byte | ~25 bytes |
| Parse time (1000 msgs) | ~12ms | ~15ms |
| Browser support | Manual | Native EventSource |
| TTFB | <1s | <1s |

---

## 15. Error Handling

### Circuit Breaker Pattern

**File**: `healthApi.ts:44-47`, `metricsApi.ts`

**Milvus Circuit Breaker**:
- Opens after 5 consecutive failures
- Stays open for 60 seconds
- Half-open test after timeout
- Auto-recovery on success

**States**:
- `CLOSED`: Normal operation
- `OPEN`: Rejecting requests (degraded mode)
- `HALF_OPEN`: Testing recovery

### Timeout Configuration

**Cache Operations** (`MilvusClient.ts:87-94`):
```typescript
searchTimeout: 3000ms (min 2000ms)
insertTimeout: 3000ms (min 2000ms)
embeddingTimeout: 3000ms (min 2000ms)
```

**Health Check** (`healthApi.ts:267`):
```typescript
HEALTH_CHECK_TIMEOUT = 10000ms (10 seconds)
```

### Error Response Formats

**JSON Endpoints**:
```json
{
  "success": false,
  "message": "Error description",
  "data": null
}
```

**Streaming Endpoints (NDJSON)**:
```
{"type":"error","data":"An error occurred during streaming.","chat_id":"uuid"}
```

**Streaming Endpoints (SSE)**:
```
event: error
data: {"type":"error","data":"An error occurred during streaming.","chat_id":"uuid"}
```

### Rate Limiting

**Feedback API** (`feedbackApi.ts:33-65`):
- 10 requests per minute per IP
- Returns 429 when exceeded
- Disabled in test environment (`NODE_ENV=test`)

---

## 16. Data Import Scheduler

### Overview

The Data Import Scheduler is a **standalone Python microservice** ("AnnoPulse Import Scheduler") that runs alongside the MCP Client. It periodically fetches data from external APIs (Snyk, SonarQube, Umbrella) and writes to PostgreSQL, replacing slow real-time API calls with fast DB queries (10-60x speedup).

| Component | Technology | Details |
|-----------|------------|---------|
| **Runtime** | Python 3.11+ | Separate process from Bun client |
| **Framework** | FastAPI + Uvicorn | Port 8080 |
| **Job Scheduler** | APScheduler 3.x | Cron + interval triggers |
| **Database** | asyncpg (framework) + psycopg2 (handlers) | AWS RDS PostgreSQL |
| **Transport** | HTTP proxy | Hono (4000) → FastAPI (8080) |

### Architecture

```
Frontend → Hono.js (port 4000) → schedulerApi.ts (TypeScript proxy)
                                       ↓
                              CRUD: direct DB     Execution: fetch() to daemon
                                       ↓                    ↓
                                  PostgreSQL         FastAPI (port 8080)
                                                          ↓
                                                   APScheduler daemon
                                                          ↓
                                              Handlers (thread pool executor)
                                              ├── SnykHandler → snyk_sync.py
                                              ├── SonarQubeHandler → sonarqube_sync.py
                                              ├── SonarQubeQualityHandler → sonarqube_quality_sync.py
                                              └── UmbrellaHandler → umbrella_sync.py
                                                          ↓
                                                   PostgreSQL (AWS RDS)
```

**Dual-layer API**: TypeScript Hono handles all CRUD (tools, configs, runs, snapshots) with direct DB access. Python FastAPI handles job execution and alerts. Hono proxies execution requests to the daemon.

### File Structure

| File | Lines | Purpose |
|------|-------|---------|
| **Core Framework** | | |
| `scheduler/config.py` | 62 | `Settings` Pydantic class, env vars, computed `database_url` |
| `scheduler/models.py` | 134 | Enums (`RunStatus`, `TriggerType`, `Frequency`) + Pydantic models (`ImportTool`, `JobConfig`, `ExecutionResult`, `JobRun`) |
| `scheduler/db.py` | 159 | Async SQLAlchemy engine (asyncpg), session factory, auto-migration runner |
| `scheduler/repository.py` | 253 | `ConfigRepository` + `RunRepository` (raw SQL via `text()`) |
| `scheduler/executor.py` | 193 | `BaseToolHandler` ABC, `JobExecutor`, handler registry |
| `scheduler/daemon.py` | 634 | `SchedulerDaemon` — APScheduler lifecycle, config sync, job execution |
| `scheduler/main.py` | 111 | FastAPI app, lifespan, health/status/manual-trigger endpoints |
| `scheduler/vault.py` | 55 | Secret resolution stub (env var fallback, `vault://` path support) |
| **Import Handlers** | | |
| `scheduler/handlers/umbrella.py` | 123 | `UmbrellaHandler` wrapper — global save/restore in `finally` |
| `scheduler/handlers/umbrella_sync.py` | 1359 | Cisco Umbrella full sync (OAuth2, advisory lock, batch upserts, state machine) |
| `scheduler/handlers/snyk.py` | 107 | `SnykHandler` wrapper |
| `scheduler/handlers/snyk_sync.py` | 1214 | Snyk vulnerability sync (10 parallel workers, daily/backfill) |
| `scheduler/handlers/sonarqube.py` | 117 | `SonarQubeHandler` wrapper |
| `scheduler/handlers/sonarqube_sync.py` | 1186 | SonarQube vulnerability sync (dual instances STS+SFCC) |
| `scheduler/handlers/sonarqube_quality.py` | 105 | `SonarQubeQualityHandler` wrapper |
| `scheduler/handlers/sonarqube_quality_sync.py` | 538 | SonarQube 14-metric quality sync |
| **TypeScript Proxy** | | |
| `src/mastra/api/schedulerApi.ts` | 1515 | 16 scheduler + 13 alert proxy endpoints |

### Database Tables

| Table | Purpose | Used By |
|-------|---------|---------|
| `import_tools` | Tool registry (tool_key, label, category, color_hex, is_custom) | `schedulerApi.ts` |
| `import_job_configs` | Per-tool config (endpoint, auth vault refs, frequency, projects, version) | `schedulerApi.ts`, daemon |
| `import_job_runs` | Execution history (status, trigger_type, record counts, duration, error) | daemon, `schedulerApi.ts` |
| `import_config_snapshots` | Versioned JSONB config snapshots for rollback | `schedulerApi.ts` |
| `import_config_audit_log` | Audit trail of config changes (action, user, before/after) | `schedulerApi.ts` |

### Configuration

| Setting | Env Var | Default | Purpose |
|---------|---------|---------|---------|
| `db_host` | `DB_HOST` | required | PostgreSQL host |
| `db_port` | `DB_PORT` | required | PostgreSQL port |
| `db_name` | `DB_NAME` | required | Database name |
| `data_db_user` | `DATA_DB_USER` | required | DB username |
| `data_db_password` | `DATA_DB_PASSWORD` | required | DB password |
| `db_ssl` | `DB_SSL` | `True` | Require SSL (for RDS) |
| `config_sync_interval_sec` | `CONFIG_SYNC_INTERVAL_SEC` | `60` | Config re-read interval |
| `job_timeout_sec` | `JOB_TIMEOUT_SEC` | `600` | Max execution time per job |
| `daily_run_hour` | `DAILY_RUN_HOUR` | `2` | UTC hour for daily cron trigger |
| `daily_run_minute` | `DAILY_RUN_MINUTE` | `0` | UTC minute for daily cron |
| `misfire_grace_sec` | `MISFIRE_GRACE_SEC` | `900` | APScheduler misfire grace period |
| `log_level` | `LOG_LEVEL` | `"INFO"` | Logging level |

Handler-specific env vars: `SNYK_TOKEN`, `SONARQUBE_TOKEN`, `SONARQUBE_TOKEN_SFCC`, `SONARQUBE_URL`, `SONARQUBE_URL_SFCC`, `UMBRELLA_API_KEY`, `UMBRELLA_KEY_SECRET`, `UMBRELLA_ORG_ID`, `SCHEDULER_DAEMON_URL` (TypeScript, default `http://scheduler:8080`).

### Daemon Lifecycle

**Startup** (`daemon.py:start()`):
1. Register APScheduler error/miss listeners
2. `_sync_configs()` — load enabled configs from `import_job_configs JOIN import_tools`
3. `_sync_alert_configs()` — load active alert configs
4. Add periodic `__config_sync__` job (every 60s)
5. Start APScheduler

**Config Sync** (every 60s):
1. Fetch `get_enabled_configs()` from DB
2. Diff against in-memory `_active_configs` dict
3. Remove jobs for disabled/deleted tools
4. Add jobs for new configs
5. Reschedule if version/frequency/interval changed

**Trigger Mapping** (`_build_trigger()`):
- `daily` → `CronTrigger(hour=2, minute=0, timezone=UTC)`
- `interval` → `IntervalTrigger(days=interval_days)`
- `one_time` → `DateTrigger(run_date=now+10s)`

**Shutdown** (`daemon.py:stop()`):
- `scheduler.shutdown(wait=True)` — drain in-flight jobs
- `cancel_orphan_runs()` — mark pending/running runs as cancelled

APScheduler defaults: `coalesce=True`, `max_instances=1`, `misfire_grace_time=900`.

### Job Execution Pipeline

**Scheduled Run** (`daemon.py:_execute_run()`):
1. Read config from `_active_configs` memory cache
2. `RunRepository.create_run()` — INSERT into `import_job_runs` (status=pending)
3. `RunRepository.update_status()` — SET status=running, started_at=now()
4. `asyncio.wait_for(executor.execute(config), timeout=600)` — bounded execution
5. On success: `complete_run()` with record counts from `ExecutionResult`
6. On timeout: `fail_run(TIMEOUT)` after 600s
7. On exception: `fail_run(FAILED, error_message, error_details)`

**Manual Run** (`daemon.py:trigger_manual_run()`):
- Accepts `tool_key` + `triggered_by`
- Reads config from memory OR falls back to DB (even disabled jobs can be triggered manually)
- Creates run with `trigger_type=MANUAL`
- Uses `asyncio.create_task()` for fire-and-forget background execution
- Returns `run_id` immediately

**Run All** (`daemon.py:trigger_run_all()`):
- Iterates all `_active_configs` keys, calls `trigger_manual_run()` for each
- Returns list of `run_id`s

### Handler Pattern

All handlers extend `BaseToolHandler` ABC and implement `fetch_data(ctx: ResolvedJobContext) -> ExecutionResult`.

**Execution flow** (`executor.py:JobExecutor`):
1. Resolve vault secrets for `auth_header_vault` / `auth_token_vault`
2. Build `ResolvedJobContext` (endpoint, auth, projects, dates, historical flag)
3. Lookup handler by `tool_key` from registry
4. Call `handler.fetch_data(ctx)`

**Handler Registry** (4 handlers):

| Handler | tool_key | Sync Script | Key Features |
|---------|----------|-------------|-------------|
| `SnykHandler` | `snyk` | `snyk_sync.py` (1214 lines) | 10 parallel workers, daily/backfill, writes to `public.code_vulnerabilities` |
| `SonarQubeHandler` | `sonarqube` | `sonarqube_sync.py` (1186 lines) | Dual instances (STS+SFCC), VULNERABILITY type only, writes to `public.code_vulnerabilities` |
| `SonarQubeQualityHandler` | `sonarqube_quality` | `sonarqube_quality_sync.py` (538 lines) | 14 quality metrics, writes to `public.code_quality_metrics` |
| `UmbrellaHandler` | `umbrella` | `umbrella_sync.py` (1359 lines) | OAuth2, advisory lock, batch upserts, state machine, 5 integrity guards |

All handler wrappers:
- Override module globals (API keys, endpoints) from resolved context
- Call `run_backfill(skip_db_log=True)` or `run_daily_sync(skip_db_log=True)` via `loop.run_in_executor()`
- Map returned dict to `ExecutionResult` (records_imported/updated/skipped/errored + metadata)
- Restore original globals in `finally` block (umbrella is the reference implementation)

### Sync Script Details

**snyk_sync.py** — Snyk Vulnerability Sync:
- 10 parallel workers via `ThreadPoolExecutor`
- Reads `projectMapping.json` for org:project pairs
- Backfill: DELETE + re-insert all open+resolved issues
- Daily: detect new/closed/reopened issues, UPSERT
- Target table: `public.code_vulnerabilities`

**sonarqube_sync.py** — SonarQube Vulnerability Sync:
- Dual instances: STS (main) + SFCC (reading clubs, aso_tcb, stored value, classroom magazines)
- Fetches type=VULNERABILITY only (not BUG/CODE_SMELL)
- Severity mapping: BLOCKER/CRITICAL→CRITICAL, MAJOR→HIGH, MINOR→MEDIUM, INFO→LOW
- Target table: `public.code_vulnerabilities`

**sonarqube_quality_sync.py** — SonarQube Quality Metrics:
- 14 metrics: bugs, code_smells, coverage, duplicated_blocks, duplicated_lines, duplicated_lines_density, lines_to_cover, ncloc, reliability_rating, security_rating, sqale_index, sqale_rating, uncovered_lines, vulnerabilities
- Backfill: full measures history; Daily: current snapshot
- Target table: `public.code_quality_metrics`

**umbrella_sync.py** — Cisco Umbrella Coverage Dashboard:
- OAuth2 client_credentials token management (auto-refresh)
- Page-based pagination (limit=200, max 50 pages, ~4959 devices)
- 5 integrity guards: advisory lock (`pg_try_advisory_lock`), temporal guard (state_valid_from), gap-fill (backfill skip), state machine (latch flags), scoped stale deactivation (live mode only)
- Batch `execute_values` for all writes (devices, networks, dest_lists, categories)
- Staleness threshold: 14 days
- Target tables: `umbrella_roaming_computers`, `umbrella_networks`, `umbrella_destination_lists`, `umbrella_policy_categories`, `umbrella_roaming_computer_history`, `umbrella_state_violations`, `umbrella_sync_runs`, `umbrella_sync_windows`, `umbrella_window_device_coverage`

### API Endpoints

**Python FastAPI (port 8080)** — execution + alerts:

| Method | Endpoint | Purpose |
|--------|----------|---------|
| GET | `/health` | Health check (`scheduler_running`, `active_jobs`) |
| GET | `/status/jobs` | List APScheduler jobs with `next_run_time` |
| POST | `/jobs/{tool_key}/run` | Manual trigger (returns `run_id`) |
| POST | `/jobs/run-all` | Fire all enabled jobs |
| POST | `/internal/sync-configs` | Force config re-read from DB |

**TypeScript Hono (port 4000, `/v1/scheduler/*`)** — CRUD + proxy:

| Method | Endpoint | Action |
|--------|----------|--------|
| GET | `/v1/scheduler/stats` | Dashboard stat cards (direct DB) |
| GET | `/v1/scheduler/tools` | List active tools (direct DB) |
| GET | `/v1/scheduler/configs` | All job configs with tool metadata (direct DB) |
| GET | `/v1/scheduler/configs/:toolKey` | Single job config (direct DB) |
| PUT | `/v1/scheduler/configs/:toolKey` | Update config + audit log (direct DB) |
| POST | `/v1/scheduler/configs/:toolKey/toggle` | Enable/disable toggle (direct DB) |
| POST | `/v1/scheduler/configs/:toolKey/reset` | Reset to defaults (direct DB) |
| POST | `/v1/scheduler/configs/:toolKey/run` | **Proxy** → daemon `/jobs/{tool}/run` |
| POST | `/v1/scheduler/run-all` | **Proxy** → daemon `/jobs/run-all` |
| GET | `/v1/scheduler/runs` | Run history, paginated + filtered (direct DB) |
| GET | `/v1/scheduler/export` | Config JSON export (direct DB) |
| GET | `/v1/scheduler/snapshots` | List snapshot versions (direct DB) |
| POST | `/v1/scheduler/snapshots/publish` | Publish config snapshot (direct DB) |
| POST | `/v1/scheduler/snapshots/rollback` | Rollback to version (direct DB) |
| POST | `/v1/scheduler/tools/custom` | Create custom tool (direct DB) |
| DELETE | `/v1/scheduler/tools/:toolKey` | Delete custom tool (direct DB) |

### Performance

| Handler | Backfill | Daily Sync | Devices/Records |
|---------|----------|------------|-----------------|
| **Umbrella** | ~94s | ~54s | 4,959 devices |
| **Snyk** | ~50s | ~48s | 508 projects |
| **SonarQube** | ~25s | ~24s | 380 metrics |
| **SonarQube Quality** | ~35s | ~32s | 14 metrics × N projects |

### Starting the Scheduler

```bash
# Start daemon (development, from WSL)
cd /mnt/g/demo/annotetsec-mcp-client-performance-repo-
python3 -m uvicorn scheduler.main:app --host 0.0.0.0 --port 8080

# Verify
curl http://localhost:8080/health
# → {"status":"healthy","scheduler_running":true,"active_jobs":4}

# Manual trigger via MCP Client API
curl -X POST http://localhost:4000/v1/scheduler/configs/umbrella/run
# → {"status":"success","data":{"run_id":152,"tool_key":"umbrella"}}

# Docker (production)
docker build -t scheduler:latest -f scheduler/Dockerfile .
docker run -d --name scheduler -p 8080:8080 --env-file .env scheduler:latest
```

---

## 17. Alert Framework

### Overview

The Alert Framework evaluates metric conditions against DB views/tables and dispatches notifications. It is user-scoped — each user configures their own alert rules with independent schedules and cooldowns.

### Architecture

```
APScheduler (15-min interval per alert)
    ↓
AlertExecutor.evaluate()
    ├── Single condition: handler.evaluate() → compare threshold
    └── Multi-condition: evaluate each → apply AND/OR logic
         ↓
    Cooldown check (per user+metric+scope)
         ↓
    dispatch_notifications() → Outlook / Teams / SMS / In-app
         ↓
    Log to alert_notification_log (always)
```

### Alert Handler Types

| Type | Purpose | Config Keys |
|------|---------|-------------|
| `simple_column` | Read a numeric value from a DB view | `view`, `column`, `scope_column`, `all_scope_value` |
| `count_where` | COUNT(*) matching a condition | `table`, `where_column`, `where_value`, `window_hours`, `scope_column` |
| `time_age` | Hours since latest timestamp | `view`, `timestamp_column`, `scope_column` |

### Multi-Condition Alerts

- `condition_logic`: `"single"` (default), `"and"`, `"or"`
- Primary condition from `alert_configs` row + additional conditions from `alert_conditions` table
- AND: all must trigger; OR: any one triggers

### Notification Channels

| Channel | Method | Recipient Source |
|---------|--------|-----------------|
| `outlook` | MS Graph API (OAuth) or SMTP fallback | `user_profiles.email` |
| `teams` | Webhook + @mention adaptive card | `user_profiles.teams_upn` |
| `text` | Twilio API | `user_profiles.phone_number` |
| `annotet` | In-app log only | `user_id` in `notification_log` |

### Database Tables

| Table | Purpose |
|-------|---------|
| `alert_dashboard_configs` | Dashboard definitions (key, label, icon, scopes) |
| `alert_metric_definitions` | Evaluable metrics (key, handler_type, handler_config, default thresholds) |
| `alert_configs` | User-configured alert rules (metric_key + scope + user_id = unique) |
| `alert_conditions` | Multi-condition entries (FK to alert_configs) |
| `alert_channel_configs` | System-level channel credentials |
| `alert_notification_log` | Every evaluation outcome (triggered/ok/suppressed/error) |
| `user_profiles` | User contact details (email, teams_upn, phone_number) |

### Alert DB Views

| View | Purpose |
|------|---------|
| `v_code_quality_summary` | Aggregated SonarQube metrics (coverage, bugs, smells, debt) |
| `v_snyk_open_vulns` | Pre-filtered Snyk OPEN vulnerabilities |
| `v_code_quality_by_app` | Per-app quality metrics with "All" aggregate row |
| `v_alert_history` | Convenience view for history tab |
| `v_reliability_rating_by_app` | Per-app reliability ratings |
| `v_maintainability_rating_by_app` | Per-app maintainability ratings |
| `v_high_severity_defects_by_app` | Per-app HIGH/CRITICAL defect counts |
| `v_overall_quality_rating_by_app` | Per-app combined quality ratings |

### Alert API Endpoints

All alert endpoints are **proxied** from Hono (`/v1/scheduler/alerts/*`) to FastAPI (`/alerts/*`):

| Method | Endpoint | Purpose |
|--------|----------|---------|
| GET | `/alerts/profile` | Current user's notification profile |
| PUT | `/alerts/profile` | Update contact details |
| GET | `/alerts/dashboard/{dashboard_key}` | Drawer payload (metrics + configs + scopes) |
| GET | `/alerts/configs/{metric_key}?scope=` | Get user's alert config |
| PUT | `/alerts/configs/{metric_key}` | Upsert alert rule |
| DELETE | `/alerts/configs/{id}` | Delete alert (ownership enforced) |
| PATCH | `/alerts/configs/{id}/toggle?is_active=` | Pause/activate alert |
| PATCH | `/alerts/dashboard/{key}/toggle?is_active=` | Master toggle for dashboard |
| POST | `/alerts/configs/{metric_key}/evaluate?scope=` | Evaluate (no notification) |
| POST | `/alerts/configs/{metric_key}/test?scope=` | Evaluate + send test notification |
| GET | `/alerts/history` | Paginated evaluation log |
| GET | `/alerts/channels` | System channel configs |
| PUT | `/alerts/channels/{channel}` | Update channel config |

### Alert Auth Flow

1. Browser sends Okta JWT
2. Kong validates JWT signature
3. Hono `extractJWTUser()` decodes JWT, extracts email
4. Hono proxy forwards as `X-User-ID` header to FastAPI
5. FastAPI `get_current_user()` reads `X-User-ID`, auto-creates `user_profiles` row on first login

### Alert Files

| File | Lines | Purpose |
|------|-------|---------|
| `scheduler/alert_models.py` | 312 | UserProfile, DashboardConfig, AlertMetricDef, AlertConfig, AlertCondition, AlertEvalResult |
| `scheduler/alert_auth.py` | 80 | `get_current_user()` FastAPI dependency (X-User-ID header) |
| `scheduler/alert_repository.py` | 780 | Full CRUD for alert_configs, conditions, channels, log, dashboard |
| `scheduler/alert_executor.py` | 232 | Single + multi-condition evaluation, cooldown suppression |
| `scheduler/alert_routes.py` | 541 | 15 FastAPI endpoints under `/alerts/*` |
| `scheduler/notifier.py` | 455 | Dispatch to Outlook (Graph/SMTP), Teams (webhook), SMS (Twilio), in-app |
| `scheduler/alert_handlers/__init__.py` | 21 | Handler registry: simple_column, count_where, time_age |
| `scheduler/alert_handlers/_base.py` | 68 | `BaseAlertHandler` ABC with operator/scope helpers |
| `scheduler/alert_handlers/simple_column.py` | 74 | Read a numeric column from a DB view |
| `scheduler/alert_handlers/count_where.py` | 83 | COUNT(*) with WHERE filter + optional time window |
| `scheduler/alert_handlers/time_age.py` | 77 | Hours since MAX(timestamp_column) |

---

## 18. Code Reference Index

### API Endpoints

| Endpoint | File | Line Range |
|----------|------|------------|
| `POST /v1/chat` | `agentsApi.ts` | 420-1100 |
| `POST /v1/chat/stream` | `agentsApi.ts` | 1142-2100 |
| `POST /v2/chat/stream` | `v2Api.ts` | 58-1230 |
| `GET /v1/ping` | `agentsApi.ts` | 312-330 |
| `GET /v1/capabilities` | `agentsApi.ts` | 335-418 |
| `POST /cards/get_all_metrics` | `cardsApi.ts` | 3265-3500 |
| `POST /v1/insights` | `cardsApi.ts` | 5713-5900 |
| `GET /cards/cache/status` | `cardsApi.ts` | 6994 |
| `POST /cards/cache/invalidate` | `cardsApi.ts` | 6958 |
| `POST /v1/feedback/submit` | `feedbackApi.ts` | 140-350 |
| `GET /v1/feedback/user/:email` | `feedbackApi.ts` | 356-485 |
| `GET /v1/feedback/analytics` | `feedbackApi.ts` | 491-608 |
| `GET /v1/feedback/message/:id` | `feedbackApi.ts` | 614-750 |
| `POST /v1/feedback/bad-reviews` | `feedbackApi.ts` | 825-894 |
| `GET /health` | `healthApi.ts` | 238-356 |
| `POST /v1/scheduler/configs/:toolKey/run` | `schedulerApi.ts` | 377-430 |
| `GET /v1/scheduler/configs` | `schedulerApi.ts` | 140-163 |
| `GET /v1/scheduler/runs` | `schedulerApi.ts` | 440-520 |
| `POST /v1/scheduler/alerts/configs/:metricKey` | `schedulerApi.ts` (proxy) | 1100-1200 |

### Workflow Steps

| Step | File | Line Range |
|------|------|------------|
| `StepUserQuestionClassifier` | `steps.ts` | 1891-2012 |
| `StepCheckProjectName` | `steps.ts` | 2267-2302 |
| `StepUserQuestionIntent` | `steps.ts` | 2307-2442 |
| `StepToolCallConcurrent` | `steps.ts` | 2444-2499 |
| `StepGenerateResponse` | `steps.ts` | 2501-3084 |
| `StepFinalAggregatedResponse` | `steps.ts` | 3215-3654 |
| `StepGreetingResponse` | `steps.ts` | 2014-2265 |

### Caching

| Function | File | Line Range |
|----------|------|------------|
| Cache search | `MilvusClient.ts` | 230-382 |
| Schema detection | `MilvusClient.ts` | 144-170 |
| Project comparison | `MilvusClient.ts` | 189-210 |
| Cache check orchestration | `handler.ts` | `checkCache()` |

### Feedback

| Function | File | Line Range |
|----------|------|------------|
| Negative feedback (word-based) | `PostgresSessionClient.ts` | 662-780 |
| Negative feedback (Milvus O(1)) | `PostgresSessionClient.ts` | 794-890 |
| Positive feedback (project-scoped) | `PostgresSessionClient.ts` | 911-1005 |
| Feedback config | `feedback.config.ts` | 1-96 |
| Token budget | `tokenBudget.ts` | 308-350 |

### Prompts

| Prompt | File | Approximate Line |
|--------|------|------------------|
| `PROMPT_COMBINED_CLASSIFIER` | `prompts.ts` | ~300 |
| `PROMPT_DIRECT_QNA` | `prompts.ts` | ~450 |
| `PROMPT_INTENT_N_QUESTYPE` | `prompts.ts` | ~700 |
| `TABLE_FORMATTING_CONTEXTUAL` | `prompts.ts` | 70-200 |

### Scheduler

| Component | File | Line Range |
|-----------|------|------------|
| Daemon lifecycle | `scheduler/daemon.py` | 1-634 |
| Config sync | `scheduler/daemon.py` | 120-200 |
| Job execution | `scheduler/daemon.py` | 240-300 |
| Manual trigger | `scheduler/daemon.py` | 350-400 |
| Handler registry | `scheduler/executor.py` | 176-193 |
| BaseToolHandler | `scheduler/executor.py` | 30-65 |
| Umbrella handler | `scheduler/handlers/umbrella.py` | 53-124 |
| Umbrella sync | `scheduler/handlers/umbrella_sync.py` | 1043-1338 |
| Snyk handler | `scheduler/handlers/snyk.py` | 49-108 |
| Snyk sync | `scheduler/handlers/snyk_sync.py` | 432-850 |
| SonarQube handler | `scheduler/handlers/sonarqube.py` | 49-117 |
| Alert executor | `scheduler/alert_executor.py` | 1-232 |
| Alert routes | `scheduler/alert_routes.py` | 1-541 |
| Notifier | `scheduler/notifier.py` | 1-455 |
| TypeScript proxy | `src/mastra/api/schedulerApi.ts` | 1-1515 |

---

**Last Updated**: 2026-03-18

**Last Verified**: 2026-03-18 (Scheduler & Alert Framework audit against source code)

**Contributors**: Claude Opus 4.5 (Documentation, Verification & Corrections), Claude Opus 4.6 (Permission Gate RBAC, Historical Context Injection, Structured Answer Parsing, Data Import Scheduler, Alert Framework sections)

**Related Documentation**:
- [`CACHING.md`](./docs/CACHING.md) - Caching architecture details
- [`FEEDBACK_DOCUMENTATION.md`](./docs/FEEDBACK_DOCUMENTATION.md) - Feedback system
- [`STREAMING.md`](./docs/STREAMING.md) - Streaming endpoints
- [`SESSIONS.md`](./docs/SESSIONS.md) - Session management
- [`insights.md`](./docs/insights.md) - Insights architecture
