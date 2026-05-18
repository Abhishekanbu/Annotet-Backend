/**
 * Unit Tests for Feedback Utility Functions
 *
 * Tests all edge cases for encode/decode/validation functions
 * Run: bun test src/mastra/databases/__tests__/feedback.utils.test.ts
 */

import { describe, test, expect } from "bun:test";
import {
  isFeedbackScore,
  isFeedbackData,
  isLegacyFeedback,
  encodeFeedback,
  decodeFeedback,
  createFeedback,
  sanitizeFeedbackText,
  normalizeLegacyFeedback,
} from "../utils/feedback.utils";
import type { FeedbackData } from "../types/feedback.types";

describe("Feedback Utils - Type Guards", () => {
  test("isFeedbackScore - valid scores", () => {
    expect(isFeedbackScore(-1)).toBe(true);
    expect(isFeedbackScore(0)).toBe(true);
    expect(isFeedbackScore(1)).toBe(true);
  });

  test("isFeedbackScore - invalid scores", () => {
    expect(isFeedbackScore(2)).toBe(false);
    expect(isFeedbackScore(-2)).toBe(false);
    expect(isFeedbackScore("1")).toBe(false);
    expect(isFeedbackScore(null)).toBe(false);
    expect(isFeedbackScore(undefined)).toBe(false);
  });

  test("isFeedbackData - valid objects", () => {
    expect(isFeedbackData({ feedback_score: 1 })).toBe(true);
    expect(
      isFeedbackData({
        feedback_score: -1,
        feedback_text: "Bad response",
        timestamp: 1735488000000,
      })
    ).toBe(true);
    expect(
      isFeedbackData({
        feedback_score: 0,
        feedback_text: "Neutral",
        user_email: "test@example.com",
      })
    ).toBe(true);
  });

  test("isFeedbackData - invalid objects", () => {
    expect(isFeedbackData({ feedback_score: 2 })).toBe(false); // Invalid score
    expect(isFeedbackData({ score: 1 })).toBe(false); // Wrong field name
    expect(isFeedbackData({ feedback_score: "1" })).toBe(false); // String instead of number
    expect(isFeedbackData(null)).toBe(false);
    expect(isFeedbackData(undefined)).toBe(false);
    expect(isFeedbackData({ feedback_score: 1, timestamp: -1000 })).toBe(false); // Negative timestamp
  });

  test("isLegacyFeedback - valid legacy values", () => {
    expect(isLegacyFeedback(0)).toBe(true);
    expect(isLegacyFeedback(1)).toBe(true);
    expect(isLegacyFeedback(-1)).toBe(true);
    expect(isLegacyFeedback(999)).toBe(true); // Any number
    expect(isLegacyFeedback(null)).toBe(true);
  });

  test("isLegacyFeedback - invalid legacy values", () => {
    expect(isLegacyFeedback({ feedback_score: 1 })).toBe(false);
    expect(isLegacyFeedback("0")).toBe(false);
    expect(isLegacyFeedback(undefined)).toBe(false);
  });
});

describe("Feedback Utils - Encoding", () => {
  test("encodeFeedback - modern FeedbackData object", () => {
    const feedback: FeedbackData = {
      feedback_score: 1,
      feedback_text: "Great!",
    };

    const encoded = encodeFeedback(feedback);
    expect(encoded).toContain('"feedback_score":1');
    expect(encoded).toContain('"feedback_text":"Great!"');
    expect(encoded).toContain('"timestamp"'); // Auto-added
  });

  test("encodeFeedback - keeps neutral (0) as integer", () => {
    // Per requirements: keep 0 as integer for backward compatibility
    const encoded = encodeFeedback(0);
    expect(encoded).toBe(0);
  });

  test("encodeFeedback - converts non-zero numbers to JSON", () => {
    const encoded1 = encodeFeedback(1);
    expect(typeof encoded1).toBe("string");
    expect(encoded1).toContain('"feedback_score":1');

    const encoded2 = encodeFeedback(-1);
    expect(typeof encoded2).toBe("string");
    expect(encoded2).toContain('"feedback_score":-1');
  });

  test("encodeFeedback - null/undefined", () => {
    expect(encodeFeedback(null)).toBe(null);
    expect(encodeFeedback(undefined)).toBe(null);
  });

  test("encodeFeedback - preserves existing timestamp", () => {
    const feedback: FeedbackData = {
      feedback_score: 1,
      timestamp: 1234567890000,
    };

    const encoded = encodeFeedback(feedback);
    expect(encoded).toContain('"timestamp":1234567890000');
  });

  test("encodeFeedback - adds user_email if provided", () => {
    const feedback: FeedbackData = {
      feedback_score: -1,
      feedback_text: "Bad answer",
      user_email: "test@demo.com",
    };

    const encoded = encodeFeedback(feedback);
    expect(encoded).toContain('"user_email":"test@demo.com"');
  });
});

