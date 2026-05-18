import { tool } from "ai";
import { z } from "zod/v4";

// ChatHistoryMsgSchema defined here (canonical location) to break circular dependency:
// schema.ts ↔ apiSchema.ts. Re-exported from apiSchema.ts for backward compat.
export const ChatHistoryMsgSchema = z.object({
  question: z.string(),
  answer: z.string(),
  toolDataArray: z
    .array(z.object({ toolName: z.string(), toolData: z.any() }))
    .nullable()
    .optional()
    .default(null),
});

// 1. Define your reusable classification enum
const QuestionClassificationEnum = z.enum(["direct", "tools", "followup"]);
export const UserQuestionTypeEnum = z.enum(["comparison", "detailed"]);

// Step timing - uses milliseconds (Date.now())
const stepTimes = z.object({
  stepStart: z.number().describe("Start time in milliseconds (Date.now())"),
  stepEnd: z.number().describe("End time in milliseconds (Date.now())"),
});

export const LatencyBreakdownPerStepSchema = z.object({
  questClassify: stepTimes,
  questDecompose: stepTimes,
  toolSelectionAndCall: stepTimes,
  individualResponse: stepTimes,
  finalAnswer: stepTimes,
});

// New detailed latency metrics schema
export const LatencyMetricsSchema = z.object({
  totalLatencyMs: z.number().describe("Total request latency in milliseconds"),
  timeToFirstByteMs: z.number().nullable().describe("Time to first chunk in milliseconds"),
  cacheLatencyMs: z.number().nullable().describe("Cache check duration in milliseconds"),
  workflowLatencyMs: z.number().nullable().describe("Workflow execution duration in milliseconds"),
  streamingDurationMs: z.number().nullable().describe("Streaming duration in milliseconds"),
  setupOverheadMs: z.number().nullable().describe("Setup time between cache and workflow in milliseconds"),
});

export const UserCacheSchema = z.object({
  id: z.string(),
  user_question: z.string(),
  user_answer: z.string(),
  cache_used: z.number().gte(0).lte(1),
  ts_last_used: z.number(),
  ts_epoch_expired: z.number(),
  ts_epoch_created: z.number(),
  dt_last_used: z.string(),
  dt_created: z.string(),
  cache_answer_id_used: z.string().nullable(),
});

// ------- Pre-Classification Hint Enum -------
// Used for optimized history loading, greeting fast-path, and capability fast-path
export const ClassificationHintEnum = z.enum([
  "likely_greeting",
  "likely_capability",  // NEW: "What projects?", "What can you do?"
  "likely_new",
  "likely_followup",
  "unknown"
]).describe("Pre-classification hint from regex/pattern matching (before LLM)");

// ------- Full Classification Result Schema -------
// Complete classification result with all extracted metadata
// Used for centralized classification - computed ONCE, passed through pipeline
// Eliminates redundant calls to extractProjectNamesFromText() and matchesSqlAgent()
export const FullClassificationSchema = z.object({
  hint: ClassificationHintEnum,
  projects: z.array(z.string()).describe("Extracted project names (fuzzy matched to canonical)"),
  isMultiProject: z.boolean().describe("Whether query references 2+ projects"),
  projectCount: z.number().int().describe("Number of projects detected"),
  metricCategory: z.string().nullable().describe("Detected metric category: performance, functional, operational, etc."),
  isSqlAgent: z.boolean().describe("Whether query matches SQL Agent patterns (Datadog/Snyk)"),
  hasIntent: z.boolean().describe("Whether query contains any intent keyword"),
});

export type FullClassificationResult = z.infer<typeof FullClassificationSchema>;

// ------- Feedback Context Schema -------
// Cross-session feedback for AI learning (both positive and negative)
// Privacy: user_email is NOT included (stripped before LLM injection)
export const FeedbackContextItemSchema = z.object({
  question: z.string(),
  answer: z.string(),
  feedback_text: z.string().nullable(),
  similarity_score: z.number(),
  feedback_type: z.enum(['positive', 'negative']),  // Distinguish polarity for separate prompt sections
});

