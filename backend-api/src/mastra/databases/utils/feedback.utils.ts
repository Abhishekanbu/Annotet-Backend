/**
 * Feedback Utility Functions
 *
 * This module provides robust encode/decode functions for storing feedback as JSON
 * in the existing `feedback` column (PostgreSQL JSONB/smallint).
 *
 * Key Features:
 * - Backward compatible with legacy integer values (0, null)
 * - Type-safe JSON encoding/decoding
 * - Comprehensive error handling
 * - Input validation and sanitization
 */

import type {
  FeedbackData,
  FeedbackScore,
  DatabaseFeedback,
  ValidatedFeedback,
  LegacyFeedback,
} from "../types/feedback.types";

/**
 * Type guard: Check if value is a valid FeedbackScore
 *
 * @param value - Value to check
 * @returns True if value is -1, 0, or 1
 */
export function isFeedbackScore(value: unknown): value is FeedbackScore {
  return value === -1 || value === 0 || value === 1;
}

/**
 * Type guard: Check if value is a FeedbackData object
 *
 * @param value - Value to check
 * @returns True if value matches FeedbackData interface
 */
export function isFeedbackData(value: unknown): value is FeedbackData {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  const obj = value as Record<string, unknown>;

  // Required field: feedback_score (handle string or number from JSONB)
  if (!("feedback_score" in obj)) {
    return false;
  }

  // Handle score as string (from JSONB text extraction) or number
  let score = obj.feedback_score;
  if (typeof score === "string") {
    score = parseInt(score, 10);
  }
  if (!isFeedbackScore(score)) {
    return false;
  }

  // Optional field: feedback_text (must be string if present)
  if ("feedback_text" in obj && obj.feedback_text !== undefined && obj.feedback_text !== null) {
    if (typeof obj.feedback_text !== "string") {
      return false;
    }
  }

  // Optional field: timestamp (must be positive number if present)
  if ("timestamp" in obj && obj.timestamp !== undefined && obj.timestamp !== null) {
    if (typeof obj.timestamp !== "number" || obj.timestamp < 0) {
      return false;
    }
  }

  // Optional field: user_email (must be string if present)
  if ("user_email" in obj && obj.user_email !== undefined && obj.user_email !== null) {
    if (typeof obj.user_email !== "string") {
      return false;
    }
  }

  return true;
}

/**
 * Type guard: Check if value is legacy feedback (number or null)
 *
 * @param value - Value to check
 * @returns True if value is a number or null
 */
export function isLegacyFeedback(value: unknown): value is LegacyFeedback {
  return typeof value === "number" || value === null;
}

/**
 * Encode feedback data to database-safe JSON string
 *
 * Handles both modern FeedbackData objects and legacy numeric values.
 * Automatically adds timestamp if not provided.
 *
 * @param feedback - Feedback data to encode
 * @returns JSON string for database storage, or null for empty feedback
 *
 * @example
 * ```typescript
 * encodeFeedback({ feedback_score: 1, feedback_text: "Great!" })
 * // => '{"feedback_score":1,"feedback_text":"Great!","timestamp":1735488000000}'
 *
 * encodeFeedback(0) // Legacy support
 * // => 0 (keep as integer for neutral/no feedback)
 *
 * encodeFeedback(null)
 * // => null
 * ```
 */
export function encodeFeedback(
  feedback?: FeedbackData | LegacyFeedback
): any {
  // Handle undefined/null - no feedback
  if (feedback === undefined || feedback === null) {
    return null;
  }

  // Handle legacy numeric feedback
  if (typeof feedback === "number") {
    // feedback=0 is valid: "no feedback given yet" (default state)
    // This is the expected value for all new messages until user provides feedback
    // NULL is legacy only (pre-feedback era data)
    if (feedback === 0) {
      return 0;
    }
    // Convert other numbers to JSON format for consistency
    return JSON.stringify({
      feedback_score: feedback as FeedbackScore,
      timestamp: Date.now(),
    });
  }

  // Handle modern FeedbackData object
  if (isFeedbackData(feedback)) {
    // Add timestamp if not present
    const enrichedFeedback: FeedbackData = {
      ...feedback,
      timestamp: feedback.timestamp ?? Date.now(),
    };

    return JSON.stringify(enrichedFeedback);
  }

  // Invalid feedback type - log warning and return null
  console.warn("[FeedbackUtils] Invalid feedback type, storing null:", feedback);
  return null;
}

