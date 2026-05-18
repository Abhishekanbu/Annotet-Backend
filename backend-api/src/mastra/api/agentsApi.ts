import { Hono } from "hono";
import { validator as zValidator, resolver, describeRoute } from "hono-openapi";
import { z } from "zod/v4";
import { AnswerResponseSchema, ChatRequestSchema } from "./apiSchema.ts";
import { UserQuesHandler, UserQuesHandlerStreaming } from "./handler.ts";
import { mastraMCPClient, milvusCache } from "../setup.ts";
import { createOpenAI } from "@ai-sdk/openai";
import type { SupportedModel } from "./apiSchema.ts";
import { AgentRuntimeContextSchema } from "./apiSchema.ts";
import { RuntimeContext } from "@mastra/core/runtime-context";
import {
  tracedUserQuesHandler,
  checkCache,
  getPostgresCacheData,  // ADD from develop
  addQuestionAnswerToMilvusNPGDB,
  getMsgHist,
  getAllowedToolsList,
  hasAllToolsSucceeded,  // FIX: Prevent caching of tool errors
  type FeedbackHistoryItem,
} from "./handler.ts";
import { LatencyTracker } from "../latency";  // ADD from develop
import { getCardContextClient } from "../databases/CardContextClient";
import { MAX_CONTEXT_ITEMS, MAX_CHAT_HISTORY_TURNS } from "../types/cardContext";
import { formatCardContextPrompt } from "../utils/cardFormatting";
import { getClassificationHint, ClassificationHint, getGreetingResponse, getCapabilityResponse, getDashboardResponse } from "../utils/preClassifier";
import { countSharedWords, detectSimilarQuestion, extractProjectNamesFromText } from "../utils/semantic-similarity";
import { applyTokenBudget, MAX_FEEDBACK_TOKENS } from "../utils/tokenBudget";
import { extractIntentWithLLM } from "./helpers/intentExtraction";
import { randomUUID as uuidv4 } from "crypto";
import { createRequestLogger } from "../middleware/requestLogger";
import { FEEDBACK_CONFIG } from "../config/feedback.config";
import { extractJWTUser } from "./middleware/jwtAuth";
import { applyJWTOverride } from "./middleware/jwtHelpers";
import { resolvePermissions, checkPermission, getFilteredGreetingResponse,
  getFilteredCapabilityResponse } from "./middleware/permissionGate";
// AI Persona & Capabilities
import { PROJECT_KNOWLEDGE, SERVICE_CAPABILITIES } from "../workflow/persona";

export type UserSelectedModel = {
  selectedModel: SupportedModel;
};

type AgentRuntimeContextType = z.infer<typeof AgentRuntimeContextSchema>;

// ============================================================================
// STREAMING FORMAT CONFIGURATION (HARDCODED PER ENDPOINT)
// ============================================================================

// Streaming format is now hardcoded per endpoint:
// - /v1/chat/stream → NDJSON (backward compatible)
// - /v2/chat/stream → SSE (new endpoint)
// The STREAM_FORMAT environment variable is DEPRECATED.

console.log(`=> Streaming endpoints: /v1/chat/stream (redirects to v2), /v2/chat/stream (SSE)`);

// Cache timeout configuration (prevents hung requests if DB connection stalls)
// NOTE: Reduced from 30s to 5s - cache should be fast or we proceed to workflow
// If cache takes >5s, something is wrong and we should fail fast
const CACHE_TIMEOUT_MS = 10000; // 10 seconds

// ============================================================================
// NDJSON STREAMING HELPERS (from develop)
// ============================================================================

/**
 * Streams text content in chunks with optional TTFB tracking (NDJSON format).
 * @param stream - Hono streaming context
 * @param text - Text to stream
 * @param chunkSize - Size of each chunk
 * @param onFirstChunk - Optional callback for TTFB tracking (called after first write)
 */
// ============================================================================
// SSE STREAMING HELPERS (from streaming branch)
// ============================================================================

/**
 * Formats Server-Sent Events (SSE) messages.
 * @param event - Event type (progress, message, end, error)
 * @param data - Data payload
 */
function formatSSE(event: string, data: any): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

// ============================================================================
// UNIFIED STREAMING ABSTRACTION LAYER
// ============================================================================

/**
 * Unified interface for streaming messages that works with both NDJSON and SSE.
 * Automatically routes to correct format based on streaming format parameter.
 *
 * Exported for use in shared streamingHandler.ts
 */
export class StreamingAdapter {
  private format: 'sse' | 'ndjson';

  constructor(format: 'sse' | 'ndjson') {
    this.format = format;
  }

  /**
   * Send text answer chunk
   */
  async writeAnswer(
    stream: { write: (data: string) => Promise<unknown> },
    text: string
  ): Promise<void> {
    if (this.format === 'ndjson') {
      await stream.write(JSON.stringify({ type: "token", data: text }) + '\n');
    } else {
      await stream.write(formatSSE("message", { type: "answer", data: text }));
    }
  }

  /**
   * Send structured answer (SSE only — emitted immediately after writeAnswer for compatible answers)
   */
  async writeStructuredAnswer(
    stream: { write: (data: string) => Promise<unknown> },
    structuredData: object
  ): Promise<void> {
    // SSE-only feature — NDJSON format does not get structured_answer events
    if (this.format === 'sse') {
      await stream.write(formatSSE("message", { type: "structured_answer", data: structuredData }));
    }
  }

  /**
   * Send progress/status update
   */
  async writeProgress(
    stream: { write: (data: string) => Promise<unknown> },
    message: string
  ): Promise<void> {
    if (this.format === 'ndjson') {
      await stream.write(JSON.stringify({ type: "status", data: message }) + '\n');
    } else {
      await stream.write(formatSSE("progress", { type: "progress", data: message }));
    }
  }

