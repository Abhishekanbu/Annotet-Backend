/**
 * Feedback System Type Definitions
 *
 * This module defines all TypeScript interfaces and types for the feedback system.
 *
 * Feedback Values:
 * - -1: Negative/Thumbs Down
 * -  0: Neutral/No opinion (keep existing legacy rows)
 * -  1: Positive/Thumbs Up
 * - null: No feedback submitted yet
 *
 * Storage Strategy:
 * - JSON in existing `feedback` column (no schema changes required)
 * - Backward compatible with existing 251 rows that have feedback=0
 */

/**
 * Feedback score enumeration
 * -1: Negative/Thumbs Down
 *  0: Neutral/No feedback
 *  1: Positive/Thumbs Up
 */
export type FeedbackScore = -1 | 0 | 1;

/**
 * Modern feedback data structure stored as JSON in database
 *
 * Example:
 * ```json
 * {
 *   "feedback_score": -1,
 *   "feedback_text": "The answer was incomplete",
 *   "timestamp": 1735488000000,
 *   "user_email": "john.doe@demo.com"
 * }
 * ```
 */
export interface FeedbackData {
  /** Feedback score: -1 (negative), 0 (neutral), 1 (positive) */
  feedback_score: FeedbackScore;

  /** Optional user-provided explanation text (max 5000 chars) */
  feedback_text?: string;

  /** Timestamp when feedback was submitted (epoch milliseconds) */
  timestamp?: number;

  /** Email of user who submitted feedback */
  user_email?: string;

  /** NEW: Context metadata (extracted from user question) */
  /** Project names mentioned in question (e.g., ["schl cmdm", "sfdc"]) */
  projects?: string[];

  /** Time period mentioned in question (e.g., "7", "30", "NA") */
  time_period?: string;
}

/**
 * Legacy feedback type (for backward compatibility)
 * Supports existing rows with integer 0 or null
 */
export type LegacyFeedback = number | null;

/**
 * Union type for database feedback column
 * Handles both modern JSON and legacy numeric values
 *
 * This allows seamless transition from old schema to new without breaking changes
 */
export type DatabaseFeedback = FeedbackData | LegacyFeedback;

/**
 * Validated feedback data after parsing
 * Returned by decodeFeedback() function
 */
export interface ValidatedFeedback {
  /** Whether the feedback was successfully parsed and validated */
  isValid: boolean;

  /** Parsed feedback data (only if isValid=true) */
  data?: FeedbackData;

  /** Error message if parsing failed */
  error?: string;

  /** Whether this is legacy format (integer/null) or modern (JSON object) */
  isLegacy: boolean;
}

/**
 * Feedback analytics aggregation result
 * Returned by getFeedbackAnalytics() method
 */
export interface FeedbackAnalytics {
  /** Total number of feedback submissions */
  total_count: number;

  /** Number of positive feedback (score = 1) */
  positive_count: number;

  /** Number of negative feedback (score = -1) */
  negative_count: number;

  /** Number of neutral feedback (score = 0 or null) */
  neutral_count: number;

  /** Percentage of positive feedback (0-100) */
  positive_percentage: number;

  /** Percentage of negative feedback (0-100) */
  negative_percentage: number;

  /** Number of feedback submissions with text comments */
  with_text_count: number;

  /** Start date of analytics range */
  date_range_start?: Date;

  /** End date of analytics range */
  date_range_end?: Date;
}

/**
 * Feedback record from database query
 * Includes conversation context with feedback data
 */
export interface FeedbackRecord {
  /** Conversation identifier */
  conversation_id: string;

  /** User's original question */
  user_question: string;

  /** AI-generated answer */
  user_answer: string;

  /** Feedback data (parsed from database) */
  feedback: DatabaseFeedback;

  /** When the conversation was created */
  created_at: Date;

  /** Model used to generate the answer */
  model_name?: string;
}
