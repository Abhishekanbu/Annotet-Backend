/**
 * Unit Tests for Intent Extraction Helper Module
 *
 * Test Coverage:
 * - Module imports and exports
 * - Schema validation
 * - Fuzzy matching logic (mock-based)
 * - Extraction function structure
 *
 * Note: LLM extraction tests require Gemini API access (integration tests)
 */

import { describe, expect, it } from "bun:test";
import { IntentExtractionSchema } from "../intentExtraction";
import type { IntentExtractionResult } from "../intentExtraction";

describe("Intent Extraction Helper - Unit Tests", () => {

  // ============================================================================
  // 1. MODULE EXPORTS
  // ============================================================================
  describe("Module Exports", () => {
    it("should export IntentExtractionSchema", () => {
      expect(IntentExtractionSchema).toBeDefined();
      expect(typeof IntentExtractionSchema.parse).toBe("function");
    });

    it("should export extractIntentWithLLM function", async () => {
      const { extractIntentWithLLM } = await import("../intentExtraction");
      expect(typeof extractIntentWithLLM).toBe("function");
    });

    it("should export applyFuzzyMatching function", async () => {
      const { applyFuzzyMatching } = await import("../intentExtraction");
      expect(typeof applyFuzzyMatching).toBe("function");
    });
  });

  // ============================================================================
  // 2. SCHEMA VALIDATION
  // ============================================================================
  describe("IntentExtractionSchema Validation", () => {
    it("should accept valid extraction result", () => {
      const validResult = {
        projectNames: ["CPTK", "SFDC"],
        metricCategory: "performance",
        timePeriodDays: 30,
      };

      const parsed = IntentExtractionSchema.parse(validResult);
      expect(parsed.projectNames).toEqual(["CPTK", "SFDC"]);
      expect(parsed.metricCategory).toBe("performance");
      expect(parsed.timePeriodDays).toBe(30);
    });

    it("should accept empty project names array", () => {
      const validResult = {
        projectNames: [],
        metricCategory: "NA",
        timePeriodDays: "NA",
      };

      const parsed = IntentExtractionSchema.parse(validResult);
      expect(parsed.projectNames).toEqual([]);
      expect(parsed.metricCategory).toBe("NA");
      expect(parsed.timePeriodDays).toBe("NA");
    });

    it("should accept timePeriodDays as 'NA'", () => {
      const validResult = {
        projectNames: ["CMDM"],
        metricCategory: "functional",
        timePeriodDays: "NA",
      };

      const parsed = IntentExtractionSchema.parse(validResult);
      expect(parsed.timePeriodDays).toBe("NA");
    });

    it("should accept positive integer timePeriodDays", () => {
      const validResult = {
        projectNames: ["CPTK"],
        metricCategory: "quality",
        timePeriodDays: 90,
      };

      const parsed = IntentExtractionSchema.parse(validResult);
      expect(parsed.timePeriodDays).toBe(90);
    });

    it("should reject negative timePeriodDays", () => {
      const invalidResult = {
        projectNames: ["CPTK"],
        metricCategory: "performance",
        timePeriodDays: -10,
      };

      expect(() => IntentExtractionSchema.parse(invalidResult)).toThrow();
    });

    it("should reject zero timePeriodDays", () => {
      const invalidResult = {
        projectNames: ["CPTK"],
        metricCategory: "performance",
        timePeriodDays: 0,
      };

      expect(() => IntentExtractionSchema.parse(invalidResult)).toThrow();
    });

    it("should accept all valid metric categories", () => {
      const categories = ["performance", "functional", "quality", "operational", "vulnerability", "sprintdata", "umbrella", "NA"];

      categories.forEach(category => {
        const result = {
          projectNames: ["test"],
          metricCategory: category,
          timePeriodDays: "NA",
        };

        const parsed = IntentExtractionSchema.parse(result);
        expect(parsed.metricCategory).toBe(category);
      });
    });
  });

  // ============================================================================
  // 2b. PLATFORM NAME SCHEMA VALIDATION
  // ============================================================================
  describe("platformName Schema Validation", () => {
    it("should accept valid platform names for vulnerability queries", () => {
      const validPlatforms = [
        "Linux",
        "Windows",
        "Application",
        "ESX",
        "VMware",
        "AIX",
        "Router",
        "Switch",
        "Firewall",
        "Network",
      ];

      validPlatforms.forEach((platform) => {
        const result = {
          projectNames: [],
          metricCategory: "vulnerability",
          timePeriodDays: "NA",
          platformName: platform,
        };

        const parsed = IntentExtractionSchema.parse(result);
        expect(parsed.platformName).toBe(platform);
      });
    });

    it("should accept undefined platformName", () => {
      const result = {
        projectNames: [],
        metricCategory: "vulnerability",
        timePeriodDays: "NA",
      };

      const parsed = IntentExtractionSchema.parse(result);
      expect(parsed.platformName).toBeUndefined();
    });

    it("should accept platformName with vulnerability category", () => {
      const result = {
        projectNames: [],
        metricCategory: "vulnerability",
        timePeriodDays: "NA",
        platformName: "Linux",
      };

      const parsed = IntentExtractionSchema.parse(result);
      expect(parsed.platformName).toBe("Linux");
      expect(parsed.metricCategory).toBe("vulnerability");
    });

    it("should accept platformName with time period", () => {
      const result = {
        projectNames: [],
        metricCategory: "vulnerability",
        timePeriodDays: 30,
        platformName: "Windows",
      };

      const parsed = IntentExtractionSchema.parse(result);
      expect(parsed.platformName).toBe("Windows");
      expect(parsed.timePeriodDays).toBe(30);
    });

    it("should allow platformName for non-vulnerability category (schema allows, business logic should ignore)", () => {
      const result = {
        projectNames: [],
        metricCategory: "performance",
        timePeriodDays: "NA",
        platformName: "Linux",
      };

      // Schema allows it, but business logic should ignore platformName for non-vulnerability
      const parsed = IntentExtractionSchema.parse(result);
      expect(parsed).toBeDefined();
      expect(parsed.platformName).toBe("Linux");
    });

    it("should accept empty string platformName", () => {
      const result = {
        projectNames: [],
        metricCategory: "vulnerability",
        timePeriodDays: "NA",
        platformName: "",
      };

      const parsed = IntentExtractionSchema.parse(result);
      expect(parsed.platformName).toBe("");
    });

    it("should accept platformName with project names", () => {
      const result = {
        projectNames: ["CPTK"],
        metricCategory: "vulnerability",
        timePeriodDays: "NA",
        platformName: "Linux",
      };

      const parsed = IntentExtractionSchema.parse(result);
      expect(parsed.projectNames).toEqual(["CPTK"]);
      expect(parsed.platformName).toBe("Linux");
    });
  });

  // ============================================================================
  // 3. TYPE DEFINITIONS
  // ============================================================================
  describe("Type Definitions", () => {
    it("should correctly type IntentExtractionResult", () => {
      const result: IntentExtractionResult = {
        projectNames: ["CPTK"],
        metricCategory: "performance",
        timePeriodDays: 30,
      };

      expect(result.projectNames).toBeArrayOfSize(1);
      expect(typeof result.metricCategory).toBe("string");
      expect(typeof result.timePeriodDays).toBe("number");
    });

    it("should allow timePeriodDays as 'NA' in type", () => {
      const result: IntentExtractionResult = {
        projectNames: [],
        metricCategory: "NA",
        timePeriodDays: "NA",
      };

      expect(result.timePeriodDays).toBe("NA");
    });
  });

  // ============================================================================
  // 4. FUZZY MATCHING LOGIC (Lightweight tests)
  // ============================================================================
  describe("Fuzzy Matching Logic", () => {
    it("should return original names when mapping file not found", async () => {
      const { applyFuzzyMatching } = await import("../intentExtraction");

      // Temporarily break the file path to test fallback
      const originalEnv = process.env.PROJECT_NAME_MAPPING_PATH;
      process.env.PROJECT_NAME_MAPPING_PATH = "/nonexistent/path.json";

      const input = ["test-project", "another-project"];
      const result = await applyFuzzyMatching(input);

      // Should return original names as fallback
      expect(result).toEqual(input);

      // Restore env
      process.env.PROJECT_NAME_MAPPING_PATH = originalEnv;
    });

    it("should handle empty array input", async () => {
      const { applyFuzzyMatching } = await import("../intentExtraction");

      const result = await applyFuzzyMatching([]);
      expect(result).toEqual([]);
    });
  });
});