describe("Feedback Utils - Decoding", () => {
  test("decodeFeedback - valid JSON string", () => {
    const jsonString = '{"feedback_score":1,"feedback_text":"Great!","timestamp":1735488000000}';
    const result = decodeFeedback(jsonString);

    expect(result.isValid).toBe(true);
    expect(result.isLegacy).toBe(false);
    expect(result.data?.feedback_score).toBe(1);
    expect(result.data?.feedback_text).toBe("Great!");
  });

  test("decodeFeedback - legacy numeric value 0", () => {
    const result = decodeFeedback(0);

    expect(result.isValid).toBe(true);
    expect(result.isLegacy).toBe(true);
    expect(result.data?.feedback_score).toBe(0);
  });

  test("decodeFeedback - legacy numeric value 1", () => {
    const result = decodeFeedback(1);

    expect(result.isValid).toBe(true);
    expect(result.isLegacy).toBe(true);
    expect(result.data?.feedback_score).toBe(1);
  });

  test("decodeFeedback - legacy numeric value -1", () => {
    const result = decodeFeedback(-1);

    expect(result.isValid).toBe(true);
    expect(result.isLegacy).toBe(true);
    expect(result.data?.feedback_score).toBe(-1);
  });

  test("decodeFeedback - already-parsed object", () => {
    const obj: FeedbackData = {
      feedback_score: -1,
      feedback_text: "Bad response",
    };

    const result = decodeFeedback(obj);

    expect(result.isValid).toBe(true);
    expect(result.isLegacy).toBe(false);
    expect(result.data).toEqual(obj);
  });

  test("decodeFeedback - null/undefined", () => {
    const resultNull = decodeFeedback(null);
    const resultUndefined = decodeFeedback(undefined);

    expect(resultNull.isValid).toBe(true);
    expect(resultNull.isLegacy).toBe(true);
    expect(resultNull.data).toBeUndefined();

    expect(resultUndefined.isValid).toBe(true);
    expect(resultUndefined.isLegacy).toBe(true);
  });

  test("decodeFeedback - malformed JSON", () => {
    const result = decodeFeedback('{"invalid json');

    expect(result.isValid).toBe(false);
    expect(result.error).toContain("JSON parse error");
  });

  test("decodeFeedback - invalid object structure", () => {
    const result = decodeFeedback('{"score":1}'); // Wrong field name

    expect(result.isValid).toBe(false);
    expect(result.error).toContain("does not match FeedbackData schema");
  });

  test("decodeFeedback - handles numeric string (legacy as JSON)", () => {
    const result = decodeFeedback("1");

    expect(result.isValid).toBe(true);
    expect(result.isLegacy).toBe(true);
    expect(result.data?.feedback_score).toBe(1);
  });
});

describe("Feedback Utils - createFeedback", () => {
  test("createFeedback - valid input", () => {
    const feedback = createFeedback(1, "Great!", "user@example.com");

    expect(feedback.feedback_score).toBe(1);
    expect(feedback.feedback_text).toBe("Great!");
    expect(feedback.user_email).toBe("user@example.com");
    expect(feedback.timestamp).toBeGreaterThan(0);
  });

  test("createFeedback - negative feedback", () => {
    const feedback = createFeedback(-1, "Answer was incorrect");

    expect(feedback.feedback_score).toBe(-1);
    expect(feedback.feedback_text).toBe("Answer was incorrect");
  });

  test("createFeedback - neutral feedback", () => {
    const feedback = createFeedback(0);

    expect(feedback.feedback_score).toBe(0);
    expect(feedback.feedback_text).toBeUndefined();
  });

  test("createFeedback - invalid score throws error", () => {
    expect(() => createFeedback(2)).toThrow("Invalid feedback score");
    expect(() => createFeedback(-2)).toThrow("Invalid feedback score");
    expect(() => createFeedback(999)).toThrow("Invalid feedback score");
  });

  test("createFeedback - optional fields", () => {
    const feedback = createFeedback(0);

    expect(feedback.feedback_score).toBe(0);
    expect(feedback.feedback_text).toBeUndefined();
    expect(feedback.user_email).toBeUndefined();
  });

  test("createFeedback - trims whitespace", () => {
    const feedback = createFeedback(1, "  Great!  ", "  user@example.com  ");

    expect(feedback.feedback_text).toBe("Great!");
    expect(feedback.user_email).toBe("user@example.com");
  });
});

