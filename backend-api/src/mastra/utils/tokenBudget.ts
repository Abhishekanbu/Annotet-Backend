/**
 * Token Budget Utility for Feedback Context
 *
 * Prevents context window bloat by limiting feedback injection tokens.
 * Uses character-based estimation (1 token ~= 4 chars for English text).
 *
 * Budget allocation (conservative):
 * - GPT-4: 128K context, but 1K tokens for feedback is reasonable
 * - Gemini: 1M context, but consistency with GPT-4 is key
 *
 * MAX_FEEDBACK_TOKENS = 1000 tokens (~4000 characters)
 *
 * @module tokenBudget
 */

export const MAX_FEEDBACK_TOKENS = 1000;
export const CHARS_PER_TOKEN = 4; // Approximate for English text
export const MAX_FEEDBACK_CHARS = MAX_FEEDBACK_TOKENS * CHARS_PER_TOKEN; // 4000 chars

/**
 * Feedback item with type discrimination
 */
export interface FeedbackWithType {
  question: string;
  answer: string;
  feedback_text: string | null;
  similarity_score: number;
  feedback_type: "positive" | "negative";
}

/**
 * Token budget validation result
 */
export interface TokenBudgetValidation {
  isValid: boolean;
  totalTokens: number;
  maxTokens: number;
  itemCount: number;
}

/**
 * Estimate token count for a feedback item
 *
 * Components:
 * - question: full length
 * - answer: truncated to 500 chars (matching API truncation)
 * - feedback_text: full length (if present)
 * - overhead: ~50 chars for labels ("Question:", "Answer:", etc.)
 *
 * @param feedback - Feedback item to estimate
 * @returns Estimated token count
 */
export function estimateFeedbackTokens(feedback: FeedbackWithType): number {
  const totalChars =
    feedback.question.length +
    Math.min(feedback.answer.length, 500) + // Answer is truncated to 500 chars at API level
    (feedback.feedback_text?.length || 0) +
    50; // Overhead for labels and formatting

  return Math.ceil(totalChars / CHARS_PER_TOKEN);
}

/**
 * Apply token budget to feedback array
 *
 * Priority order (2:1 negative:positive ratio):
 * 1. First negative (highest similarity)
 * 2. Second negative (second highest similarity)
 * 3. First positive (highest similarity, project-scoped)
 *
 * Defensive bias: Avoiding mistakes takes priority over replicating success.
 *
 * @param feedbackItems - Combined feedback array (pre-sorted by similarity within each type)
 * @param maxTokens - Maximum tokens to allow (default: MAX_FEEDBACK_TOKENS)
 * @returns Feedback array within token budget
 */
export function applyTokenBudget(
  feedbackItems: FeedbackWithType[],
  maxTokens: number = MAX_FEEDBACK_TOKENS
): FeedbackWithType[] {
  if (feedbackItems.length === 0) return [];

  const result: FeedbackWithType[] = [];
  let usedTokens = 0;

  // Separate by type (maintain original order = sorted by similarity descending)
  const negative = feedbackItems.filter((f) => f.feedback_type === "negative");
  const positive = feedbackItems.filter((f) => f.feedback_type === "positive");

  // Priority 1: First negative feedback (learn from worst mistake)
  if (negative[0]) {
    const tokens = estimateFeedbackTokens(negative[0]);
    if (usedTokens + tokens <= maxTokens) {
      result.push(negative[0]);
      usedTokens += tokens;
    } else {
      console.log(
        `[TokenBudget] Skipping first negative feedback (${tokens} tokens would exceed ${maxTokens} limit)`
      );
    }
  }

  // Priority 2: Second negative feedback (learn from second worst mistake)
  if (negative[1]) {
    const tokens = estimateFeedbackTokens(negative[1]);
    if (usedTokens + tokens <= maxTokens) {
      result.push(negative[1]);
      usedTokens += tokens;
    } else {
      console.log(
        `[TokenBudget] Skipping second negative feedback (would exceed ${maxTokens} tokens)`
      );
    }
  }

  // Priority 3: First positive feedback (reinforce what worked, if budget allows)
  if (positive[0]) {
    const tokens = estimateFeedbackTokens(positive[0]);
    if (usedTokens + tokens <= maxTokens) {
      result.push(positive[0]);
      usedTokens += tokens;
    } else {
      console.log(
        `[TokenBudget] Skipping positive feedback (would exceed ${maxTokens} tokens)`
      );
    }
  }

  console.log(
    `[TokenBudget] Using ${usedTokens}/${maxTokens} tokens for ${result.length} feedback items ` +
      `(${result.filter((f) => f.feedback_type === "negative").length} negative, ` +
      `${result.filter((f) => f.feedback_type === "positive").length} positive)`
  );

  return result;
}

/**
 * Validate feedback context size before injection
 *
 * Use this to check if feedback fits within budget without modifying it.
 *
 * @param feedbackItems - Feedback items to validate
 * @returns Validation result with token counts
 */
export function validateTokenBudget(
  feedbackItems: FeedbackWithType[]
): TokenBudgetValidation {
  const totalTokens = feedbackItems.reduce(
    (sum, fb) => sum + estimateFeedbackTokens(fb),
    0
  );

  return {
    isValid: totalTokens <= MAX_FEEDBACK_TOKENS,
    totalTokens,
    maxTokens: MAX_FEEDBACK_TOKENS,
    itemCount: feedbackItems.length,
  };
}

/**
 * Get a summary of feedback token usage for logging
 *
 * @param feedbackItems - Feedback items to summarize
 * @returns Human-readable summary string
 */
export function getTokenUsageSummary(feedbackItems: FeedbackWithType[]): string {
  if (feedbackItems.length === 0) {
    return "[TokenBudget] No feedback items";
  }

  const validation = validateTokenBudget(feedbackItems);
  const negCount = feedbackItems.filter((f) => f.feedback_type === "negative").length;
  const posCount = feedbackItems.filter((f) => f.feedback_type === "positive").length;

  return (
    `[TokenBudget] ${validation.totalTokens}/${validation.maxTokens} tokens ` +
    `(${validation.isValid ? "OK" : "OVER BUDGET"}) - ` +
    `${negCount} negative, ${posCount} positive`
  );
}
