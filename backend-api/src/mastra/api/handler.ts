import { WorkflowBuilder } from "../workflow/workflow";
import { WorkflowInputSchema, WorkflowResponseSchema } from "../schema";
import { ChatHistoryMsgSchema } from "./apiSchema";
import { z } from "zod/v4";
import { MastraMCPClient } from "../MastraMCPClient";
import {
  dd_llmobs,
  milvusCache,
  pgSessionClient,
  pgUserRoleClient,
} from "../setup";
import {
  ServerResponseModelSchema,
  APIResponseModelSchema,
  LatencyBreakdownPerStepSchema,
} from "../schema";
import { AgentRuntimeContextSchema, type AgentRuntimeContextType } from "./apiSchema";
import type { SupportedModel } from "./apiSchema";
import { RuntimeContext } from "@mastra/core/runtime-context";
import { v4 as uuidv4 } from "uuid";
import { LatencyTracker } from "../latency";
import { MAX_CHAT_HISTORY_TURNS } from "../types/cardContext"; // OPTIMIZATION: Unified context limit
import type { ClassificationResult } from "../utils/preClassifier"; // Pre-classification result type

type LatencyBreakdownPerStep = z.infer<typeof LatencyBreakdownPerStepSchema>;
//export type UserSelectedModel = {
//  selectedModel: SupportedModel;
//};
type ChatHistoryMsgType = z.infer<typeof ChatHistoryMsgSchema>;

/**
 * Cross-session feedback context for AI learning
 * Passed to workflow SYSTEM prompt, NOT mixed into user query
 *
 * Privacy: user_email is stripped before passing to LLM
 * @see getSemanticNegativeFeedback() - Retrieves negative feedback (global)
 * @see getSemanticPositiveFeedback() - Retrieves positive feedback (project-scoped)
 */
export interface FeedbackHistoryItem {
  question: string;
  answer: string;
  feedback_text: string | null;
  similarity_score: number;
  feedback_type: 'positive' | 'negative';  // Distinguish polarity for separate prompt sections
}