describe("Feedback Utils - sanitizeFeedbackText", () => {
  test("sanitizeFeedbackText - trims and normalizes whitespace", () => {
    expect(sanitizeFeedbackText("  Great   response!  ")).toBe("Great response!");
    expect(sanitizeFeedbackText("Line1\n\nLine2")).toBe("Line1 Line2");
    expect(sanitizeFeedbackText("Multiple   spaces")).toBe("Multiple spaces");
  });

  test("sanitizeFeedbackText - truncates to max length", () => {
    const longText = "a".repeat(3000);
    const sanitized = sanitizeFeedbackText(longText, 2000);

    expect(sanitized.length).toBe(2000);
  });

  test("sanitizeFeedbackText - handles empty string", () => {
    expect(sanitizeFeedbackText("")).toBe("");
    expect(sanitizeFeedbackText("   ")).toBe("");
  });

  test("sanitizeFeedbackText - preserves single spaces", () => {
    expect(sanitizeFeedbackText("a b c")).toBe("a b c");
  });
});

describe("Feedback Utils - normalizeLegacyFeedback", () => {
  test("normalizeLegacyFeedback - converts positive number to FeedbackData", () => {
    const result = normalizeLegacyFeedback(1);

    expect(result?.feedback_score).toBe(1);
    expect(result?.timestamp).toBeGreaterThan(0);
  });

  test("normalizeLegacyFeedback - converts negative number", () => {
    const result = normalizeLegacyFeedback(-5);

    expect(result?.feedback_score).toBe(-1);
  });

  test("normalizeLegacyFeedback - handles 0", () => {
    const result = normalizeLegacyFeedback(0);

    expect(result?.feedback_score).toBe(0);
  });

  test("normalizeLegacyFeedback - returns undefined for null", () => {
    const result = normalizeLegacyFeedback(null);

    expect(result).toBeUndefined();
  });
});

describe("Feedback Utils - Edge Cases & Integration", () => {
  test("Round-trip encoding/decoding preserves data", () => {
    const original: FeedbackData = {
      feedback_score: 1,
      feedback_text: "Excellent!",
      timestamp: 1735488000000,
      user_email: "user@demo.com",
    };

    const encoded = encodeFeedback(original);
    const decoded = decodeFeedback(encoded!);

    expect(decoded.isValid).toBe(true);
    expect(decoded.data).toEqual(original);
  });

  test("Round-trip for legacy value 0", () => {
    const encoded = encodeFeedback(0);
    const decoded = decodeFeedback(encoded!);

    expect(decoded.isValid).toBe(true);
    expect(decoded.isLegacy).toBe(true);
    expect(decoded.data?.feedback_score).toBe(0);
  });

  test("Handles mixed case JSON keys (should fail)", () => {
    const jsonString = '{"Feedback_Score":1,"FEEDBACK_TEXT":"Test"}';
    const result = decodeFeedback(jsonString);

    // Should fail because keys are case-sensitive
    expect(result.isValid).toBe(false);
  });

  test("Handles extra fields in JSON (should pass)", () => {
    const jsonString = '{"feedback_score":1,"extra_field":"ignored","another":"field"}';
    const result = decodeFeedback(jsonString);

    expect(result.isValid).toBe(true);
    expect(result.data?.feedback_score).toBe(1);
  });

  test("Handles invalid timestamp (negative)", () => {
    const obj = {
      feedback_score: 1,
      timestamp: -1000,
    };

    const result = decodeFeedback(obj);

    expect(result.isValid).toBe(false);
  });

  test("Handles feedback_text as number (invalid)", () => {
    const obj = {
      feedback_score: 1,
      feedback_text: 12345, // Should be string
    };

    const result = decodeFeedback(obj as any);

    expect(result.isValid).toBe(false);
  });

  test("Handles empty feedback_text (valid)", () => {
    const obj: FeedbackData = {
      feedback_score: 1,
      feedback_text: "",
    };

    const result = decodeFeedback(obj);

    expect(result.isValid).toBe(true);
    expect(result.data?.feedback_text).toBe("");
  });

  test("Preserves undefined vs empty string", () => {
    const withUndefined: FeedbackData = {
      feedback_score: 1,
      feedback_text: undefined,
    };

    const withEmpty: FeedbackData = {
      feedback_score: 1,
      feedback_text: "",
    };

    expect(isFeedbackData(withUndefined)).toBe(true);
    expect(isFeedbackData(withEmpty)).toBe(true);
    expect(withUndefined.feedback_text).toBeUndefined();
    expect(withEmpty.feedback_text).toBe("");
  });
});