// ------- User Input Question Schema -------
export const WorkflowInputSchema = z.object({
  question: z.string(),
  tools_dict: z.record(z.string(), z.any()).nullable().optional(),
  msgHist: z.array(ChatHistoryMsgSchema).nullable().optional(),
  cardContext: z.array(z.any()).nullable().optional().describe("Card contexts for follow-up questions (when mode='card')"),
  mode: z.enum(["default", "card"]).optional().describe("Context mode: 'default' = chat + tool data, 'card' = chat + card data"),
  // OPTIMIZATION: Pre-classification hint for fast-path and conditional history loading
  classificationHint: ClassificationHintEnum.optional().describe("Pre-classification hint from regex/pattern matching for optimization"),
  // OPTIMIZATION: Full pre-classification result (projects, metricCategory, isSqlAgent) - centralized classification
  classification: FullClassificationSchema.nullable().optional().describe("Full pre-classification result for downstream optimization (avoids redundant calls)"),
  // Cross-session negative feedback for AI learning (injected as SYSTEM prompt, NOT in user query)
  feedbackContext: z.array(FeedbackContextItemSchema).nullable().optional().describe("Cross-session negative feedback for AI learning"),
});

// ------- UserQuestClassSchema Zod Schema -------
export const UserQuestClassSchema = z.object({
  classification: QuestionClassificationEnum,
  applicationNames: z
    .array(z.string())
    .nullable()
    .describe(
      "List of application names mentioned in the user question. Null if none found.",
    ),
});

export const UserQuestClassOutputSchema = z.object({
  classification: QuestionClassificationEnum,
  applicationNames: z
    .array(z.string())
    .nullable()
    .describe(
      "List of application names mentioned in the user question, null if none found",
    ),
  question: z.string(),
  msgHist: z.array(ChatHistoryMsgSchema).nullable().optional(),
  cardContext: z.array(z.any()).nullable().optional().describe("Card contexts for follow-up questions (when mode='card')"),
  mode: z.enum(["default", "card"]).optional().describe("Context mode: 'default' = chat + tool data, 'card' = chat + card data"),
  // COMBINED CLASSIFIER OPTIMIZATION: These fields are populated when useCombinedClassifier is enabled
  // They allow StepUserQuestionIntent to skip its LLM call if already extracted
  questionType: UserQuestionTypeEnum.nullable().optional().describe("Question type (only when combined classifier used and classification='tools')"),
  intents: z.string().nullable().optional().describe("Comma-separated intents, e.g., 'bugs, performance, vulnerabilities' (only when combined classifier used and classification='tools')"),
  // OUT-OF-SCOPE DETECTION (added 2026-01-28 for AI persona guardrails)
  isOutOfScope: z.boolean().optional().default(false).describe("Whether the question is outside the AI's domain"),
  outOfScopeReason: z.string().nullable().optional().describe("Explanation of why the question is out of scope"),
  // PATTERN-BASED BYPASS OPTIMIZATION (added 2026-02-05)
  // When true, downstream steps skip LLM calls and use pre-computed bypass data
  _bypassUsed: z.boolean().optional().describe("Internal flag: true if pattern bypass was used (LLM calls skipped)"),
  _bypassDecision: z.any().optional().describe("Internal: bypass decision data from toolMapping.ts (category, tools, projects)"),
});

