import { Hono } from "hono";
import { validator as zValidator, resolver, describeRoute } from "hono-openapi";
import { z } from "zod/v4";
import { createRequestLogger } from "../middleware/requestLogger";
import { extractJWTUser } from "./middleware/jwtAuth";
import { applyJWTOverride } from "./middleware/jwtHelpers";
import { getPostgresSessionClient } from "../databases/PostgresSessionClient";
import type { SingleUserSession } from "../databases/PostgresSessionClient";
import { parseStructuredAnswer } from "../utils/structuredAnswerParser";

// ============================================================================
// REQUEST/RESPONSE SCHEMAS
// ============================================================================

/**
 * Request schema for /v1/conversations/list
 *
 * Two modes based on parameters:
 * - LIST MODE: No conversation_id → Returns lightweight list (IDs + names only)
 * - DETAIL MODE: With conversation_id → Returns full message history
 */
export const ConversationListRequestSchema = z.object({
  user_email: z
    .string()
    .email()
    .default("test@example.com")
    .optional()
    .describe("User email address. JWT 'sub' claim overrides this if JWT is enabled. Required if JWT not provided."),
  conversation_id: z
    .string()
    .optional()
    .describe("Optional: If provided, returns DETAIL mode (full message history for this conversation). If omitted, returns LIST mode (lightweight list of all conversations)."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .default(20)
    .describe("Maximum items to return. In LIST mode: max conversations (default: 20, max: 200). In DETAIL mode: max messages (default: 20, max: 100)."),
  cursor: z
    .string()
    .optional()
    .describe("Cursor for pagination (LIST mode only). Base64-encoded timestamp from previous response's next_cursor."),
  include_metadata: z
    .boolean()
    .default(false)
    .describe("Include full card metadata (metrics, dataframe, charts) in response. Default: false for lighter responses."),
});

export type ConversationListRequest = z.infer<typeof ConversationListRequestSchema>;

/**
 * Chat answer structure
 */
const ChatAnswerSchema = z.object({
  answer: z.string(),
  tools_used: z.array(z.string()),
  cache_hit: z.boolean(),
  cache_entry_id: z.string().optional(),
  projects: z.array(z.string()).optional(),
  time_period: z.string().optional(),
});

/**
 * Card answer structure
 * UI FORMAT: ui_blocks contains the FULL array of renderable UI blocks directly
 */
const CardAnswerSchema = z.object({
  card_id: z.string(),
  card_type: z.string(),
  project_name: z.string(),
  time_period: z.union([z.number(), z.string()]),
  generated_at: z.string(),
  // Optional metadata fields (only included if include_metadata=true)
  metrics: z.record(z.string(), z.any()).optional(),
  dataframe_rows: z.number().optional(),
  chart_type: z.string().nullable().optional(),
  // UI FORMAT: ui_blocks is the FULL array of renderable blocks (Application Info, Metrics, Charts, etc.)
  ui_blocks: z.array(z.any()).optional().describe("Full array of UI blocks for direct rendering"),
});

/**
 * Message response structure (DETAIL mode only)
 * UI FORMAT: card_answer is a SINGLE object (not array) - first/primary card for this message
 */
const MessageResponseSchema = z.object({
  message_id: z.string(),
  question: z.string(),
  timestamp: z.string(),
  feedback_score: z.union([z.literal(-1), z.literal(0), z.literal(1)]),
  chat_answer: ChatAnswerSchema.nullable(),
  // UI FORMAT: Single card object (not array) with full ui_blocks for direct rendering
  card_answer: CardAnswerSchema.nullable().optional(),
  // Parsed 3-section structured answer (Executive Summary, Breakdown, Key Findings)
  // Re-parsed on-the-fly from answer text. null if answer doesn't match structured format (≥90% coverage).
  structured_answer: z.any().nullable().optional(),
});

/**
 * Lightweight conversation item (LIST mode)
 * No messages - just metadata for sidebar display
 */
const ConversationListItemSchema = z.object({
  conversation_id: z.string(),
  name: z.string().describe("Display name derived from first user message in conversation"),
  message_count: z.number(),
  first_activity: z.string(),
  last_activity: z.string(),
});

/**
 * Full conversation with messages (DETAIL mode)
 * UI FORMAT: No separate cards array - card_answer is embedded in each message
 */
const ConversationDetailSchema = z.object({
  conversation_id: z.string(),
  name: z.string().describe("Display name derived from first user message in conversation"),
  message_count: z.number(),
  first_activity: z.string(),
  last_activity: z.string(),
  messages: z.array(MessageResponseSchema),
  // UI FORMAT: Cards are now embedded as card_answer in each message, no separate array needed
});

/**
 * Response schema for LIST mode
 */
export const ConversationListModeResponseSchema = z.object({
  status: z.enum(["success", "error"]),
  mode: z.literal("list"),
  user_email: z.string().optional(),
  total_conversations: z.number().optional(),
  conversations: z.array(ConversationListItemSchema).optional(),
  next_cursor: z.string().nullable().optional().describe("Cursor for next page (base64 encoded). Null if no more results."),
  has_more: z.boolean().optional().describe("True if there are more conversations to load."),
  error: z.string().optional(),
  timestamp: z.string(),
});

/**
 * Response schema for DETAIL mode
 */
export const ConversationDetailModeResponseSchema = z.object({
  status: z.enum(["success", "error"]),
  mode: z.literal("detail"),
  user_email: z.string().optional(),
  conversation: ConversationDetailSchema.optional(),
  error: z.string().optional(),
  timestamp: z.string(),
});

export type ConversationListModeResponse = z.infer<typeof ConversationListModeResponseSchema>;
export type ConversationDetailModeResponse = z.infer<typeof ConversationDetailModeResponseSchema>;

// ============================================================================
// TRANSFORMER FUNCTIONS
// ============================================================================

/**
 * Extract chat answer from session
 * Parses the `answer` column + metadata for chat response data
 */
function extractChatAnswer(session: SingleUserSession): z.infer<typeof ChatAnswerSchema> | null {
  // Return null if no chat answer
  if (!session.answer || session.answer.trim() === '') {
    return null;
  }

  // Extract metadata fields with backward compatibility
  const metadata = session.metadata || {};
  const tools_used = (metadata.tools || []).map((t: any) => t.toolName || 'unknown');
  const cache_hit = metadata.cache_hit || false;
  const cache_entry_id = metadata.cache_entry_id || undefined;

  // Handle backward compat for projects/time_period (may be missing in old sessions)
  const projects = metadata.projects || metadata.project_names || [];
  const time_period = metadata.time_period || "NA";

  return {
    answer: session.answer,
    tools_used,
    cache_hit,
    cache_entry_id,
    projects,
    time_period
  };
}

/**
 * Extract card answer from session (UI FORMAT: single object, not array)
 * Returns the FIRST/PRIMARY card with full ui_blocks array for direct rendering
 */
function extractCardAnswer(
  session: SingleUserSession,
  includeMetadata: boolean
): z.infer<typeof CardAnswerSchema> | null {
  // Handle missing metadata.cards (old sessions or non-card responses)
  const cards = session.metadata?.cards || [];

  if (!Array.isArray(cards) || cards.length === 0) {
    return null;
  }

  // UI FORMAT: Return only the first/primary card
  const card = cards[0];
  if (!card) return null;

  const baseCard = {
    card_id: card.cardId,
    card_type: card.cardType,
    project_name: card.projectName,
    time_period: card.timePeriod,
    generated_at: card.generatedAt
  };

  // UI FORMAT: ui_blocks is the FULL array of renderable blocks
  // Priority: 1) Explicit uiBlocks field (set on cache-miss saves)
  //           2) rawResponse.data if it's an array of UI blocks (set on cache-hit saves)
  //           3) rawData.data fallback
  //           4) uiCard wrapped as single-element array
  // NOTE: On cache-miss, rawResponse.data contains RAW metrics (not UI blocks).
  //       The actual UI blocks are stored in rawResponse.uiBlocks.
  //       On cache-hit, rawResponse.data IS the UI blocks array.
  const rawResp = card.rawData?.rawResponse;
  const uiBlocksArray =
    // 1) Explicit uiBlocks field (always correct when present)
    (Array.isArray(rawResp?.uiBlocks) ? rawResp.uiBlocks : null) ||
    // 2) rawResponse.data only if it's an array (cache-hit path where data = uiBlocks)
    (Array.isArray(rawResp?.data) ? rawResp.data : null) ||
    // 3) rawData.data fallback
    (Array.isArray(card.rawData?.data) ? card.rawData.data : null) ||
    // 4) uiCard wrapped as single-element array
    (card.uiCard ? [card.uiCard] : []);

  // Always include ui_blocks (full block array for direct rendering)
  // Include additional metadata only if requested
  if (includeMetadata) {
    return {
      ...baseCard,
      metrics: card.rawData?.metrics || {},
      dataframe_rows: card.rawData?.dataframe?.length || 0,
      chart_type: card.rawData?.chartData?.chartType || null,
      ui_blocks: Array.isArray(uiBlocksArray) ? uiBlocksArray : []
    };
  }

  // Even without full metadata, include ui_blocks for rendering
  return {
    ...baseCard,
    ui_blocks: Array.isArray(uiBlocksArray) ? uiBlocksArray : []
  };
}

/**
 * Transform session to API response format
 * Combines chat + card extraction with dual-location feedback handling
 */
function transformSessionToAPIResponse(
  session: SingleUserSession,
  includeMetadata: boolean
): z.infer<typeof MessageResponseSchema> {
  // Dual-location feedback check (column OR metadata.feedback)
  // Priority: metadata.feedback first (PostgresSessionClient.ts:142-146)
  let feedbackScore: -1 | 0 | 1 = 0;
  if (session.metadata?.feedback?.feedback_score !== undefined) {
    feedbackScore = session.metadata.feedback.feedback_score;
  } else if (session.feedback !== undefined && session.feedback !== null) {
    // Handle DatabaseFeedback type (from PostgresSessionClient)
    const feedback = session.feedback as any;
    feedbackScore = feedback?.feedback_score ?? (typeof feedback === 'number' ? feedback : 0);
  }

  // Re-parse structured answer from raw text on-the-fly (~5-15ms per message)
  // parseStructuredAnswer returns null if <90% coverage → client uses chat_answer.answer as fallback
  const structured_answer = session.answer
    ? parseStructuredAnswer(session.answer)
    : null;

  return {
    message_id: session.id,
    question: session.question,
    timestamp: session.created_at?.toISOString() || new Date().toISOString(),
    feedback_score: feedbackScore,
    chat_answer: extractChatAnswer(session),
    // UI FORMAT: Single card object (not array) with full ui_blocks
    card_answer: extractCardAnswer(session, includeMetadata),
    structured_answer,
  };
}

/**
 * Extract conversation name from messages
 * Used for DETAIL mode when we need to derive name from fetched messages
 */
function extractConversationName(messages: SingleUserSession[]): string {
  if (!messages || messages.length === 0) {
    return 'Unknown conversation';
  }

  // Iterate from oldest to newest (reverse order since messages are DESC)
  for (let i = messages.length - 1; i >= 0; i--) {
    const question = messages[i]?.question || '';

    // Skip card generation placeholders
    if (question.startsWith('Card generation:')) continue;

    // Skip empty/short questions
    if (question.trim().length < 3) continue;

    // Found real question - use as name (truncate to 100 chars)
    return question.length > 100 ? question.substring(0, 97) + '...' : question;
  }

  // Fallback: Check for card metadata
  const firstCard = messages[0]?.metadata?.cards?.[0];
  if (firstCard) {
    return `${firstCard.cardType || 'Card'} metrics for ${firstCard.projectName || 'project'}`;
  }

  // Ultimate fallback: conversation_id
  return messages[0]?.conversation_id || 'Unknown conversation';
}

// ============================================================================
// API ROUTES
// ============================================================================

const conversationsApi = new Hono();

/**
 * POST /v1/conversations/list
 *
 * Two-phase conversation API:
 * - LIST MODE (no conversation_id): Lightweight list with IDs + names only
 * - DETAIL MODE (with conversation_id): Full message history for one conversation
 */
conversationsApi.post(
  "/list",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Conversations"],
    summary: "List conversations or get conversation detail",
    description: `
**Two-phase conversation API for optimal frontend loading.**

## Modes

### LIST MODE (Default)
When \`conversation_id\` is NOT provided, returns a lightweight list of all conversations.
- Fast response (~30-50ms)
- Returns only: conversation_id, name, message_count, timestamps
- Supports cursor-based pagination
- Perfect for sidebar/list UI

### DETAIL MODE
When \`conversation_id\` IS provided, returns full history for that conversation.
- Returns complete message history
- Includes chat answers, card answers, feedback scores
- Use for displaying conversation content

## Features
- JWT authentication support (optional, controlled by JWT_ENABLED env var)
- Cursor-based pagination for LIST mode (\`cursor\` + \`next_cursor\` + \`has_more\`)
- Intelligent conversation naming (first real question, card-based fallback)
- Filters out bypass mode conversations ('session_test', 'default_conversation')
- Filters out expired sessions (24hr TTL)

## Examples

**LIST MODE (Initial Load):**
\`\`\`json
{
  "user_email": "user@example.com",
  "limit": 20
}
\`\`\`

**LIST MODE (Pagination):**
\`\`\`json
{
  "user_email": "user@example.com",
  "limit": 20,
  "cursor": "MjAyNi0wMS0xNFQxMDowMDowMFo="
}
\`\`\`

**DETAIL MODE:**
\`\`\`json
{
  "user_email": "user@example.com",
  "conversation_id": "conv-uuid-001",
  "limit": 50
}
\`\`\`
    `,
    responses: {
      200: {
        description: "Success - Returns list of conversations (LIST mode) or conversation detail (DETAIL mode)",
        content: {
          "application/json": {
            schema: { type: "object" },
          },
        },
      },
      400: {
        description: "Bad Request - Missing or invalid user_email",
      },
      404: {
        description: "Not Found - Conversation not found (DETAIL mode only)",
      },
      500: {
        description: "Internal Server Error",
      },
    },
  }),
  zValidator("json", ConversationListRequestSchema),
  async (ctx) => {
    try {
      // Parse and validate request body
      const bodyData = ctx.req.valid("json");
      const {
        conversation_id,
        limit = 20,
        cursor,
        include_metadata = false
      } = bodyData;

      // Apply JWT override (if JWT_ENABLED=true, JWT 'sub' overrides body user_email)
      const jwtResult = applyJWTOverride(ctx, bodyData, "/v1/conversations/list");
      const user_email = jwtResult?.user_email;

      // Validate user_email (required after JWT override)
      if (!user_email || user_email.trim() === '') {
        console.error("[conversationsApi] user_email is required (either from body or JWT)");
        return ctx.json({
          status: "error",
          mode: conversation_id ? "detail" : "list",
          error: "user_email is required",
          timestamp: new Date().toISOString()
        }, 400);
      }

      // Get PostgreSQL client
      const pgSessionClient = getPostgresSessionClient();

      // ═══════════════════════════════════════════════════════════════════
      // DETAIL MODE: Fetch full history for one conversation
      // ═══════════════════════════════════════════════════════════════════
      if (conversation_id) {
        console.log(`[conversationsApi] DETAIL MODE: Fetching conversation ${conversation_id} for user: ${user_email}`);

        // Use existing getConversations method
        const messages = await pgSessionClient.getConversations(
          user_email,
          conversation_id,
          limit
        );

        if (!messages || messages.length === 0) {
          console.warn(`[conversationsApi] Conversation not found: ${conversation_id}`);
          return ctx.json({
            status: "error",
            mode: "detail",
            error: "Conversation not found",
            timestamp: new Date().toISOString()
          }, 404);
        }

        // Extract conversation name from messages
        const name = extractConversationName(messages);

        // Calculate timestamps
        const firstActivity = messages[messages.length - 1]?.created_at;
        const lastActivity = messages[0]?.created_at;

        console.log(`[conversationsApi] DETAIL MODE: Returning ${messages.length} messages for conversation: ${conversation_id}`);

        // UI FORMAT: Cards are embedded as card_answer in each message (no separate cards array)
        return ctx.json({
          status: "success",
          mode: "detail",
          user_email,
          conversation: {
            conversation_id,
            name,
            message_count: messages.length,
            first_activity: firstActivity?.toISOString() || new Date().toISOString(),
            last_activity: lastActivity?.toISOString() || new Date().toISOString(),
            messages: messages.map(msg => transformSessionToAPIResponse(msg, include_metadata))
          },
          timestamp: new Date().toISOString()
        }, 200);
      }

      // ═══════════════════════════════════════════════════════════════════
      // LIST MODE: Fetch lightweight list with cursor pagination
      // ═══════════════════════════════════════════════════════════════════
      console.log(`[conversationsApi] LIST MODE: Fetching conversations for user: ${user_email}, limit: ${limit}, cursor: ${cursor ? 'provided' : 'none'}`);

      const result = await pgSessionClient.getConversationListLightweight(
        user_email,
        limit,
        cursor
      );

      if (!result) {
        console.error("[conversationsApi] Failed to fetch conversations (null result)");
        return ctx.json({
          status: "error",
          mode: "list",
          error: "Failed to fetch conversations",
          timestamp: new Date().toISOString()
        }, 500);
      }

      // Transform to API response format
      const apiConversations = result.conversations.map(conv => ({
        conversation_id: conv.conversation_id,
        name: conv.name,
        message_count: conv.message_count,
        first_activity: conv.first_activity instanceof Date
          ? conv.first_activity.toISOString()
          : String(conv.first_activity),
        last_activity: conv.last_activity instanceof Date
          ? conv.last_activity.toISOString()
          : String(conv.last_activity),
      }));

      console.log(`[conversationsApi] LIST MODE: Returning ${apiConversations.length} conversations, has_more: ${result.has_more}`);

      return ctx.json({
        status: "success",
        mode: "list",
        user_email,
        total_conversations: apiConversations.length,
        conversations: apiConversations,
        next_cursor: result.next_cursor,
        has_more: result.has_more,
        timestamp: new Date().toISOString()
      }, 200);

    } catch (error) {
      const err = error as any;
      console.error("[conversationsApi] Error:", {
        error: err?.message?.substring(0, 200),
        type: err?.constructor?.name,
        stack: err?.stack?.substring(0, 500)
      });

      return ctx.json({
        status: "error",
        mode: "list",
        error: err?.message || "Internal server error",
        timestamp: new Date().toISOString()
      }, 500);
    }
  }
);

export default conversationsApi;