/**
 * Decode database feedback value to typed object
 *
 * Handles multiple formats:
 * - JSON string: '{"feedback_score": 1, "feedback_text": "..."}'
 * - Already-parsed object: { feedback_score: 1, ... } (from pg JSONB driver)
 * - Legacy number: 0, 1, -1
 * - Legacy null: null
 *
 * @param dbValue - Raw value from database JSONB column
 * @returns Validated feedback data with status
 *
 * @example
 * ```typescript
 * decodeFeedback('{"feedback_score":1,"feedback_text":"Great!"}')
 * // => { isValid: true, data: {feedback_score: 1, ...}, isLegacy: false }
 *
 * decodeFeedback(0) // Legacy value
 * // => { isValid: true, data: { feedback_score: 0 }, isLegacy: true }
 *
 * decodeFeedback('invalid json')
 * // => { isValid: false, error: "JSON parse error", isLegacy: false }
 * ```
 */
export function decodeFeedback(dbValue: unknown): ValidatedFeedback {
  // Handle null/undefined
  if (dbValue === null || dbValue === undefined) {
    return {
      isValid: true,
      data: undefined,
      isLegacy: true,
    };
  }

  // Handle already-parsed objects (from pg driver)
  if (typeof dbValue === "object" && dbValue !== null) {
    const obj = dbValue as Record<string, unknown>;

    // Normalize feedback_score if it's a string (from JSONB text extraction)
    if ("feedback_score" in obj) {
      let score = obj.feedback_score;
      if (typeof score === "string") {
        score = parseInt(score, 10);
      }
      if (isFeedbackScore(score)) {
        return {
          isValid: true,
          data: {
            ...obj,
            feedback_score: score,
          } as FeedbackData,
          isLegacy: false,
        };
      }
    }

    // Fallback: check if it passes validation as-is
    if (isFeedbackData(dbValue)) {
      return {
        isValid: true,
        data: dbValue as FeedbackData,
        isLegacy: false,
      };
    }

    return {
      isValid: false,
      error: "Invalid feedback object structure",
      isLegacy: false,
    };
  }

  // Handle string (needs JSON parsing)
  if (typeof dbValue === "string") {
    try {
      const parsed = JSON.parse(dbValue);

      // Check if it's a legacy numeric value (stored as JSON string)
      if (typeof parsed === "number") {
        const score = parsed === 0 ? 0 : parsed > 0 ? 1 : -1;
        return {
          isValid: true,
          data: { feedback_score: score as FeedbackScore },
          isLegacy: true,
        };
      }

      // Check if it's a modern FeedbackData object
      if (isFeedbackData(parsed)) {
        return {
          isValid: true,
          data: parsed,
          isLegacy: false,
        };
      }

      return {
        isValid: false,
        error: "Parsed JSON does not match FeedbackData schema",
        isLegacy: false,
      };
    } catch (parseError) {
      return {
        isValid: false,
        error: `JSON parse error: ${parseError instanceof Error ? parseError.message : String(parseError)}`,
        isLegacy: false,
      };
    }
  }

  // Handle numeric values directly (edge case: db returns number instead of JSON)
  if (typeof dbValue === "number") {
    const score = dbValue === 0 ? 0 : dbValue > 0 ? 1 : -1;
    return {
      isValid: true,
      data: { feedback_score: score as FeedbackScore },
      isLegacy: true,
    };
  }

  // Unknown type
  return {
    isValid: false,
    error: `Unsupported feedback type: ${typeof dbValue}`,
    isLegacy: false,
  };
}

/**
 * Convert legacy numeric feedback to FeedbackData object
 *
 * @param legacyValue - Old numeric feedback value
 * @returns Normalized FeedbackData object or undefined for null
 */
export function normalizeLegacyFeedback(
  legacyValue: LegacyFeedback
): FeedbackData | undefined {
  if (legacyValue === null) {
    return undefined;
  }

  const score: FeedbackScore = legacyValue === 0 ? 0 : legacyValue > 0 ? 1 : -1;
  return {
    feedback_score: score,
    timestamp: Date.now(),
  };
}