// =============================================================================
// COMBINED CLASSIFIER SCHEMA (Optimization: 2 LLM calls → 1 LLM call)
// =============================================================================
// This schema is used when useCombinedClassifier runtime toggle is enabled
// It merges classification + intent extraction into a single LLM response
// =============================================================================
export const CombinedClassifierOutputSchema = z.object({
  classification: QuestionClassificationEnum.describe("Question classification: 'direct', 'tools', or 'followup'"),
  applicationNames: z
    .array(z.string())
    .nullable()
    .describe("List of application names mentioned in the user question. Null if none found."),
  // These are nullable - only populated when classification="tools"
  questionType: UserQuestionTypeEnum.nullable().describe("Question type: 'comparison' or 'detailed'. Only populated when classification='tools', null otherwise."),
  intents: z.string().nullable().describe("Extracted intents as comma-separated string. Example: 'bugs, latency, security'. Only populated when classification='tools', null otherwise."),
  // Out-of-scope detection fields (added 2026-01-28 for AI persona guardrails)
  isOutOfScope: z.boolean().default(false).describe("Whether the question is outside the AI's domain (general knowledge, code help, non-Demo systems)"),
  outOfScopeReason: z.string().nullable().default(null).describe("Explanation of why the question is out of scope. Only populated when isOutOfScope=true."),
});

export const UserQuestTypeClass = z.object({
  questionType: UserQuestionTypeEnum,
});

// ------- QueryAndIntent Zod Schema -------
export const IntentAndQuestionTypeSchema = z.object({
  questionType: UserQuestionTypeEnum,
  intents: z
    .string()
    .describe("Intent of the question. Multiple intents separated by comma. Example: 'bugs, performance, vulnerabilities'"),
});

export const QueryAndIntentSchema = z.object({
  question: z.string(),
  intent: z.string(),
});

export const QueryAndIntentWithTypeSchema = z.object({
  question: z.string(),
  intent: z.string(),
  questionType: z
    .string()
    .describe(
      "Type of the question - direct or comparison same as UserQuestTypeClass",
    ),
});

export const UserSubqueryWithToolsSchema = z.object({
  question: z.string(),
  selectedTools: z.array(z.string()),
});

// ------- IssuesCountNGroup Zod Schema -------
export const IssuesCountNGroupSchema = z.object({
  total_count_dict: z.record(z.string(), z.any()).nullable(),
  project_level_counts: z.record(z.string(), z.any()).nullable(),
});

export const StatusNExplanationSchema = z.object({
  status: z.string(),
  explanation: z.string().describe(
    "2-3 sentences explaining WHY this status. MUST include:\\n" +
    "- Specific numbers (e.g., '5 critical bugs')\\n" +
    "- Threshold comparison (e.g., 'exceeds 3-bug limit')\\n" +
    "- Trend if available (e.g., 'up from 2 last week')"
  ),
  grade: z
    .enum(["A", "B", "C", "D", "E"])
    .nullable()
    .describe("Grade of the status"),
  metric_name: z.string().nullable().describe("Metric name"),
});

// ------- APIResponseModel Zod Schema -------
export const APIResponseModelSchema = z.object({
  status: z.enum(["success", "error"]),
  projectName_fromUser: z.string(),
  projectsData: z.record(z.string(), z.any()).nullable().describe(
    "Project-level data. Format: {projectName: data}\\n" +
    "For tables: {format: 'table', headers: [...], rows: [...]}\\n" +
    "For metrics: {metric_name: value, status: 'green'|'yellow'|'red'}"
  ),
  totalProjectCount: z.number().int(),
  issueCount: IssuesCountNGroupSchema.nullable(),
  failedProjects: z.array(z.string()).nullable(),
  errorMsg: z.string().nullable(),
  statusNExplanation: z.array(StatusNExplanationSchema).nullable(),
});

// ------- ServerResponseModel Zod Schema -------
export const ServerResponseModelSchema = z.object({
  status: z.enum(["success", "error"]),
  data: APIResponseModelSchema.nullable(),
  required_schema: z.record(z.string(), z.any()).nullable(),
  relevant_prompt: z.string().nullable(),
});

export const ToolResponseFromAgentSchema = z.object({
  tool_name: z.string(),
  tool_response: ServerResponseModelSchema,
  tool_call_error: z.boolean().optional(),
  error_message: z.string().optional().describe("Detailed error message when tool_call_error is true"),
});