describe("Feedback Utils - Real-World Scenarios", () => {
  test("Scenario: User submits thumbs down with long comment", () => {
    const longComment = "This answer was incorrect because " + "it didn't include the metrics I asked for. ".repeat(50);

    const feedback = createFeedback(-1, longComment);

    expect(feedback.feedback_score).toBe(-1);
    expect(feedback.feedback_text).toBeDefined();
    expect(feedback.timestamp).toBeGreaterThan(0);

    // Encode and decode
    const encoded = encodeFeedback(feedback);
    const decoded = decodeFeedback(encoded!);

    expect(decoded.isValid).toBe(true);
    expect(decoded.data?.feedback_score).toBe(-1);
  });

  test("Scenario: Legacy row with feedback=0 (neutral)", () => {
    // Existing 251 rows have this format
    const legacyFeedback = 0;

    const encoded = encodeFeedback(legacyFeedback);
    expect(encoded).toBe(0); // Stays as integer

    const decoded = decodeFeedback(encoded);
    expect(decoded.isValid).toBe(true);
    expect(decoded.isLegacy).toBe(true);
    expect(decoded.data?.feedback_score).toBe(0);
  });

  test("Scenario: Database returns JSONB object (pg driver parses it)", () => {
    // PostgreSQL JSONB columns are auto-parsed by pg driver
    const dbValue = {
      feedback_score: -1,
      feedback_text: "Missing metrics",
      timestamp: 1735488000000,
    };

    const decoded = decodeFeedback(dbValue);

    expect(decoded.isValid).toBe(true);
    expect(decoded.isLegacy).toBe(false);
    expect(decoded.data?.feedback_score).toBe(-1);
    expect(decoded.data?.feedback_text).toBe("Missing metrics");
  });

  test("Scenario: Malformed JSON from corrupted database", () => {
    const corruptedJson = '{"feedback_score":1,"feedback_text":"Test';

    const decoded = decodeFeedback(corruptedJson);

    expect(decoded.isValid).toBe(false);
    expect(decoded.error).toContain("JSON parse error");
  });
});

describe("Feedback Utils - Backward Compatibility", () => {
  test("All existing feedback=0 rows decode correctly", () => {
    // Simulate 251 existing rows with feedback=0
    for (let i = 0; i < 10; i++) {
      const decoded = decodeFeedback(0);

      expect(decoded.isValid).toBe(true);
      expect(decoded.isLegacy).toBe(true);
      expect(decoded.data?.feedback_score).toBe(0);
    }
  });

  test("null feedback decodes correctly", () => {
    const decoded = decodeFeedback(null);

    expect(decoded.isValid).toBe(true);
    expect(decoded.isLegacy).toBe(true);
    expect(decoded.data).toBeUndefined();
  });

  test("Migration from integer to JSON preserves semantics", () => {
    const legacyPositive = 1;
    const legacyNegative = -1;

    const decodedPos = decodeFeedback(legacyPositive);
    const decodedNeg = decodeFeedback(legacyNegative);

    expect(decodedPos.data?.feedback_score).toBe(1);
    expect(decodedNeg.data?.feedback_score).toBe(-1);
  });
});