  /**
   * Send chart data
   */
  async writeChart(
    stream: { write: (data: string) => Promise<unknown> },
    chartData: any
  ): Promise<void> {
    if (this.format === 'ndjson') {
      await stream.write(JSON.stringify({ type: "chart", data: chartData }) + '\n');
    } else {
      await stream.write(formatSSE("message", { type: "chart", data: chartData }));
    }
  }

  /**
   * Send table data
   */
  async writeTable(
    stream: { write: (data: string) => Promise<unknown> },
    tableData: any
  ): Promise<void> {
    if (this.format === 'ndjson') {
      await stream.write(JSON.stringify({ type: "table", data: tableData }) + '\n');
    } else {
      await stream.write(formatSSE("message", { type: "table", data: tableData }));
    }
  }

  /**
   * Send card data (for mode="card" responses)
   */
  async writeCard(
    stream: { write: (data: string) => Promise<unknown> },
    cardData: any
  ): Promise<void> {
    if (this.format === 'ndjson') {
      await stream.write(JSON.stringify({ type: "card", data: cardData }) + '\n');
    } else {
      await stream.write(formatSSE("message", { type: "card", data: cardData }));
    }
  }

  /**
   * Send error message
   * @param stream - Hono streaming context
   * @param errorMessage - Error message to send
   * @param chatId - Message ID for feedback linking (optional for error paths)
   */
  async writeError(
    stream: { write: (data: string) => Promise<unknown> },
    errorMessage: string,
    chatId?: string  // ✅ ADD THIS PARAMETER
  ): Promise<void> {
    if (this.format === 'ndjson') {
      await stream.write(JSON.stringify({
        type: "error",
        data: errorMessage,
        chat_id: chatId  // ✅ ADD THIS
      }) + '\n');
    } else {
      await stream.write(formatSSE("error", { type: "error", data: errorMessage, chat_id: chatId }));
    }
  }

  /**
   * Send stream end signal with chat_id for feedback linking
   * @param stream - Hono streaming context
   * @param chatId - Message ID for feedback submission (REQUIRED for feedback to work)
   * @param conversationId - Conversation ID for threading (optional for backward compatibility)
   */
  async writeEnd(
    stream: { write: (data: string) => Promise<unknown> },
    chatId: string,  // ✅ REQUIRED - TypeScript will enforce this
    conversationId?: string  // ✅ NEW: Optional for threading support
  ): Promise<void> {
    // ✅ Runtime validation for extra safety
    if (!chatId) {
      const error = new Error('CRITICAL: chat_id is required for feedback functionality');
      console.error('[StreamingAdapter.writeEnd]', error.message);
      throw error;
    }

    if (this.format === 'sse') {
      // SSE (v2): Send end event with chat_id and conversation_id
      const endData: any = {
        type: "end",
        data: "Stream ended",
        chat_id: chatId  // ✅ Guaranteed to be defined
      };
      if (conversationId) {
        endData.conversation_id = conversationId;  // ✅ Include if provided
      }
      await stream.write(formatSSE("end", endData));
    }
    // NDJSON (v1): No explicit end signal - v1 uses inline done messages with chat_id
  }

  /**
   * Get appropriate Content-Type header for this format
   */
  getContentType(): string {
    return this.format === 'ndjson' ? 'application/x-ndjson' : 'text/event-stream';
  }
}

// Create two dedicated adapter instances (one per format)
export const sseAdapter = new StreamingAdapter('sse');       // For /v2/chat/stream (exported for v2Api)

const openAI = createOpenAI({
  apiKey: process.env.OPENAI_API_KEY as string,
});

const agentsApi = new Hono();

// Test ping endpoint
agentsApi.get(
  "/ping",
  describeRoute({
    tags: ["Agent"],
    summary: "Ping test endpoint",
    description: "Returns pong for health check",
    responses: {
      200: {
        description: "Ping response",
        content: {
          "text/plain": {
            schema: { type: "object" },
          },
        },
      },
    },
  }),
  async (ctx) => ctx.text("pong -- Agent API"),
);

// =============================================================================
// CAPABILITIES ENDPOINT - Returns AI assistant's supported projects and services
// =============================================================================
agentsApi.get(
  "/capabilities",
  describeRoute({
    tags: ["Agent"],
    summary: "Get AI assistant capabilities",
    description: `
Returns the complete list of supported Demo applications and integrated monitoring services.

## Use Cases
- Frontend can display supported projects/services without LLM call
- API consumers can programmatically check what the AI can query
- Documentation and onboarding for new users

## Response Structure
- **projects**: Array of 37 Demo applications with categories
- **totalProjectCount**: Total number of supported applications
- **categories**: Summary of project categories
- **services**: Object with 9 integrated monitoring services and their capabilities
- **scopeBoundaries**: Examples of in-scope vs out-of-scope queries
`,
    responses: {
      200: {
        description: "AI capabilities response",
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                projects: { type: "array", items: { type: "object" } },
                totalProjectCount: { type: "number" },
                categories: { type: "array", items: { type: "object" } },
                services: { type: "object", additionalProperties: { type: "object" } },
                scopeBoundaries: { type: "object", additionalProperties: { type: "object" } },
                _meta: { type: "object", additionalProperties: { type: "string" } },
              },
            },
          },
        },
      },
    },
  }),
  async (ctx) => {
    return ctx.json({
      // Project list with full details
      projects: PROJECT_KNOWLEDGE.projects,
      totalProjectCount: PROJECT_KNOWLEDGE.totalCount,
      categories: PROJECT_KNOWLEDGE.categories,

      // Service capabilities with tools and examples
      services: SERVICE_CAPABILITIES,

      // Scope boundaries for client-side validation
      scopeBoundaries: {
        inScope: {
          description: "Questions about Demo applications using supported services",
          examples: [
            "What is the P95 latency for CMDM?",
            "Show critical bugs in CPTK",
            "Compare security vulnerabilities in Payment Portal vs SFDC",
            "How many outages did Bookfairs have last month?",
            "What's the code quality rating for Core Services?",
          ],
        },
        outOfScope: {
          description: "Questions outside Demo monitoring domain",
          examples: [
            "General knowledge (weather, news, history)",
            "Code generation or debugging",
            "Non-Demo applications",
            "Future predictions",
            "Personal or HR questions",
          ],
        },
      },

      // Metadata
      _meta: {
        version: "1.0.0",
        lastUpdated: "2026-01-28",
        description: "Demo Application Insights Assistant capabilities",
      },
    });
  },
);

