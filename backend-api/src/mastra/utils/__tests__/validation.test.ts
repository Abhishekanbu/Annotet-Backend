/**
 * Unit Tests for Validation Module
 *
 * Test Coverage:
 * - validateUserInput() (5 tests)
 * - validateProjectName() (3 tests)
 * - validateCardName() (3 tests)
 * - validateTimePeriod() (4 tests)
 * - validateEmail() (3 tests)
 *
 * Total: 18 test cases
 *
 * @module validation.test
 */

import { describe, expect, it } from "bun:test";
import {
  validateUserInput,
  validateProjectName,
  validateCardName,
  validateTimePeriod,
  validateEmail,
} from "../validation";

describe("validation - Input Sanitization", () => {
  // ============================================================================
  // 1. validateUserInput() (5 tests)
  // ============================================================================
  describe("validateUserInput()", () => {
    it("should accept valid input", () => {
      const result = validateUserInput("Show bugs in CPTK");
      expect(result.isValid).toBe(true);
      expect(result.sanitized).toBe("Show bugs in CPTK");
      expect(result.error).toBeUndefined();
    });

    it("should reject empty string", () => {
      const result = validateUserInput("");
      expect(result.isValid).toBe(false);
      expect(result.error).toContain("required");
    });

    it("should reject input > 500 chars", () => {
      const result = validateUserInput("a".repeat(501));
      expect(result.isValid).toBe(false);
      expect(result.error).toContain("too long");
      expect(result.error).toContain("500");
      expect(result.error).toContain("501");
    });

    it("should trim whitespace", () => {
      const result = validateUserInput("  test  ");
      expect(result.isValid).toBe(true);
      expect(result.sanitized).toBe("test");
    });

    it("should reject control characters", () => {
      const result = validateUserInput("test\x00data");
      expect(result.isValid).toBe(false);
      expect(result.error).toContain("control characters");
    });
  });

  // ============================================================================
  // 2. validateProjectName() (3 tests)
  // ============================================================================
  describe("validateProjectName()", () => {
    it("should accept alphanumeric with hyphens", () => {
      const result = validateProjectName("schl-cmdm");
      expect(result.isValid).toBe(true);
      expect(result.sanitized).toBe("schl-cmdm");
    });

    it("should accept slashes for hierarchical names", () => {
      const result = validateProjectName("demo/bookfairs-cptk");
      expect(result.isValid).toBe(true);
      expect(result.sanitized).toBe("demo/bookfairs-cptk");
    });

    it("should reject special characters", () => {
      const result = validateProjectName("project@name");
      expect(result.isValid).toBe(false);
      expect(result.error).toContain("letters, numbers, hyphens, underscores, slashes, and spaces");
    });

    it("should accept spaces for synonym matching", () => {
      const result = validateProjectName("schl cmdm");
      expect(result.isValid).toBe(true);
      expect(result.sanitized).toBe("schl cmdm");
    });

    it("should reject too long project names", () => {
      const result = validateProjectName("a".repeat(201));
      expect(result.isValid).toBe(false);
      expect(result.error).toContain("too long");
    });
  });

  // ============================================================================
  // 3. validateCardName() (3 tests)
  // ============================================================================
  describe("validateCardName()", () => {
    it("should accept valid card names", () => {
      expect(validateCardName("operational").isValid).toBe(true);
      expect(validateCardName("quality").isValid).toBe(true);
      expect(validateCardName("performance").isValid).toBe(true);
      expect(validateCardName("functional").isValid).toBe(true);
      expect(validateCardName("application_info").isValid).toBe(true);
    });

    it("should accept aliases", () => {
      expect(validateCardName("code_quality").isValid).toBe(true);
      expect(validateCardName("functional_defects").isValid).toBe(true);
      expect(validateCardName("dashboard").isValid).toBe(true);
      expect(validateCardName("all").isValid).toBe(true);
    });

    it("should reject invalid card names", () => {
      const result = validateCardName("invalid_card");
      expect(result.isValid).toBe(false);
      expect(result.error).toContain("Invalid card name");
    });

    it("should normalize to lowercase", () => {
      const result = validateCardName("OPERATIONAL");
      expect(result.isValid).toBe(true);
      expect(result.sanitized).toBe("operational");
    });
  });

  // ============================================================================
  // 4. validateTimePeriod() (4 tests)
  // ============================================================================
  describe("validateTimePeriod()", () => {
    it("should accept positive integers", () => {
      expect(validateTimePeriod(30).isValid).toBe(true);
      expect(validateTimePeriod(1).isValid).toBe(true);
      expect(validateTimePeriod(730).isValid).toBe(true);
    });

    it("should accept 'NA'", () => {
      const result = validateTimePeriod("NA");
      expect(result.isValid).toBe(true);
      expect(result.sanitized).toBe("NA");
    });

    it("should reject negative numbers", () => {
      expect(validateTimePeriod(-5).isValid).toBe(false);
    });

    it("should reject > 730 days", () => {
      const result = validateTimePeriod(1000);
      expect(result.isValid).toBe(false);
      expect(result.error).toContain("730");
      expect(result.error).toContain("2 years");
    });

    it("should reject non-integer numbers", () => {
      const result = validateTimePeriod(30.5);
      expect(result.isValid).toBe(false);
      expect(result.error).toContain("positive integer");
    });
  });

  // ============================================================================
  // 5. validateEmail() (3 tests)
  // ============================================================================
  describe("validateEmail()", () => {
    it("should accept valid email", () => {
      expect(validateEmail("user@example.com").isValid).toBe(true);
      expect(validateEmail("test.user@company.org").isValid).toBe(true);
    });

    it("should reject invalid format", () => {
      expect(validateEmail("not-an-email").isValid).toBe(false);
      expect(validateEmail("@example.com").isValid).toBe(false);
      expect(validateEmail("user@").isValid).toBe(false);
    });

    it("should normalize to lowercase", () => {
      const result = validateEmail("User@Example.COM");
      expect(result.isValid).toBe(true);
      expect(result.sanitized).toBe("user@example.com");
    });

    it("should reject empty email", () => {
      const result = validateEmail("");
      expect(result.isValid).toBe(false);
    });
  });
});