// ApplicationStatus Zod Schema
export const ApplicationStatusResponseSchema = z.object({
  status_explanation: z
    .string()
    .describe(
      "Explanation of why the application is in a particular status. Do not make any information up.",
    ),
  overview: z
    .string()
    .describe(
      "Plain text bullet points overview - NOT JSON. Example format:\n" +
      "- **Severity breakdown**: Critical: 5, High: 12, Medium: 8\n" +
      "- **Status assessment**: Red - critical vulnerabilities detected\n" +
      "- **Total items**: 25 vulnerabilities across 3 projects"
    ),
  additional_context: z
    .string()
    .describe("Any additional context that might be useful to the user"),
  recommendations: z
    .string()
    .describe(
      "3 prioritized recommendations, EACH ON SEPARATE LINE:\\n" +
      "1. **[HIGH]** [Action]: [Justification with data]\\n" +
      "2. **[MEDIUM]** [Action]: [Justification]\\n" +
      "3. **[LOW/OPTIONAL]** [Action]: [Benefit]\\n" +
      "CRITICAL: Use newline (\\n) between each recommendation. NOT run-on text."
    ),
});

// =============================================================================
// CARD MODE STRUCTURED FORMAT SCHEMA
// Used for analytical follow-up questions when mode="card"
// Enforces Answer/Insights/Recommendations format for card mode follow-ups
// =============================================================================
export const CardModeFollowupResponseSchema = z.object({
  answer: z.string()
    .min(50)
    .max(2000)
    .describe(
      "Direct answer to user's question in 1-3 paragraphs based on card data. " +
      "Must use specific numbers and metrics from CARD_CONTEXT. No hallucination."
    ),

  insights: z.array(z.string())
    .min(2)
    .max(5)
    .describe(
      "Key insights from card data. 2-5 factual bullet points highlighting patterns, " +
      "trends, or notable findings. Each must reference actual card metrics."
    ),

  recommendations: z.array(z.string())
    .min(2)
    .max(5)
    .describe(
      "Actionable recommendations. 2-5 specific next steps based on insights. " +
      "Must be implementable - avoid generic advice like 'monitor performance'."
    ),

  dataSource: z.string()
    .optional()
    .describe(
      "Card ID(s) used for analysis (debugging/transparency). Optional."
    )
});

export const WorkflowResponseSchema = z.object({
  finalResponse: z.string().describe(
    "Final response to user in markdown format with proper line breaks.\\n" +
    "Structure: Status summary → Key metrics → Recommendations\\n" +
    "- Use **bold** for section headers\\n" +
    "- Each bullet point on its own line (use \\n)\\n" +
    "- Max 1200 words, prefer concise over verbose"
  ),
  latencyRecod: LatencyBreakdownPerStepSchema,
  userQuesType: UserQuestionTypeEnum.optional().default("detailed"),
  toolDataArray: z
    .array(z.object({
      toolName: z.string().describe("MCP tool name that was called"),
      toolData: z.any().describe("Tool response data - structure varies by tool. May be null on error.")
    }))
    .nullable()
    .optional()
    .default(null),
  chartData: z.any().nullable().optional().default(null),  // Chart.js compatible format for UI
});

// ------- AllGraphState Zod Schema -------
export const AllGraphStateSchema = z.object({
  //tools_dict: z.record(),
  user_ques_decomposed: z.array(z.string()).nullable(),
  message_hist: z.string().nullable(),
  individual_responses: z.array(z.string()).nullable(),
  all_tool_responses: z
    .array(z.tuple([ServerResponseModelSchema, z.string()]))
    .optional()
    .nullable(),
  final_answer: z.string().nullable(),
});

export const TableDataSchema = z.object({
  format: z.literal("table"),
  headers: z.array(z.string()),
  rows: z.array(z.record(z.string(), z.any())),
});

// Chart data schema (transformed from table data)
export const ChartDataSchema = z.object({
  format: z.literal("chart"),
  chartType: z.enum(["bar", "pie"]),  // Supported chart types
  labels: z.array(z.string()),   // Y-axis labels (e.g., app names)
  values: z.array(z.number()),   // X-axis values (e.g., latencies)
  valueColumn: z.string(),       // Which column was used for values
  labelColumn: z.string(),       // Which column was used for labels
});
