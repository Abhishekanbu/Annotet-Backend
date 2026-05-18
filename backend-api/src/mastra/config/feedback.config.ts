/**
 * Feedback System Configuration
 *
 * Centralized configuration for feedback lookup parameters across all chat APIs.
 * Change these values to affect all endpoints simultaneously.
 */

// =============================================================================
// FEEDBACK TTL CONFIGURATION
// =============================================================================

/**
 * Time window for feedback lookups (in days)
 *
 * Controls how far back in time to search for similar questions with feedback.
 * - Lower values (1-7 days): Only recent feedback, prevents stale context
 * - Higher values (30+ days): More historical feedback, may include outdated information
 *
 * Default: 1 day (24 hours) - Only consider very recent feedback
 */
export const FEEDBACK_TTL_DAYS = 1;

/**
 * Maximum number of negative feedback items to retrieve
 *
 * Negative feedback helps the system avoid repeating mistakes.
 * Default: 2 items
 */
export const NEGATIVE_FEEDBACK_LIMIT = 2;

/**
 * Maximum number of positive feedback items to retrieve
 *
 * Positive feedback helps the system learn from successful answers.
 * Default: 1 item
 */
export const POSITIVE_FEEDBACK_LIMIT = 1;

// =============================================================================
// MILVUS SIMILARITY THRESHOLDS
// =============================================================================

/**
 * Minimum similarity score for feedback matching (0.0 to 1.0)
 *
 * Controls how similar a previous question must be to include its feedback.
 * - Higher values (0.5-1.0): Only very similar questions
 * - Lower values (0.1-0.4): Include loosely related questions
 *
 * Default: 0.25 (25% similarity - relatively permissive)
 */
export const FEEDBACK_MIN_SIMILARITY = 0.25;

/**
 * Semantic cache similarity thresholds
 *
 * Three-tier cache matching system:
 * - Direct Match (≥0.90): Immediate cache hit, no validation needed
 * - Smart Match (0.80-0.89): Project + time validation required (ZERO LLM)
 * - LLM Verification (0.70-0.79): Optional LLM fallback (controlled by USE_LLM_FOR_CACHING env var)
 */
export const CACHE_SIMILARITY_THRESHOLDS = {
  DIRECT_MATCH: 0.90,      // ≥0.90: Direct cache hit
  SMART_MATCH: 0.80,       // 0.80-0.89: Smart validation
  LLM_VERIFICATION: 0.70,  // 0.70-0.79: Optional LLM fallback
} as const;

/**
 * Milvus search limits
 */
export const MILVUS_SEARCH_LIMITS = {
  CACHE_LOOKUP: 5,         // Number of cache candidates to retrieve
  FEEDBACK_NEGATIVE: 10,   // Number of negative feedback candidates (filtered to NEGATIVE_FEEDBACK_LIMIT)
  FEEDBACK_POSITIVE: 5,    // Number of positive feedback candidates (filtered to POSITIVE_FEEDBACK_LIMIT)
} as const;

// =============================================================================
// EXPORT UNIFIED CONFIG OBJECT
// =============================================================================

/**
 * Unified feedback configuration object
 * Import this to access all feedback-related settings
 */
export const FEEDBACK_CONFIG = {
  ttlDays: FEEDBACK_TTL_DAYS,
  negativeFeedbackLimit: NEGATIVE_FEEDBACK_LIMIT,
  positiveFeedbackLimit: POSITIVE_FEEDBACK_LIMIT,
  minSimilarity: FEEDBACK_MIN_SIMILARITY,
  cacheSimilarityThresholds: CACHE_SIMILARITY_THRESHOLDS,
  milvusSearchLimits: MILVUS_SEARCH_LIMITS,
} as const;

// Type export for TypeScript autocomplete
export type FeedbackConfig = typeof FEEDBACK_CONFIG;