export const UserQuesHandler = async (
  userInput: string,
  modelName: SupportedModel,
  mcp: MastraMCPClient,
  chatHist: ChatHistoryMsgType[] | null,
  userTools: string[] | null,
  externalLatencyTracker?: LatencyTracker, // Optional: use external tracker if provided
  cardContext?: any[] | null, // Card contexts for follow-up questions (mode="card")
  mode?: "default" | "card", // Context mode
  classification?: ClassificationResult | null, // OPTIMIZATION: Full pre-classification result (hint + projects + metricCategory + isSqlAgent)
  feedbackContext?: FeedbackHistoryItem[] | null, // Cross-session negative feedback for AI learning
): Promise<Record<string, any> | null> => {
  // Use external tracker if provided, otherwise create new one
  const latencyTracker = externalLatencyTracker || new LatencyTracker();
  if (!externalLatencyTracker) {
    latencyTracker.markRequestReceived();
  }

  // Define a workflow using the WorkflowBuilder
  const mcpClient = await mcp.getClient(); // Ensure the client is connected

  const newWorkflow = new WorkflowBuilder({
    id: "testWorkflow",
    description: "Test workflow",
    inputSchema: WorkflowInputSchema,
    outputSchema: WorkflowResponseSchema,
    toolsDict: mcp.tool_dict_simple,
    toolsDictDetailed: mcp.tool_dict_detailed,
    mcpClient: mcpClient,
  });

  const testWorkflowBuilder = newWorkflow.getWorkflow();

  const run = await testWorkflowBuilder.createRunAsync();
  const runtimeContext = new RuntimeContext<AgentRuntimeContextType>();
  runtimeContext.set("selectedModel", modelName);
  runtimeContext.set("userTools", userTools);
  runtimeContext.set("latencyTracker", latencyTracker);
  runtimeContext.set("feedbackContext", feedbackContext || null); // Cross-session negative feedback for AI learning

  // Only mark workflow start if we created the tracker (not passed from outside)
  if (!externalLatencyTracker) {
    latencyTracker.markWorkflowStart();
  }

  const result = await run.start({
    inputData: {
      question: userInput,
      msgHist: chatHist,
      cardContext: cardContext || null,
      mode: mode || "default",
      classificationHint: classification?.hint, // OPTIMIZATION: Pass hint to workflow for fast-path
      classification: classification || null, // OPTIMIZATION: Full pre-classification result for downstream use
      feedbackContext: feedbackContext || null, // Cross-session negative feedback for AI learning
    },
    runtimeContext: runtimeContext,
  });

  //console.log("Result breakdown: \n", result);

  if (result.status === "success") {
    // Mark workflow complete and get metrics (only if we own the tracker)
    if (!externalLatencyTracker) {
      latencyTracker.markRequestComplete();
    }
    const metrics = latencyTracker.getMetrics();

    console.log("Final Response:");
    console.log(result.result.finalResponse);
    console.log("-------------------------------");
    console.log("Latency Metrics:", JSON.stringify(metrics));
    console.log("Step Breakdown:", JSON.stringify(latencyTracker.getStepBreakdownLegacy()));
    console.log("-------------------------------");
    console.log("Length of tooldata: ", result.result.toolDataArray?.length);
    console.log("-------------------------------");

    if (process.env.APP_ENVIRONMENT === "DEV") {
      // Use the tracker's step breakdown for accurate per-step latencies
      const stepBreakdown = latencyTracker.getStepBreakdownLegacy();
      const latencies: Record<string, number> = {};

      for (const [stepName, times] of Object.entries(stepBreakdown)) {
        // Convert milliseconds to seconds for display
        latencies[stepName] = (times.stepEnd - times.stepStart) / 1000;
      }

      return {
        finalResponse: result.result.finalResponse,
        latencyRecod: latencies,
        latencyMetrics: metrics, // Include detailed metrics
        toolDataArray: result.result.toolDataArray,
      };
    } else {
      return {
        finalResponse: result.result.finalResponse,
        latencyRecod: null,
        toolDataArray: result.result.toolDataArray,
      };
    }
  }

  // Track completion even on failure for error analysis
  if (!externalLatencyTracker) {
    latencyTracker.markRequestComplete();
  }
  console.error("=> Workflow failed with status:", result.status);
  return null;
};

// Wrap the function to trace it
export const tracedUserQuesHandler = dd_llmobs.wrap(
  { kind: "workflow", name: "chatEndpoint" },
  UserQuesHandler,
);

export const UserQuesHandlerStreaming = async (
  userInput: string,
  modelName: string,
  mcp: MastraMCPClient,
  chatHist?: ChatHistoryMsgType[] | null,
  cardContext?: any[] | null,
  mode?: "default" | "card",
  feedbackContext?: FeedbackHistoryItem[] | null, // Cross-session negative feedback for AI learning
) => {
  // Define a workflow using the WorkflowBuilder
  const mcpClient = await mcp.getClient();

  const newWorkflow = new WorkflowBuilder({
    id: "testWorkflow",
    description: "Test workflow",
    inputSchema: WorkflowInputSchema,
    outputSchema: z.object({
      finalResponse: z.string(),
      latencyRecod: LatencyBreakdownPerStepSchema,
      userQuesType: z.string()
    }),
    toolsDict: mcp.tool_dict_simple,
    toolsDictDetailed: mcp.tool_dict_detailed,
    mcpClient: mcpClient,
  });

  const testWorkflowBuilder = newWorkflow.getWorkflow();

  return await testWorkflowBuilder.createRunAsync();
};

