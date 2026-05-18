/**
 * Integration tests for CodeQualityAnalysisService
 * Tests code quality analysis with real database data
 */

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { CodeQualityAnalysisService } from "../CodeQualityAnalysisService";

describe("CodeQualityAnalysisService Integration Tests", () => {
  let service: CodeQualityAnalysisService;

  beforeAll(() => {
    if (process.env.RUN_INTEGRATION_TESTS !== "true") {
      console.log("=> Skipping CodeQualityAnalysisService integration tests");
      return;
    }

    if (!process.env.DB_HOST) {
      console.log("=> Skipping - DB_HOST not configured");
      return;
    }

    service = CodeQualityAnalysisService.getInstance();
  });

  afterAll(async () => {
    if (service) {
      await CodeQualityAnalysisService.cleanupAll();
      console.log("=> Service cleanup complete");
    }
  });

  describe("getCodeQualityDataFrame", () => {
    it("should fetch code quality metrics for real application", async () => {
      if (process.env.RUN_INTEGRATION_TESTS !== "true" || !process.env.DB_HOST) {
        return;
      }

      // Test with a real application name (adjust as needed)
      const applicationName = "cmdm";  // Change to actual app name in your DB
      const dataFrame = await service.getCodeQualityDataFrame(applicationName, 6);

      // Verify structure
      expect(dataFrame).toHaveProperty("application_name");
      expect(dataFrame).toHaveProperty("sprint_count");
      expect(dataFrame).toHaveProperty("current_sprint_name");
      expect(dataFrame).toHaveProperty("current_coverage");

      console.log(`✓ Application: ${dataFrame.application_name}`);
      console.log(`✓ Sprints: ${dataFrame.sprint_count}`);
      console.log(`✓ Current Sprint: ${dataFrame.current_sprint_name}`);
      console.log(`✓ Coverage: ${dataFrame.current_coverage}%`);
    }, 30000);
  });

  describe("generateTop3Insights with timeout", () => {
    it("should generate insights with LLM (with timeout protection)", async () => {
      if (process.env.RUN_INTEGRATION_TESTS !== "true" || !process.env.DB_HOST) {
        return;
      }

      if (!process.env.GEMINI_API_KEY && !process.env.OPENAI_API_KEY) {
        console.log("=> Skipping LLM test - no API keys");
        return;
      }

      const dataFrame = await service.getCodeQualityDataFrame("cmdm", 6);

      // This will trigger LLM call with timeout wrapper
      const insights = await service.generateTop3Insights(dataFrame, "gemini-2.5-flash", 60000);

      expect(insights).toHaveProperty("insights");
      expect(insights.insights).toHaveLength(3);
      expect(insights).toHaveProperty("generatedAt");
      expect(insights).toHaveProperty("model");

      console.log(`✓ Generated ${insights.insights.length} insights`);
      insights.insights.forEach((insight, i) => {
        console.log(`  ${i + 1}. ${insight.title}`);
      });
    }, 70000); // 70s timeout
  });

  describe("cleanup method", () => {
    it("should cleanup resources without errors", async () => {
      if (process.env.RUN_INTEGRATION_TESTS !== "true") {
        return;
      }

      const testService = CodeQualityAnalysisService.getInstance();
      await expect(testService.cleanup()).resolves.toBeUndefined();

      console.log("✓ Cleanup successful");
    }, 5000);
  });
});
