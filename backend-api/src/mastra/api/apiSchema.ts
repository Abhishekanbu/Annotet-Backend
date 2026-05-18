import { z } from "zod/v4";
// BUG FIX: Removed unused import 'APIResponseModelSchema' from "../schema" — it was never used
// in this file and created a circular dependency (schema.ts ↔ apiSchema.ts) causing
// "Cannot access 'ChatHistoryMsgSchema' before initialization" at startup.
import { LatencyTracker } from "../latency";

/**
 * Supported model names.
 */
const SupportedModelSchema = z.enum([
  "gpt-4.1",
  "gpt-4.1-mini",
  "gpt-5.4-mini",
  "gemini-2.5-pro",
  "gemini-2.5-flash",
  "claude-sonnet-4",
]);
export type SupportedModel = z.infer<typeof SupportedModelSchema>;

export const GPTCacheSchema = z.object({
  userQues: z.string(),
});

export const EchoSchema = z.object({
  message: z.string().describe("Message to be echoed back"),
});

// FeedbackHistoryItem type for cross-session feedback context
// Privacy: user_email is NOT included (stripped before LLM injection)
export const FeedbackHistoryItemSchema = z.object({
  question: z.string(),
  answer: z.string(),
  feedback_text: z.string().nullable(),
  similarity_score: z.number(),
  feedback_type: z.enum(['positive', 'negative']),  // Distinguish polarity for separate prompt sections
});

export const AgentRuntimeContextSchema = z.object({
  selectedModel: SupportedModelSchema,
  userTools: z.array(z.string()).nullable(),
  latencyTracker: z
    .custom<LatencyTracker | null>(
      (val) => val === undefined || val === null || val instanceof LatencyTracker,
      { message: "Expected LatencyTracker instance, null, or undefined" }
    )
    .nullable()
    .optional(),
  // Cross-session negative feedback for AI learning (injected as SYSTEM prompt)
  feedbackContext: z.array(FeedbackHistoryItemSchema).nullable().optional(),
});

// Export the inferred type for use in other modules
export type AgentRuntimeContextType = z.infer<typeof AgentRuntimeContextSchema>;

export const AnswerResponseSchema = z.object({
  user_input: z.string(),
  conversation_id: z.string(),
  chat_id: z.string(),
  response: z.array(z.any()),
  toolData: z.array(z.any()).optional(), // Optional array for tables/charts metadata
  cardData: z.array(z.any()).optional().describe("Card contexts (when mode='card')"),
  mode: z.enum(["default", "card"]).optional().describe("Mode used for this response"),
  is_response_success: z.boolean(),
});

// Re-export from schema.ts (canonical location) for backward compat.
// Previously defined here, moved to schema.ts to break circular dependency.
export { ChatHistoryMsgSchema } from "../schema";

export const ChatRequestSchema = z.object({
  user_input: z
    .string()
    .min(1, "User input cannot be empty")
    .describe("User's question or message. Can reference projects (e.g., 'CMDM', 'CPTK'), time periods ('last 7 days'), or ask for specific metrics ('critical bugs', 'P95 latency')."),
  user_email: z
    .string()
    .email()
    .default("test@example.com")
    .describe("User email address. When JWT_ENABLED=true, JWT 'sub' claim overrides this value. Used for session tracking and feedback attribution."),
  session_id: z
    .string()
    .default("session_test")
    .optional()
    .describe("Session identifier (groups messages within a single browser tab/chat window). When JWT_ENABLED=true, JWT 'jti' claim overrides this value. If missing, system generates 'anon-{timestamp}'. Lifetime: 24 hours. Used to retrieve last 3-4 messages for context."),
  // Default "SSO_AnnotetPulse_Admin" provides full access via hardcoded OPA map.
  // Without JWT, unauthenticated clients get full access (same behavior as before).
  user_role: z
    .string()
    .optional()
    .default("SSO_AnnotetPulse_Admin")
    .describe("User role for authorization. Extracted from JWT groups claim, or passed explicitly. Defaults to SSO_AnnotetPulse_Admin (full access)."),
  conversation_id: z
    .string()
    .optional()
    .describe("Conversation thread identifier (may span multiple sessions). Backend auto-generates UUID if not provided. Special values: 'session_test' or 'default_conversation' = bypass mode (no storage/history). Used for threading messages and feedback tracking."),
  model_name: SupportedModelSchema.optional()
    .default("gemini-2.5-flash")
    .describe("LLM model selection: 'gpt-4.1' (best accuracy), 'gpt-4.1-mini' (legacy fast), 'gpt-5.4-mini' (recommended fast OpenAI), 'gemini-2.5-flash' (default, balanced), 'gemini-2.5-pro' (complex queries), 'claude-sonnet-4' (alternative)."),
  include_tool_data: z
    .boolean()
    .optional()
    .default(false)
    .describe("Include raw tool call data (tables/charts) in response. Default false for backward compatibility. When true, response includes 'toolData' array with structured data for frontend rendering."),
  mode: z
    .enum(["default", "card"])
    .optional()
    .default("default")
    .describe("Context mode: 'default' = chat history + tool data (standard), 'card' = chat history + card data (insights context, NO tool data). Use 'card' when querying from dashboard cards for context-aware responses."),
});

export const ReportInputSchema = z.object({
  teamName: z.string().min(1).describe("Name of the team"),
  channelEmail: z
    .string()
    .email()
    .describe("Email of the channel where report will be sent"),
  projectNames: z
    .array(z.string().min(1))
    .min(1, { message: "At least one project name is required" })
    .describe("List of project names to be processed"),
  last_n_days: z.number().min(1).max(365).default(30),
});

export const ReportResponseSchema = z.object({
  status: z.enum(["success", "error"]),
  data: z.any().nullable(),
});

export const SummaryTableSchema = z.object({
  appName: z.string(),
  owner: z.string(),
  functionalGrade: z.string(),
  performanceGrade: z.string(),
  operationalGrade: z.string(),
  codequalityGrade: z.string(),
  securityGrade: z.string(),
});

export const WorstAppSchema = z.object({
  appName: z.string(),
  counts: z.record(z.string(), z.any()),
});

export const SummaryTableResponseSchema = z.object({
  summaryTableData: SummaryTableSchema,
  projectIssueCounts: z.record(z.string(), z.record(z.string(), z.any())),
});

export const DeepDiveSchema = z.object({
  metric: z.string(),
  status: z.string(),
  details: z.string(),
});

export const DeepDiveArrayAndStatusSchema = z.object({
  status: z.string(),
  data: z.array(DeepDiveSchema),
});

// ============================================================================
// SUGGESTIONS API SCHEMAS
// ============================================================================

// Re-export Suggestions API schemas for OpenAPI documentation
export {
  SuggestionsRequestSchema,
  GeneratedQuestionSchema,
  SuggestionsResponseSchema,
  ErrorResponseSchema
} from "./suggestionsApi";