// Deduplication lock for cache writes (prevents race conditions from simultaneous requests)
// Includes timestamp for TTL-based cleanup of hung operations (defensive measure)
export const pendingCacheWrites = new Map<string, { promise: Promise<void>; timestamp: number }>();
const CACHE_WRITE_TTL_MS = 120000; // 2 minute TTL (covers slow DB operations)
const MAX_PENDING_WRITES = 10000;  // Safety limit to prevent unbounded growth
const CLEANUP_INTERVAL_MS = 60000; // Cleanup every 1 minute (not 5 minutes)

// Export metrics for monitoring
export const cacheWriteMetrics = {
  totalWrites: 0,
  totalSkipped: 0,
  totalFailed: 0,
  forceCleanups: 0, // ✅ DEPRECATED: No longer using destructive force-cleanup (always 0)
  lastCleanupTime: Date.now(),
  lastCleanupCount: 0,
};

/**
 * Cleanup stale cache writes from pendingCacheWrites Map
 * @returns Number of entries deleted
 */
function cleanupStaleCacheWrites(): number {
  const now = Date.now();
  let deletedCount = 0;

  for (const [key, entry] of pendingCacheWrites) {
    if (now - entry.timestamp > CACHE_WRITE_TTL_MS) {
      pendingCacheWrites.delete(key);
      deletedCount++;
    }
  }

  if (deletedCount > 0) {
    console.warn(`[CacheWrite] Cleaned up ${deletedCount} stale entries`);
  }

  // Update metrics
  cacheWriteMetrics.lastCleanupTime = now;
  cacheWriteMetrics.lastCleanupCount = deletedCount;

  return deletedCount;
}

// ============================================================================
// FIX LEAK #1: Interval Lifecycle Management
// ============================================================================
// Prevent duplicate intervals on hot-reload (development)
let cleanupInterval: NodeJS.Timeout | null = null;
let monitorInterval: NodeJS.Timeout | null = null;
let intervalsStarted = false;

/**
 * Export cleanup function for graceful shutdown and testing
 * ✅ FIX: Allows external modules to stop intervals
 */
export function cleanupCacheIntervals(): void {
  if (cleanupInterval) {
    clearInterval(cleanupInterval);
    cleanupInterval = null;
  }
  if (monitorInterval) {
    clearInterval(monitorInterval);
    monitorInterval = null;
  }
  intervalsStarted = false;
  console.log("[CacheWrite] Cleanup intervals stopped");
}

/**
 * Start cache cleanup intervals (idempotent - safe to call multiple times)
 * ✅ FIX: Guard prevents duplicate intervals on hot-reload
 */
function startCacheCleanupIntervals(): void {
  if (intervalsStarted) {
    console.log("[CacheWrite] Intervals already running, skipping duplicate start");
    return;
  }
  intervalsStarted = true;

  cleanupInterval = setInterval(() => {
    cleanupStaleCacheWrites();

    // Warn if approaching capacity (80% threshold)
    // ✅ FIX: No longer force-delete (preserve queue integrity)
    if (pendingCacheWrites.size > MAX_PENDING_WRITES * 0.8) {
      console.warn(
        `[CacheWrite] WARNING: Approaching capacity (${pendingCacheWrites.size} / ${MAX_PENDING_WRITES}). ` +
        `New cache writes may be rejected soon.`
      );
    }
  }, CLEANUP_INTERVAL_MS);

  // Monitor Map size every minute
  monitorInterval = setInterval(() => {
    const size = pendingCacheWrites.size;

    if (size > 1000) {
      console.warn(
        `[CacheWrite] Map size: ${size} / ${MAX_PENDING_WRITES} ` +
        `(${((size / MAX_PENDING_WRITES) * 100).toFixed(1)}%)`
      );
    }
  }, CLEANUP_INTERVAL_MS);

  console.log("[CacheWrite] Cleanup intervals started");
}

// Start intervals at module initialization
startCacheCleanupIntervals();

// Cleanup intervals on process exit
process.on('SIGINT', () => {
  cleanupCacheIntervals();
});

process.on('SIGTERM', () => {
  cleanupCacheIntervals();
});