/**
 * Create a FeedbackData object with validation
 *
 * @param score - Feedback score (-1, 0, 1)
 * @param text - Optional feedback text
 * @param userEmail - Optional user email
 * @returns Validated FeedbackData object
 * @throws Error if score is invalid
 *
 * @example
 * ```typescript
 * const feedback = createFeedback(-1, "Answer was incorrect", "john@demo.com");
 * // => { feedback_score: -1, feedback_text: "Answer was incorrect", ... }
 * ```
 */
export function createFeedback(
  score: number,
  text?: string,
  userEmail?: string
): FeedbackData {
  if (!isFeedbackScore(score)) {
    throw new Error(
      `Invalid feedback score: ${score}. Must be -1, 0, or 1.`
    );
  }

  return {
    feedback_score: score,
    feedback_text: text?.trim() || undefined,
    timestamp: Date.now(),
    user_email: userEmail?.trim() || undefined,
  };
}

/**
 * Sanitize user-provided feedback text
 *
 * - Strips HTML tags (XSS prevention - defense in depth)
 * - Trims leading/trailing whitespace
 * - Normalizes multiple spaces to single space
 * - Truncates to maximum length
 *
 * @param text - Raw feedback text
 * @param maxLength - Maximum allowed length (default: 2000)
 * @returns Sanitized text
 *
 * @example
 * ```typescript
 * sanitizeFeedbackText("  Great   response!  ")
 * // => "Great response!"
 * sanitizeFeedbackText("<script>alert('xss')</script>Hello")
 * // => "Hello"  (HTML stripped)
 * ```
 *
 * @requires sanitize-html package (run: bun add sanitize-html @types/sanitize-html)
 */
export function sanitizeFeedbackText(
  text: string,
  maxLength: number = 2000
): string {
  let sanitized = text;

  // Try to use sanitize-html if available (for XSS protection)
  try {
    const sanitizeHtml = require("sanitize-html");
    sanitized = sanitizeHtml(text, {
      allowedTags: [],  // Strip ALL HTML tags
      allowedAttributes: {},
      disallowedTagsMode: 'discard'
    });
  } catch (error) {
    // Package not installed - fall back to basic sanitization
    // Remove common XSS patterns manually (basic protection)
    sanitized = text
      .replace(/<script[^>]*>.*?<\/script>/gi, '')  // Remove <script> tags
      .replace(/<[^>]+>/g, '')  // Remove all HTML tags
      .replace(/javascript:/gi, '')  // Remove javascript: protocol
      .replace(/on\w+\s*=/gi, '');  // Remove event handlers (onclick=, etc.)
  }

  return sanitized
    .trim()
    .replace(/\s+/g, " ") // Normalize whitespace
    .slice(0, maxLength); // Truncate to max length
}

/**
 * Extract feedback score from database value (helper for SQL queries)
 *
 * @param dbValue - Raw database feedback value
 * @returns Feedback score (-1, 0, 1) or null if invalid
 */
export function extractFeedbackScore(dbValue: unknown): FeedbackScore | null {
  const validated = decodeFeedback(dbValue);
  return validated.isValid && validated.data
    ? validated.data.feedback_score
    : null;
}

/**
 * Extract feedback text from database value (helper for SQL queries)
 *
 * @param dbValue - Raw database feedback value
 * @returns Feedback text or undefined if not present
 */
export function extractFeedbackText(dbValue: unknown): string | undefined {
  const validated = decodeFeedback(dbValue);
  return validated.isValid && validated.data
    ? validated.data.feedback_text
    : undefined;
}

/**
 * Format feedback as natural language for LLM prompts
 *
 * Converts structured feedback data into human-readable format
 * for better LLM context understanding.
 *
 * @param feedback - Feedback data object
 * @returns Natural language string
 *
 * @example
 * ```typescript
 * formatFeedbackForPrompt({ feedback_score: 1, feedback_text: "Great!" })
 * // => "User Liked the answer. Additional Comment: Great!"
 *
 * formatFeedbackForPrompt({ feedback_score: -1 })
 * // => "User Disliked the answer"
 * ```
 */
export function formatFeedbackForPrompt(feedback: FeedbackData): string {
  const action = feedback.feedback_score === 1
    ? "Liked"
    : feedback.feedback_score === -1
    ? "Disliked"
    : "had a neutral opinion on";

  const base = `User ${action} the answer`;

  return feedback.feedback_text
    ? `${base}. Additional Comment: ${feedback.feedback_text}`
    : base;
}