agentsApi.post(
  "/chat",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Chat"],
    summary: "Chat endpoint (Non-streaming)",
    description: `
**Primary endpoint for LLM chat interactions with tool orchestration.**

## Features
- JWT authentication support (optional, controlled by JWT_ENABLED env var)
- Semantic caching (40-160x faster on cache hits)
- Cross-session feedback learning (project-scoped positive feedback)
- Multi-tool orchestration (Datadog, Jira, Snyk, SonarQube, etc.)
- Conversation history (last 3-4 messages for context)
- Card context mode (dashboard insights integration)

## Authentication
- **JWT_ENABLED=false** (default): Uses request body \`user_email\` and \`session_id\`
- **JWT_ENABLED=true**: JWT \`sub\` and \`jti\` claims override body values
- **Authorization Header**: \`Bearer <jwt-token>\` (when JWT enabled)

## Request Body
All fields except \`user_input\` have defaults for backward compatibility.

## Response
Returns complete JSON response with:
- \`chat_id\`: Unique message identifier (for feedback tracking)
- \`response\`: Array with answer text (may include markdown tables)
- \`toolData\`: Tool call results (if \`include_tool_data=true\`)
- \`cardData\`: Card contexts (if \`mode='card'\`)
- \`is_response_success\`: Boolean indicating success

## Performance
- **Cache hit** (≥0.90 similarity): <100ms
- **Cache miss**: 4-8s (tool calls + LLM generation)
- **Timeout**: 2 minutes

## Example
\`\`\`json
{
  "user_input": "What are the critical bugs in CMDM?",
  "conversation_id": "conv-123",
  "user_email": "user@example.com",
  "session_id": "session-abc",
  "model_name": "gemini-2.5-flash"
}
\`\`\`
    `,
    responses: {
      200: {
        description: "Successful chat response with answer and optional tool data",
        content: {
          "application/json": {
            schema: { type: "object" },
          },
        },
      },
      400: {
        description: "Bad request (missing required fields or validation error)",
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                error: { type: "string", example: "user_email is required (provide in request body or JWT)" },
                status: { type: "number", example: 400 },
              },
            },
          },
        },
      },
      500: {
        description: "Internal server error (tool execution failure, LLM timeout, etc.)",
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                error: { type: "string", example: "Internal server error" },
              },
            },
          },
        },
      },
    },
  }),
  zValidator("json", ChatRequestSchema),
  async (ctx) => {
    // Extract request body data
    const bodyData = (await ctx.req.valid("json")) as z.infer<typeof ChatRequestSchema>;
    const jwtUser = ctx.get("jwtUser");

    // Extract parameters from body
    const user_input = bodyData.user_input;
    const model_name = bodyData.model_name;
    const conversation_id = bodyData.conversation_id;
    const user_role = bodyData.user_role;
    const include_tool_data = bodyData.include_tool_data ?? false;
    const mode = bodyData.mode ?? "default";

    // JWT Override: Use JWT-derived values if present (backward compatible)
    const user_email = jwtUser?.email || bodyData.user_email;
    const session_id = jwtUser?.sessionId || bodyData.session_id;

    // Log JWT override
    if (jwtUser) {
      console.log(
        "[JWT Override] /v1/chat: email=" + user_email + ", session=" + session_id + " " +
        "(body had: email=" + bodyData.user_email + ", session=" + bodyData.session_id + ")"
      );
    }

    // ✅ FIX BUG-001: Validate required fields after JWT/body override
    // CRITICAL: Prevents database errors from null/undefined values
    // Affects both JWT_ENABLED=true and false scenarios
    if (!user_email || user_email.trim() === "") {
      console.error("[/v1/chat] Missing required field: user_email (must be provided in request body or JWT)");
      return ctx.json({
        error: "user_email is required (provide in request body or JWT)",
        status: 400
      }, 400);
    }

    // session_id is optional but recommended - generate default if missing
    let validated_session_id = session_id;
    if (!validated_session_id || validated_session_id.trim() === "") {
      validated_session_id = `anon-${Date.now()}`;
      console.warn(`[/v1/chat] Missing session_id, using default: ${validated_session_id}`);
    }

    // Generate unique chat_id for each request to avoid duplicate key errors
    const messageId = uuidv4();

    // FIX #1.1: Validate session_id requirement for mode='card'
    // CRITICAL: mode='card' requires valid session_id to retrieve card context
    // Reject early with clear error message to prevent downstream failures
    if (mode === "card" && (!validated_session_id || validated_session_id === "session_test")) {
      console.warn(`[/v1/chat][mode=card] Invalid request: mode='card' requires valid session_id (received: ${validated_session_id || 'null'})`);
      return ctx.json({
        user_input: user_input,
        conversation_id: conversation_id,
        response: [{
          text: "Card mode requires an active session. Please start a new conversation to use card-based context."
        }],
        is_response_success: false,
        mode: "card"
      }, 400);
    }

    // =========================================================================
    // OPTIMIZATION: Pre-classification for greeting fast-path (ZERO LLM)
    // =========================================================================
    const classificationResult = await getClassificationHint(user_input);
    console.log(`=> Pre-classification: hint=${classificationResult.hint}, projects=${JSON.stringify(classificationResult.projects)}, isMultiProject=${classificationResult.isMultiProject} for: "${user_input.substring(0, 50)}..."`);

    // ═══════════════════════════════════════════════════════════════════════════
    // CONVERSATION THREADING:
    // Generate effective conversation_id for threading (BEFORE greeting check)
    // Rules:
    // 1. If conversation_id provided and not bypass mode → use it
    // 2. If conversation_id is bypass mode → keep it (no storage/retrieval)
    // 3. If conversation_id is blank/null/undefined → generate new UUID
    // ═══════════════════════════════════════════════════════════════════════════
    const isBypassMode = conversation_id === "session_test" || conversation_id === "default_conversation";
    const effectiveConversationId = (conversation_id && conversation_id.trim() !== "")
      ? conversation_id  // Use provided value (may be bypass or UUID)
      : uuidv4();        // Generate new UUID for blank/null

    console.log(`[/v1/chat] conversation_id: ${effectiveConversationId} (${conversation_id ? 'provided' : 'generated'}), bypass: ${isBypassMode}`);

    // =========================================================================
    // PERMISSION GATE: Resolve JWT groups -> check metricCategory access
    // Runs BEFORE greeting, capability, cache, and workflow paths
    // =========================================================================
    const resolvedPermissions = await resolvePermissions(
      jwtUser?.groups, jwtUser?.email, user_role
    );
    const gateResult = checkPermission(resolvedPermissions, classificationResult.metricCategory);

    if (!gateResult.allowed) {
      if (validated_session_id && validated_session_id !== "session_test" && user_email) {
        try {
          const { pgSessionClient } = await import("../setup");
          await pgSessionClient.insertSession({
            id: messageId,
            session_id: validated_session_id,
            user_email,
            conversation_id: effectiveConversationId,
            question: user_input,
            answer: gateResult.denialResponse!,
            metadata: { permission_denied: true, denied_category: gateResult.deniedCategory },
            session_expire_ts: new Date(Date.now() + 24 * 60 * 60 * 1000)
          });
        } catch (e) { console.error("[PermissionGate] Session save error (non-critical):", e); }
      }
      // C2 FIX: Return 403 for permission denial (was defaulting to 200)
      return ctx.json({
        user_input,
        conversation_id: effectiveConversationId,
        chat_id: messageId,
        response: [{ text: gateResult.denialResponse }],
        is_response_success: false,
        permission_denied: true,
        denied_category: gateResult.deniedCategory,
        allowed_categories: resolvedPermissions.allowedMcpServers,
      }, 403);
    }

    // FAST-PATH: Deterministic greeting response (skip DB, cache, and workflow)
    // CRITICAL: Skip fast-path for mode="card" - card mode needs card-aware responses
    if (classificationResult.hint === ClassificationHint.LIKELY_GREETING && mode !== "card") {
      console.log(`=> Greeting fast-path: "${user_input}" (no LLM call, no DB call)`);

      const greetingResponse = resolvedPermissions.gateActive
        ? getFilteredGreetingResponse(user_input, resolvedPermissions.allowedMcpServers)
        : getGreetingResponse(user_input);

      // NEW: Save session for greeting (enables feedback tracking on greeting responses)
      // NOTE: Greetings do NOT get feedback context lookup (no need to learn from past mistakes for greetings)
      if (validated_session_id && validated_session_id !== "session_test" && user_email) {
        try {
          const { pgSessionClient } = await import("../setup");
          await pgSessionClient.insertSession({
            id: messageId,
            session_id: validated_session_id,
            user_email: user_email,
            conversation_id: effectiveConversationId,  // ✅ FIXED: Use effectiveConversationId
            question: user_input,
            answer: greetingResponse,
            metadata: { greeting_fast_path: true },
            session_expire_ts: new Date(Date.now() + 24 * 60 * 60 * 1000)
          });
          console.log(`[Greeting] Session saved with messageId: ${messageId}`);
        } catch (error) {
          console.error("[Greeting] Error saving session (non-critical):", error);
        }
      }

      // Response format IDENTICAL to existing (non-breaking)
      return ctx.json({
        user_input: user_input,
        conversation_id: effectiveConversationId,  // ✅ FIXED: Always return UUID (never null)
        chat_id: messageId,  // Unique ID for feedback linking
        response: [{ text: greetingResponse }],
        is_response_success: true,
        // toolData and cardData intentionally omitted (same as greetings currently)
      });
    }

    // =========================================================================
    // FAST-PATH: Capability queries ("What projects?", "What can you do?")
    // ZERO LLM cost - returns static response with all 37 projects and 9 services
    // Performance: <1ms vs 3-5s LLM call = 100% cost savings
    // =========================================================================
    if (classificationResult.hint === ClassificationHint.LIKELY_CAPABILITY && mode !== "card") {
      console.log(`=> Capability fast-path: "${user_input}" (no LLM call, no DB call)`);

      const capabilityResponse = resolvedPermissions.gateActive
        ? getFilteredCapabilityResponse(user_input, resolvedPermissions.allowedMcpServers)
        : getCapabilityResponse(user_input);
      if (capabilityResponse) {
        // Save session for capability response (enables feedback tracking)
        if (validated_session_id && validated_session_id !== "session_test" && user_email) {
          try {
            const { pgSessionClient } = await import("../setup");
            await pgSessionClient.insertSession({
              id: messageId,
              session_id: validated_session_id,
              user_email: user_email,
              conversation_id: effectiveConversationId,
              question: user_input,
              answer: capabilityResponse,
              metadata: { capability_fast_path: true },
              session_expire_ts: new Date(Date.now() + 24 * 60 * 60 * 1000)
            });
            console.log(`[Capability] Session saved with messageId: ${messageId}`);
          } catch (error) {
            console.error("[Capability] Error saving session (non-critical):", error);
          }
        }

        return ctx.json({
          user_input: user_input,
          conversation_id: effectiveConversationId,
          chat_id: messageId,
          response: [{ text: capabilityResponse }],
          is_response_success: true,
        });
      }
    }

    // =========================================================================
    // FAST-PATH: Dashboard keyword detected ("vulnerability dashboard", etc.)
    // Right-side cards API already handles these — just show static message.
    // Fixes: teamcomparison misclassification + no_project_detected errors.
    // =========================================================================
    if (classificationResult.hint === ClassificationHint.LIKELY_DASHBOARD && mode !== "card") {
      console.log(`=> Dashboard fast-path: "${user_input}" type=${classificationResult.detectedDashboardType} (no LLM, no DB)`);

      const dashboardResponse = getDashboardResponse(classificationResult.detectedDashboardType);

      if (validated_session_id && validated_session_id !== "session_test" && user_email) {
        try {
          const { pgSessionClient } = await import("../setup");
          await pgSessionClient.insertSession({
            id: messageId, session_id: validated_session_id, user_email,
            conversation_id: effectiveConversationId, question: user_input,
            answer: dashboardResponse,
            metadata: { dashboard_fast_path: true, detected_dashboard_type: classificationResult.detectedDashboardType },
            session_expire_ts: new Date(Date.now() + 24 * 60 * 60 * 1000)
          });
        } catch (error) {
          console.error("[Dashboard] Session save error (non-critical):", error);
        }
      }

      return ctx.json({
        user_input, conversation_id: effectiveConversationId, chat_id: messageId,
        response: [{ text: dashboardResponse }], is_response_success: true,
      });
    }

    let msgHist = null;
    let cardContext = null;

    // --- RETRIEVE CONTEXT BASED ON MODE (with session_test isolation)
    if (validated_session_id && validated_session_id !== "session_test") {
      // CRITICAL: session_test isolation prevents test data from polluting user sessions

      // HOLISTIC CONTEXT: Retrieve cards for ALL modes (cards are part of conversation context)
      // Cards embedded naturally in conversation - LLM gets full context regardless of mode
      // Mode="card" is just a hint to the LLM, not a gate for card retrieval
      console.log(`[context] Retrieving cards for session=${validated_session_id}, email=${user_email || validated_session_id}, mode=${mode}`);
      const cardContextClient = getCardContextClient();

      try {
        cardContext = await cardContextClient.getAllCardsInSession(
          effectiveConversationId,
          user_email || validated_session_id,
          MAX_CONTEXT_ITEMS  // Last 2 cards
        );
        console.log(`[context] Retrieved ${cardContext?.length || 0} cards for mode=${mode}:`, cardContext?.map(c => `${c.cardType}:${c.projectName}`) || []);
      } catch (error) {
        console.error(`[/v1/chat] Database error retrieving cards:`, error);
        // CRITICAL: Continue without cards rather than failing the request
        // User loses card context, but query can still proceed
        cardContext = null;
      }

      // ═══════════════════════════════════════════════════════════════════════════
      // HISTORY LOADING STRATEGY:
      // - LIKELY_GREETING fast-path already returned above (no workflow needed)
      // - For everything else: ALWAYS load history, workflow decides whether to use it
      // - StepUserQuestionClassifier uses classificationHint to include/exclude from LLM prompt
      // - StepUserQuestionClassifier passes msgHist ONLY for followup/direct (not tools)
      // - Cost: ~50ms DB call, ensures correct behavior for followups
      // ═══════════════════════════════════════════════════════════════════════════
      try {
        msgHist = await getMsgHist(user_email, effectiveConversationId, MAX_CHAT_HISTORY_TURNS);
        console.log(`=> Loaded history: ${msgHist?.length || 0} messages (hint: ${classificationResult.hint}, projects: ${classificationResult.projectCount})`);
      } catch (error) {
        console.error(`[/v1/chat][getMsgHist] Database error retrieving conversation history:`, error);
        // CRITICAL: Continue with empty msgHist rather than crashing
        // User loses conversation context, but query can still proceed
        msgHist = null;
      }
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // SAFETY NET: Vague query + NO history at all → ask for clarification EARLY
    // This catches edge cases before any expensive workflow/cache operations:
    //   - "wat about sfdc?" with no conversation history at all
    //   - "how about cmdm?" as first message
    // For cases WITH history, the LLM (via PROMPT_INTENT_N_QUESTYPE) evaluates
    // whether the history provides meaningful context for intent inheritance.
    // Without this basic check, vague first queries would incorrectly hit Datadog
    // ═══════════════════════════════════════════════════════════════════════════
    const isVagueFollowupPattern = /^(what\s*about|how\s*about|wat\s*about|and\s+\w+|for\s+\w+|with\s+\w+)\s*\??$/i.test(user_input.trim());
    const hasNoHistoryContext = !msgHist || msgHist.length === 0;

    // Basic safety net: vague pattern + LIKELY_FOLLOWUP classification + NO history at all
    // LLM handles evaluating whether existing history is meaningful enough to inherit from
    const isVagueWithoutAnyHistory =
      classificationResult.hint === ClassificationHint.LIKELY_FOLLOWUP &&
      classificationResult.projectCount === 1 &&
      !classificationResult.hasIntent &&
      hasNoHistoryContext &&
      isVagueFollowupPattern;

    if (isVagueWithoutAnyHistory) {
      console.log(`[v1/chat] SAFETY NET: Vague query "${user_input}" + NO history → asking clarification`);
      const projectName = classificationResult.projects?.[0] || "the project";
      const clarificationMessage = `I'd like to help with ${projectName}, but I need more context. What would you like to know about it?

• **Performance metrics** (Datadog latency, load times)
• **Bugs and defects** (Jira issues)
• **Security vulnerabilities** (Snyk CVEs)
• **Code quality** (SonarQube metrics)
• **Operational status** (ServiceNow, incidents)

Please ask a more specific question like "Show bugs in ${projectName}" or "What's the performance of ${projectName}?"`;

      return ctx.json({
        chat_id: messageId,
        response: [{ text: clarificationMessage }],
        is_response_success: true
      });
    }

    // Initialize latency tracker
    const latencyTracker = new LatencyTracker();
    latencyTracker.markRequestReceived();

    // --- SELECTED MODEL
    console.log("=> Selected Model is: ", model_name);

    // --- CHECK CACHE FIRST (3-layer caching with AbortSignal support)
    // CRITICAL: Skip cache for mode="card" (card context varies, not cacheable)
    // CRITICAL: Skip cache for LIKELY_FOLLOWUP (followup questions reference conversation context)
    latencyTracker.markCacheCheckStart();
    let cachedAnswer: string | null = null;
    let cachedToolData: any[] | null = null;
    let cacheEntryId: string | undefined;  // NEW: Store cache entry ID for session linking
    let questionEmbedding: number[] | null = null;  // NEW: Store embedding for Milvus-based feedback lookup

    // Determine if we should skip cache
    // CRITICAL FIX: Multi-project comparisons are cacheable (even if classified as LIKELY_FOLLOWUP by old patterns)
    // Rule: Skip cache ONLY if mode="card" OR (LIKELY_FOLLOWUP AND NOT multi-project)
    const shouldSkipCache = mode === "card" ||
        (classificationResult.hint === ClassificationHint.LIKELY_FOLLOWUP && !classificationResult.isMultiProject);

    if (shouldSkipCache) {
      const reason = mode === "card"
        ? "card context not cacheable"
        : `followup with single project (${classificationResult.projectCount} project${classificationResult.projectCount !== 1 ? 's' : ''})`;
      console.log(`=> Skipping cache check (${reason})`);
      latencyTracker.markCacheCheckEnd(false);
    } else {
      console.log(`=> Checking cache: hint=${classificationResult.hint}, projects=${JSON.stringify(classificationResult.projects)}, isMultiProject=${classificationResult.isMultiProject}`);

      // Status message: Inform that we're checking cache (non-streaming endpoint)
      console.log(`[v1/chat] Checking cache for similar questions (conversation: ${conversation_id})`);

      const abortController = new AbortController();
      const cacheTimeoutId = setTimeout(() => {
        console.warn(`[Cache] Aborting due to ${CACHE_TIMEOUT_MS}ms timeout`);
        abortController.abort();
      }, CACHE_TIMEOUT_MS);

      try {
        // Try Milvus first (semantic search with LLM verification)
        // Org-wide queries (umbrella, vulnerability, infrastructure) use a lower direct match threshold
        // since they have no project names — domain validation alone prevents cross-domain false positives.
        const ORG_WIDE_CATEGORIES = ["umbrella", "vulnerability", "infrastructure", "sentinelone", "silverfort"];
        const isOrgWideQuery = ORG_WIDE_CATEGORIES.includes(classificationResult.metricCategory || "");
        const milvusResult = await checkCache(user_input, abortController.signal, isOrgWideQuery);

      let originalQuestion: string | undefined;
      if (milvusResult) {
        cachedAnswer = milvusResult.answer;
        originalQuestion = milvusResult.originalQuestion;
        cacheEntryId = milvusResult.cacheEntryId;  // NEW: Save cache entry ID
        questionEmbedding = milvusResult.embedding;  // NEW: Capture embedding for Milvus-based feedback lookup

        console.log("=> Milvus cache hit:", {
          userInput: user_input,
          originalQuestion,
          isSemanticMatch: user_input.toLowerCase() !== originalQuestion.toLowerCase()
        });
      }

      // Get PostgreSQL cache data (pass originalQuestion for semantic matches)
      const pgCache = await getPostgresCacheData(
        user_input,
        abortController.signal,
        originalQuestion
      );

      // PostgreSQL fallback for answer when Milvus unavailable
      if (!cachedAnswer && pgCache?.answer) {
        console.log("=> Milvus unavailable, using PostgreSQL answer fallback");
        cachedAnswer = pgCache.answer;
      }

      // Always use PostgreSQL for toolData (now works for semantic matches too!)
      cachedToolData = pgCache?.toolData || null;

      if (cachedToolData) {
        console.log("=> Successfully fetched toolData:", {
          source: originalQuestion ? "semantic_match" : "exact_match",
          toolCount: cachedToolData.length
        });
      }
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);

      // Distinguish between timeout abort and other errors
      if (abortController.signal.aborted || errorMsg.includes('abort')) {
        console.warn(`=> Cache check aborted after ${CACHE_TIMEOUT_MS}ms timeout`);
      } else {
        console.warn(`=> Cache check failed (${errorMsg}), treating as cache miss`);
      }

      cachedAnswer = null;
      cachedToolData = null;
    } finally {
      clearTimeout(cacheTimeoutId);
    }

      latencyTracker.markCacheCheckEnd(!!cachedAnswer);
      console.log("=> got cache response: ", cachedAnswer ? "HIT" : "MISS");
      console.log("=> got cached tool data: ", cachedToolData);
    } // End of mode !== "card" cache check

    // If cached, return immediately with toolData
    if (cachedAnswer) {
      latencyTracker.markFirstChunkSent();
      latencyTracker.markLastChunkSent();
      latencyTracker.markRequestComplete();

      let finalanswer = "";
      if (process.env.APP_ENVIRONMENT === "DEV") {
        finalanswer = `${cachedAnswer}\n\n---\n${latencyTracker.formatForDisplay()}`;
      } else {
        finalanswer = cachedAnswer;
      }

      // NEW: Save session for cache hit (CRITICAL for feedback linking)
      if (validated_session_id && validated_session_id !== "session_test" && user_email) {
        try {
          const { pgSessionClient } = await import("../setup");

          await pgSessionClient.insertSession({
            id: messageId,  // Use pre-generated messageId for feedback linking
            session_id: validated_session_id,
            user_email: user_email,
            conversation_id: effectiveConversationId,
            question: user_input,
            answer: cachedAnswer,
            metadata: {
              tools: cachedToolData || [],
              cache_entry_id: cacheEntryId,  // Use saved cache entry ID
              cache_hit: true
            },
            session_expire_ts: new Date(Date.now() + 24 * 60 * 60 * 1000)
          });

          console.log(`✅ [Cache Hit] Session saved with messageId: ${messageId}`);
        } catch (error) {
          console.error("❌ [Cache Hit] Error saving session (non-critical):", error);
          // Continue - cache hit still works even if session save fails
        }
      }

      // Build response object - mode-aware toolData/cardData inclusion
      const responseData: any = {
        user_input: user_input,
        conversation_id: effectiveConversationId,
        chat_id: messageId,  // Unique ID for feedback linking
        response: [{ text: finalanswer }],
        is_response_success: true,
      };

      // MODE: DEFAULT - Include toolData (exclude cardData)
      if (mode === "default" && include_tool_data && cachedToolData) {
        responseData.toolData = cachedToolData;
      }

      // MODE: CARD - Include cardData (exclude toolData)
      if (mode === "card" && cardContext && cardContext.length > 0) {
        responseData.cardData = cardContext;  // ✅ Return raw (consistent with workflow path)
      }

      // Include mode in response ONLY when not default (backwards compatibility)
      if (mode && mode !== "default") {
        responseData.mode = mode;
      }

      return ctx.json(responseData);
    }

    // --- NOT CACHED: Run workflow
    // --- SELECTED TOOLS
    // C4 FIX: Use cached dbTools from resolvePermissions() instead of second DB call.
    // resolvePermissions() already called getAllowedToolsList internally and stored the result.
    const allowedTools = resolvedPermissions.dbTools || await getAllowedToolsList(resolvedPermissions.resolvedRole);
    console.log("=> Allowed Tools for user are: ", allowedTools);

    console.log("=> Msg Hist is: \n", msgHist);

    // ============================================================================
    // CROSS-SESSION SEMANTIC FEEDBACK LOOKUP (30 days, all users)
    // Combines negative (global) + positive (project-scoped) with token budget
    // ============================================================================
    // PRIVACY: user_email is STRIPPED before LLM injection
    // RATIO: 2 negative + 1 positive (defensive bias)
    // TOKEN BUDGET: 1000 tokens max (~4000 chars) to prevent context bloat
    // OPTIMIZATION: Uses Milvus embedding from cache check (O(log n) vs O(n) word-based)
    // ============================================================================
    let feedbackContext: FeedbackHistoryItem[] | null = null;

    if (validated_session_id && validated_session_id !== "session_test") {
      try {
        const { pgSessionClient } = await import("../setup");

        // OPTIMIZATION: Reuse projects from pre-classification (eliminates redundant extractProjectNamesFromText call)
        // Pre-classification at line 483 already computed projects via extractProjectNamesFromText
        const projectNames = classificationResult.projects;

        // Step 2: Fetch negative feedback via Milvus (faster) with word-based fallback
        // Uses pre-computed embedding from cache check for O(log n) lookup
        // BUG #8 FIX: Now includes projectNames for project-scoped filtering
        const negativeFeedback = await pgSessionClient.getSemanticNegativeFeedbackViaMilvus(
          user_input,
          questionEmbedding,  // From cache check (null if cache was skipped)
          milvusCache,        // Milvus client for vector search
          { days: FEEDBACK_CONFIG.ttlDays, limit: FEEDBACK_CONFIG.negativeFeedbackLimit, minSimilarity: FEEDBACK_CONFIG.minSimilarity, projectNames }
        );

        // Step 3: Fetch positive feedback (project-scoped, up to 1 item)
        let positiveFeedback: typeof negativeFeedback = [];
        if (projectNames.length > 0) {
          positiveFeedback = await pgSessionClient.getSemanticPositiveFeedback(
            user_input,
            { days: FEEDBACK_CONFIG.ttlDays, limit: FEEDBACK_CONFIG.positiveFeedbackLimit, minSimilarity: FEEDBACK_CONFIG.minSimilarity, projectNames }
          );
        }

        // Step 4: Combine feedback
        const combinedFeedback = [...negativeFeedback, ...positiveFeedback];

        // Step 5: Apply token budget (2:1 ratio enforced in applyTokenBudget)
        const budgetedFeedback = applyTokenBudget(combinedFeedback, MAX_FEEDBACK_TOKENS);

        // Step 6: Map to FeedbackHistoryItem (strip user_email for privacy)
        if (budgetedFeedback.length > 0) {
          feedbackContext = budgetedFeedback.map(fb => ({
            question: fb.question,
            answer: fb.answer.substring(0, 500), // Truncate for prompt size
            feedback_text: fb.feedback_text,
            similarity_score: fb.similarity_score,
            feedback_type: fb.feedback_type,
          }));

          const negCount = feedbackContext.filter(f => f.feedback_type === 'negative').length;
          const posCount = feedbackContext.filter(f => f.feedback_type === 'positive').length;
          console.log(`[Feedback] Injecting ${negCount} negative + ${posCount} positive feedbacks (cross-session, 30 days, Milvus-optimized)`);
        }
      } catch (error) {
        console.error("[Feedback] Error fetching cross-session feedback (non-critical):", error);
      }
    }

    // Track if request completed successfully (prevents memory leak on early disconnect)
    let requestCompleted = false;

    latencyTracker.markWorkflowStart();
    const result = await tracedUserQuesHandler(
      user_input,  // CLEAN: Use original user input (NOT enhanced with feedback)
      model_name as SupportedModel,
      mastraMCPClient,
      msgHist as any,
      allowedTools,
      latencyTracker,  // Pass tracker to handler
      cardContext,  // Pass card contexts (mode="card")
      mode,  // Pass context mode
      classificationResult, // OPTIMIZATION: Pass full classification (hint + projects + metricCategory + isSqlAgent)
      feedbackContext, // NEW: Pass feedback as separate parameter (injected in SYSTEM prompt)
    );
    latencyTracker.markWorkflowEnd();

    // Handle workflow failure BEFORE marking success metrics
    if (!result) {
      latencyTracker.markRequestComplete();
      console.error("=> Workflow failed, result is null");

      let errorResponse = "An error occurred while processing your request. Please try again.";
      if (process.env.APP_ENVIRONMENT === "DEV") {
        errorResponse += `\n\n---\n${latencyTracker.formatForDisplay()}`;
      }

      return ctx.json({
        user_input: user_input,
        conversation_id: conversation_id,
        chat_id: messageId,  // Unique ID for feedback linking
        response: [{ text: errorResponse }],
        is_response_success: false,
      }, 500);
    }

    // Success path - mark all completion metrics
    latencyTracker.markFirstChunkSent();
    latencyTracker.markLastChunkSent();
    latencyTracker.markRequestComplete();
    requestCompleted = true; // Mark request as successfully completed

    let finalanswer = "";
    if (process.env.APP_ENVIRONMENT === "DEV") {
      finalanswer = `${result.finalResponse}\n\n---\n${latencyTracker.formatForDisplay()}`;
    } else {
      finalanswer = result.finalResponse as string;
    }

    // Build response object - conditionally include toolData based on flag
    const responseData: any = {
      user_input: user_input,
      conversation_id: effectiveConversationId,
      chat_id: messageId,  // Unique ID for feedback linking
      response: [
        {
          text: finalanswer,
        },
      ],
      is_response_success: true,
    };

    // MODE: DEFAULT - Include toolData (exclude cardData)
    if (mode === "default" && include_tool_data && result?.toolDataArray) {
      responseData.toolData = result.toolDataArray;
    }

    // MODE: CARD - Include cardData (exclude toolData)
    if (mode === "card" && cardContext && cardContext.length > 0) {
      responseData.cardData = cardContext;
    }

    // Include mode in response ONLY when not default (backwards compatibility)
    if (mode && mode !== "default") {
      responseData.mode = mode;
    }

    const finalResponse = ctx.json(responseData);

    // Determine if we'll cache this response (used for cache_entry_id linking)
    // FIX: Use hasAllToolsSucceeded to prevent caching of tool call errors
    const willCache = requestCompleted && mode !== "card" && validated_session_id && hasAllToolsSucceeded(result?.toolDataArray);

    // Generate cache entry ID BEFORE session save (for feedback → cache invalidation linking)
    // Note: Reusing cacheEntryId variable declared earlier for cache check
    if (willCache) {
      cacheEntryId = uuidv4();
    }

    // Save session for workflow success path (CRITICAL for feedback linking)
    if (validated_session_id && validated_session_id !== "session_test" && user_email) {
      try {
        const { pgSessionClient } = await import("../setup");

        await pgSessionClient.insertSession({
          id: messageId,  // Use pre-generated messageId for feedback linking
          session_id: validated_session_id,
          user_email: user_email,
          conversation_id: effectiveConversationId,
          question: user_input,
          answer: result.finalResponse as string,
          metadata: {
            tools: result.toolDataArray || [],
            cache_entry_id: cacheEntryId,  // Link session to cache entry for feedback invalidation
            cache_hit: false
          },
          session_expire_ts: new Date(Date.now() + 24 * 60 * 60 * 1000)
        });

        console.log(`✅ [Workflow] Session saved with messageId: ${messageId}${cacheEntryId ? `, cacheEntryId: ${cacheEntryId}` : ''}`);
      } catch (error) {
        console.error("❌ [Workflow] Error saving session (non-critical):", error);
      }
    }

    // Only schedule cache write if request completed successfully (prevents memory leak)
    // CRITICAL: Skip caching for mode="card" (card context varies, not cacheable)
    // CRITICAL: Skip caching when no toolData (followup/clarification questions)
    // CRITICAL: Validate session_id exists before cache write
    if (willCache) {
      setTimeout(async () => {
        await addQuestionAnswerToMilvusNPGDB(
          user_input,
          result.finalResponse as string,
          validated_session_id,
          user_email,
          conversation_id || effectiveConversationId,
          result.toolDataArray,
          true,  // addToCache
          cacheEntryId,  // Pass pre-generated ID for session-cache linking
        );
      }, 0);
    } else if (mode === "card") {
      console.log(`[mode=card] Skipping cache write (card context not cacheable)`);
    } else if (!result?.toolDataArray || result.toolDataArray.length === 0) {
      console.log(`Skipping cache write (no toolData - followup/clarification question)`);
    } else if (!validated_session_id) {
      console.warn(`Skipping cache write (no session_id)`);
    }

    return finalResponse;
  },
);


// v1/chat/stream is deprecated — all streaming now goes through v2/chat/stream (SSE)
// 307 preserves POST method and request body; fetch() follows it automatically
agentsApi.post(
  "/chat/stream",
  (ctx) => {
    return ctx.redirect('/v2/chat/stream', 307);
  },
);


export default agentsApi;