/**
 * Checks if any tool in the toolDataArray has errors or indicates no valid data.
 * Returns true if ALL tools succeeded with actual data (safe to cache), false if ANY tool failed or has no data.
 *
 * Error/NoData indicators:
 * - toolData is null or undefined
 * - individualResponse contains "error" (case-insensitive)
 * - individualResponse contains "no valid" (e.g., "No valid project name mapping")
 * - individualResponse contains "not found" (e.g., "mapping not found")
 * - status === "error" in tool response
 * - toolData.status === "error"
 *
 * @param toolDataArray - Array of tool results from workflow
 * @returns true if all tools succeeded with valid data, false if any tool failed/has no data or array is empty
 */
export function hasAllToolsSucceeded(toolDataArray: any[] | null | undefined): boolean {
  if (!toolDataArray || toolDataArray.length === 0) {
    return false; // No tools = nothing to cache
  }

  // Patterns that indicate failure or no valid data (should not be cached)
  const failurePatterns = [
    'error',
    'no valid',
    'not found',
    'no mapping',
    'no project',
    'failed',
    'unable to',
    'could not',
    'cannot find'
  ];

  return toolDataArray.every(tool => {
    // Check 1: toolData should not be null
    if (tool.toolData === null || tool.toolData === undefined) {
      console.log(`[Cache Skip] Tool "${tool.toolName}" has null toolData`);
      return false;
    }

    // Check 2: individualResponse should not contain failure patterns
    if (tool.individualResponse && typeof tool.individualResponse === 'string') {
      const responseLower = tool.individualResponse.toLowerCase();
      for (const pattern of failurePatterns) {
        if (responseLower.includes(pattern)) {
          console.log(`[Cache Skip] Tool "${tool.toolName}" has "${pattern}" in response`);
          return false;
        }
      }
    }

    // Check 3: If toolData has status, it should not be "error"
    if (tool.toolData?.status === 'error') {
      // Enhanced logging: Include error category for monitoring
      const errorMsg = tool.toolData?.errorMsg || tool.toolData?.data?.errorMsg || 'Unknown error';
      const errorCategory = errorMsg.toLowerCase().includes('not configured') ? 'SERVICE_NOT_CONFIGURED'
        : errorMsg.toLowerCase().includes('not found') ? 'PROJECT_NOT_FOUND'
        : errorMsg.toLowerCase().includes('validation') ? 'VALIDATION_ERROR'
        : errorMsg.toLowerCase().includes('timeout') ? 'TIMEOUT'
        : 'API_ERROR';

      console.log(`[Cache Skip] Tool "${tool.toolName}" has status=error, category=${errorCategory}, msg="${errorMsg.substring(0, 100)}"`);
      return false;
    }

    // Check 4: If toolData has data.status, check it too (nested response structure)
    if (tool.toolData?.data?.status === 'error') {
      console.log(`[Cache Skip] Tool "${tool.toolName}" has data.status=error`);
      return false;
    }

    return true;
  });
}

/**
 * Adds a question and answer to the Milvus and PostgreSQL databases.
 * Uses deduplication lock to prevent duplicate cache entries from concurrent requests.
 * @param user_question The user's question.
 * @param user_answer The user's answer.
 * @param session_id The session ID.
 * @param user_email The user's email.
 * @param conversation_id The conversation ID.
 * @param toolData The tool data.
 */
export async function addQuestionAnswerToMilvusNPGDB(
  user_question: string,
  user_answer: string,
  session_id: string,
  user_email: string,
  conversation_id: string,
  toolData: Array<any> | null,
  addToCache: boolean = true,
  cacheEntryId?: string,  // Optional pre-generated cache entry ID for linking with session
) {
  // Create deduplication key from question (normalized)
  const dedupKey = user_question.trim().toLowerCase();

  // If write already in progress for this question (and not stale), skip duplicate
  const existing = pendingCacheWrites.get(dedupKey);
  if (existing && Date.now() - existing.timestamp < CACHE_WRITE_TTL_MS) {
    console.log("=> Cache write already in progress for this question, skipping duplicate");
    cacheWriteMetrics.totalSkipped++;
    return;
  }

  // ============================================================================
  // FIX LEAK #2: Reject at Capacity (Non-Destructive)
  // ============================================================================
  // Emergency check: Map at capacity
  // ✅ FIX: Reject new writes instead of force-deleting existing queue
  // Rationale: Better to lose 1 new cache write than destroy 5000 pending writes
  if (pendingCacheWrites.size >= MAX_PENDING_WRITES) {
    console.error(
      `=> CRITICAL: pendingCacheWrites FULL (${MAX_PENDING_WRITES})! ` +
      `Rejecting new cache write to preserve existing queue.`
    );
    cacheWriteMetrics.totalFailed++;
    return;
  }

  // Create and store the write promise for deduplication
  // FIX BUG #1: Fire-and-forget cache write (don't block response)
  // FIX BUG #4: Lock cleanup in finally block (prevents race condition)
  const writePromise = (async () => {
    console.log("=> Starting background process");
    try {
      if (!user_answer || user_answer.trim().length === 0) {
        console.log("=> No answer found to add to Milvus");
        return;
      }

      // Skip Milvus caching for followup/clarification questions (no toolData)
      // This prevents "I already answered this" responses from polluting semantic matching
      let shouldCacheToMilvus = addToCache;
      if (!toolData || (Array.isArray(toolData) && toolData.length === 0)) {
        console.log("=> Skipping Milvus cache (no toolData - followup/clarification question)");
        shouldCacheToMilvus = false;
      }

      if (shouldCacheToMilvus && milvusCache) {
        await milvusCache.addToCache(user_question, user_answer, cacheEntryId);
      }

      // NOTE: Session insert REMOVED - now handled in API endpoints (agentsApi.ts, v2Api.ts)
      // This prevents duplicate sessions and ensures messageId is used for feedback linking

      // Track successful cache write
      cacheWriteMetrics.totalWrites++;
    } catch (error) {
      console.error("=> Error adding to Milvus or PG:", error);
      cacheWriteMetrics.totalFailed++;
    } finally {
      // Remove from pending writes after completion (success or failure)
      // This prevents race conditions where new request starts while old one is still writing
      pendingCacheWrites.delete(dedupKey);
    }
    console.log("Background Process Completed");
  })();

  pendingCacheWrites.set(dedupKey, { promise: writePromise, timestamp: Date.now() });
  // NO await - fire and forget! Don't block response for cache write (200-500ms saved)
}

/**
 * Checks Milvus cache for a semantically similar question.
 * @param user_input The user's input.
 * @param signal Optional abort signal for cancellation.
 * @returns Object with answer, originalQuestion, cacheEntryId, and embedding (for feedback reuse), or null if cache miss.
 */
export async function checkCache(
  user_input: string,
  signal?: AbortSignal,
  isOrgWide: boolean = false,
): Promise<{ answer: string; originalQuestion: string; cacheEntryId: string; embedding: number[] } | null> {
  // Early return if already aborted
  if (signal?.aborted) {
    throw new Error('Cache check aborted');
  }

  // CHECK CACHE - Skip if Milvus caching is disabled
  if (!milvusCache) {
    return null;
  }

  // Check abort status before expensive operation
  if (signal?.aborted) {
    throw new Error('Cache check aborted before Milvus search');
  }

  // FIX: Race the cache operation against the abort signal
  // This ensures we reject immediately when abort fires, not just at discrete checkpoints
  const abortPromise = signal
    ? new Promise<null>((_, reject) => {
        const abortHandler = () => {
          reject(new Error('Cache check aborted by signal'));
        };
        if (signal.aborted) {
          abortHandler();
        } else {
          signal.addEventListener('abort', abortHandler, { once: true });
        }
      })
    : null;

  const cachePromise = milvusCache.searchCache(user_input, signal, undefined, undefined, isOrgWide);

  // If we have an abort signal, race against it; otherwise just await the cache
  const cacheResp = abortPromise
    ? await Promise.race([cachePromise, abortPromise])
    : await cachePromise;

  return cacheResp;
}

/**
 * PostgreSQL cache fallback - returns both answer and toolData from user_sessions.
 * Used when Milvus is unavailable for semantic search.
 *
 * DESIGN DECISION: Uses exact string matching instead of semantic search (unlike checkCache())
 *
 * RATIONALE:
 * - Prevents confusion between similar project names (CMDM vs CMDB, NWRI vs NWRI PROD)
 * - ToolData is project-specific and must match exactly to avoid wrong data
 * - Text responses (checkCache) can tolerate semantic similarity, but structured data cannot
 * - Trade-off: Lower cache hit rate, but guarantees correctness
 *
 * EXAMPLE RISK:
 *   Query: "Show CMDM performance"  → Should NOT match cached "CMDB performance" data
 *   With semantic search: 98% similarity might incorrectly return CMDB's toolData
 *   With exact match: No match, correctly triggers fresh query for CMDM
 *
 * @param user_input The user's input question (used for exact match when originalQuestion not provided)
 * @param signal Optional abort signal for cancellation
 * @param originalQuestion Optional original question from cache (for semantic matches)
 * @returns Object with answer and toolData, or null if not found
 */
export async function getPostgresCacheData(
  user_input: string,
  signal?: AbortSignal,
  originalQuestion?: string
): Promise<{
  answer: string | null;
  toolData: any[] | null;
} | null> {
  try {
    // Check abort before query
    if (signal?.aborted) {
      throw new Error('PostgreSQL cache check aborted');
    }

    const pool = (pgSessionClient as any).pool;

    // Use originalQuestion if provided (semantic match), otherwise use user_input (exact match)
    const questionToQuery = originalQuestion || user_input;

    console.log("=> getPostgresCacheData query params:", {
      user_input,
      originalQuestion,
      questionToQuery,
      isSemanticMatch: !!originalQuestion
    });

    // Query user_sessions table for both answer and metadata
    // No user_email filtering - cache is shared across all users
    // BUG FIX 3: Added TTL check (session_expire_ts > NOW()) to prevent stale cache hits
    // BUG FIX 4: Added case-insensitive matching (LOWER) for consistent cache lookups
    // BUG FIX 5: Use originalQuestion for semantic matches to retrieve correct toolData
    const query = `
      SELECT answer, metadata
      FROM annotetreporting.user_sessions
      WHERE LOWER(question) = LOWER($1)
        AND session_expire_ts > NOW()
      ORDER BY created_at DESC
      LIMIT 1
    `;
    const params = [questionToQuery];

    // FIX: Race the query against abort signal for fast abort
    const abortPromise = signal
      ? new Promise<never>((_, reject) => {
          const abortHandler = () => reject(new Error('PostgreSQL cache check aborted by signal'));
          if (signal.aborted) {
            abortHandler();
          } else {
            signal.addEventListener('abort', abortHandler, { once: true });
          }
        })
      : null;

    const queryPromise = pool.query(query, params);
    const result = abortPromise
      ? await Promise.race([queryPromise, abortPromise])
      : await queryPromise;

    console.log("=> getPostgresCacheData query result:", {
      questionQueried: questionToQuery,
      rowCount: result.rowCount,
      hasAnswer: !!result.rows[0]?.answer,
      hasMetadata: !!result.rows[0]?.metadata,
      hasTools: !!result.rows[0]?.metadata?.tools,
      toolsLength: result.rows[0]?.metadata?.tools?.length
    });

    if (!result.rows[0]) return null;

    return {
      answer: result.rows[0].answer || null,
      toolData: result.rows[0].metadata?.tools || null
    };
  } catch (error) {
    if (signal?.aborted || (error instanceof Error && error.message?.includes('abort'))) {
      console.log('[PostgreSQL Cache] Aborted by signal');
      return null; // Return null instead of throwing
    }
    console.warn("Failed to retrieve cache data from PostgreSQL:", error);
    return null;
  }
}

/**
 * Backward-compatible alias for getCachedToolData.
 * @deprecated Use getPostgresCacheData() instead for both answer and toolData.
 */
export async function getCachedToolData(user_input: string): Promise<any[] | null> {
  const data = await getPostgresCacheData(user_input);
  return data?.toolData || null;
}

/**
 * Get Message Hist from PG database.
 * @param user_input The user's input.
 * @returns The cached response, or null if not found.
 */
export async function getMsgHist(
  user_email: string,
  conversation_id: string,
  top_N_messages: number = MAX_CHAT_HISTORY_TURNS,  // OPTIMIZATION: Use unified constant (2)
): Promise<ChatHistoryMsgType[] | null> {
  // BYPASS MODE: Early return (optional - getConversations also checks)
  // Add this for clarity and to avoid unnecessary DB call
  if (conversation_id === "session_test" || conversation_id === "default_conversation") {
    console.log(`[getMsgHist] Bypass mode (${conversation_id}) - returning empty history`);
    return null;
  }

  // -- GET AND MAP MSG HIST
  const conversations = await pgSessionClient.getConversations(
    user_email,
    conversation_id,
    top_N_messages,
  );

  // BUG #6 FIX: Keep failed responses in history for feedback linkage
  // CHANGE: Instead of filtering out null/empty answers, replace them with error message
  // BENEFIT: Maintains conversation continuity and enables feedback on failed responses
  const msgHist =
    conversations?.map((c) => {
        // BUG #6 FIX: Handle failed responses by marking them as errors
        let answer = c.answer && c.answer.trim().length > 0
          ? c.answer as string
          : "[System Error: Response generation failed]";  // Placeholder for failed responses

        // NEW: Append feedback with actionable information to conversation history
        // Show feedback if:
        //   - Negative (-1): AI needs to improve
        //   - Positive with comment (1 + text): User explained what worked
        // Skip if:
        //   - Positive without comment: Just thumbs up, no insights
        //   - Neutral/null: No feedback
        if (c.feedback && typeof c.feedback === 'object' && 'feedback_score' in c.feedback) {
          const hasComment = c.feedback.feedback_text && c.feedback.feedback_text.trim().length > 0;
          const isNegative = c.feedback.feedback_score === -1;
          const isPositiveWithComment = c.feedback.feedback_score === 1 && hasComment;

          // Show feedback if negative OR has comment
          if (isNegative || isPositiveWithComment) {
            // Import formatter utility dynamically (require is fine here - synchronous context)
            const { formatFeedbackForPrompt } = require("../databases/utils/feedback.utils");

            // Format as natural language
            // e.g., "User Disliked the answer. Additional Comment: Missing metrics"
            // or "User Liked the answer. Additional Comment: P95 breakdown was perfect!"
            const feedbackString = formatFeedbackForPrompt(c.feedback);

            // Append to answer
            answer += `\n\n${feedbackString}`;
          }
          // Skipped: Positive without comment (saves tokens), neutral (0), null
        }

        return {
          question: c.question,
          answer: answer,
          toolDataArray: c.metadata ? c.metadata.tools : null,
        };
      }) || [];

  return msgHist;
}

export async function getAllowedToolsList(
  user_role: string,
): Promise<string[] | null> {
  // -- GET AND MAP MSG HIST
  const userRoleData = await pgUserRoleClient.getListOfTools(user_role);

  const allowedTools: string[] = [];

  if (userRoleData) {
    for (const singleData of userRoleData) {
      if (typeof singleData.allowed_tool_servers === "string") {
        allowedTools.push(singleData.allowed_tool_servers);
      } else {
        allowedTools.push(...singleData.allowed_tool_servers);
      }
    }

    return allowedTools;
  } else {
    return null;
  }
}
