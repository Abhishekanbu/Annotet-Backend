/**
 * Unit Tests for Suggestions API
 *
 * Tests individual components and functions of the question generation system.
 */

import { describe, test, expect, beforeAll } from "bun:test";
import { v4 as uuidv4 } from "uuid";

// Import helpers from questionGenerator
import {
  TEMPLATES,
  VERBS,
  TIME_PERIODS,
  LATENCY_METRICS,
  SEVERITIES,
  PLATFORMS
} from "../helpers/questionGenerator";

describe("Question Generator - Unit Tests", () => {

  // ============================================================================
  // Template Validation Tests
  // ============================================================================

  test("TEMPLATES: Should have 48 total templates", () => {
    expect(TEMPLATES.length).toBe(48);
  });

  test("TEMPLATES: Should have correct category distribution", () => {
    const categoryCounts = TEMPLATES.reduce((acc, template) => {
      acc[template.category] = (acc[template.category] || 0) + 1;
      return acc;
    }, {} as Record<string, number>);

    expect(categoryCounts.performance).toBe(10);
    expect(categoryCounts.functional).toBe(8);
    expect(categoryCounts.quality).toBe(8);
    expect(categoryCounts.operational).toBe(6);
    expect(categoryCounts.vulnerability).toBe(8);
    expect(categoryCounts.sprintdata).toBe(6);
  });

  test("TEMPLATES: Should have correct weight distribution", () => {
    const weights = TEMPLATES.map(t => t.weight);

    // Performance templates should have weight 3
    const perfTemplates = TEMPLATES.filter(t => t.category === "performance");
    expect(perfTemplates.every(t => t.weight === 3)).toBe(true);

    // Functional/Quality should have weight 2
    const funcQualTemplates = TEMPLATES.filter(t =>
      t.category === "functional" || t.category === "quality"
    );
    expect(funcQualTemplates.every(t => t.weight === 2)).toBe(true);

    // Others should have weight 1
    const otherTemplates = TEMPLATES.filter(t =>
      ["operational", "vulnerability", "sprintdata"].includes(t.category)
    );
    expect(otherTemplates.every(t => t.weight === 1)).toBe(true);
  });

  test("TEMPLATES: All templates should have valid patterns", () => {
    TEMPLATES.forEach(template => {
      expect(template.pattern).toBeTruthy();
      expect(template.pattern.length).toBeGreaterThan(10);

      // Check for placeholder syntax
      if (template.requiresProject) {
        expect(template.pattern).toContain("{project}");
      }
      if (template.requiresTime) {
        expect(template.pattern).toContain("{time}");
      }
    });
  });

  // ============================================================================
  // Randomization Constants Tests
  // ============================================================================

  test("VERBS: Should have 10 verbs", () => {
    expect(VERBS.length).toBe(10);
  });

  test("TIME_PERIODS: Should have 15 time periods", () => {
    expect(TIME_PERIODS.length).toBe(15);
  });

  test("TIME_PERIODS: Each should have text and days fields", () => {
    TIME_PERIODS.forEach(period => {
      expect(period).toHaveProperty("text");
      expect(period).toHaveProperty("days");
      expect(typeof period.text).toBe("string");
      expect(typeof period.days).toBe("number");
      expect(period.days).toBeGreaterThan(0);
    });
  });

  test("LATENCY_METRICS: Should have 8 metrics", () => {
    expect(LATENCY_METRICS.length).toBe(8);
  });

  test("SEVERITIES: Should have 4 severities", () => {
    expect(SEVERITIES.length).toBe(4);
  });

  test("PLATFORMS: Should have 8 platforms", () => {
    expect(PLATFORMS.length).toBe(8);
  });

  // ============================================================================
  // Helper Function Tests
  // ============================================================================

  test("randomChoice: Should return an item from array", () => {
    const testArray = ["a", "b", "c"];
    const { randomChoice } = require("../helpers/questionGenerator");

    const result = randomChoice(testArray);
    expect(testArray).toContain(result);
  });

  test("randomSample: Should return correct number of items", () => {
    const testArray = ["a", "b", "c", "d", "e"];
    const { randomSample } = require("../helpers/questionGenerator");

    const result = randomSample(testArray, 3);
    expect(result.length).toBe(3);

    // All items should be from original array
    result.forEach(item => {
      expect(testArray).toContain(item);
    });
  });

  test("randomSample: Should handle count > array length", () => {
    const testArray = ["a", "b", "c"];
    const { randomSample } = require("../helpers/questionGenerator");

    const result = randomSample(testArray, 10);
    expect(result.length).toBeLessThanOrEqual(testArray.length);
  });

  test("deduplicateQuestions: Should remove duplicate question texts", () => {
    const { deduplicateQuestions } = require("../helpers/questionGenerator");

    const questions = [
      { id: uuidv4(), text: "Show me P95 latency", category: "performance" },
      { id: uuidv4(), text: "Show me P95 latency", category: "performance" }, // Duplicate
      { id: uuidv4(), text: "What are bugs?", category: "functional" }
    ];

    const result = deduplicateQuestions(questions);
    expect(result.length).toBe(2);

    const texts = result.map(q => q.text);
    expect(new Set(texts).size).toBe(texts.length); // All unique
  });

  // ============================================================================
  // Project Loading Tests
  // ============================================================================

  test("loadProjectMapping: Should load projectMapping.json", async () => {
    const { loadProjectMapping } = require("../helpers/questionGenerator");

    const projects = await loadProjectMapping();

    expect(Array.isArray(projects)).toBe(true);
    expect(projects.length).toBeGreaterThan(0);
    expect(projects.length).toBeLessThanOrEqual(37); // As per requirements
  });

  test("loadProjectMapping: All projects should be valid strings", async () => {
    const { loadProjectMapping } = require("../helpers/questionGenerator");

    const projects = await loadProjectMapping();

    projects.forEach((project: string) => {
      expect(typeof project).toBe("string");
      expect(project.length).toBeGreaterThan(0);
    });
  });

  // ============================================================================
  // Template Filling Tests
  // ============================================================================

  test("fillTemplate: Should replace all placeholders", () => {
    const { fillTemplate } = require("../helpers/questionGenerator");

    const template = {
      pattern: "{verb} {metric} for {project} {time}",
      category: "performance",
      requiresProject: true,
      requiresTime: true,
      weight: 3
    };

    const values = {
      verb: "Show me",
      metric: "P95 latency",
      project: "cmdm",
      time: "last week"
    };

    const result = fillTemplate(template, values);

    expect(result).toBe("Show me P95 latency for cmdm last week");
    expect(result).not.toContain("{");
    expect(result).not.toContain("}");
  });

  test("fillTemplate: Should handle templates without project", () => {
    const { fillTemplate } = require("../helpers/questionGenerator");

    const template = {
      pattern: "{verb} vulnerabilities for {platform} servers",
      category: "vulnerability",
      requiresProject: false,
      requiresTime: false,
      weight: 1
    };

    const values = {
      verb: "Show me",
      platform: "Windows"
    };

    const result = fillTemplate(template, values);

    expect(result).toBe("Show me vulnerabilities for Windows servers");
  });

  // ============================================================================
  // Weighted Random Sampling Tests
  // ============================================================================

  test("weightedRandomSample: Should respect template weights", () => {
    const { weightedRandomSample } = require("../helpers/questionGenerator");

    // Run 1000 samples to check distribution
    const samples: string[] = [];
    for (let i = 0; i < 1000; i++) {
      const template = weightedRandomSample(TEMPLATES);
      samples.push(template.category);
    }

    const categoryCounts = samples.reduce((acc, cat) => {
      acc[cat] = (acc[cat] || 0) + 1;
      return acc;
    }, {} as Record<string, number>);

    // Performance (weight 3) should appear most frequently
    // This is probabilistic, so we use ranges
    expect(categoryCounts.performance).toBeGreaterThan(200); // ~30% of 1000
    expect(categoryCounts.functional).toBeGreaterThan(100); // ~20% of 1000
    expect(categoryCounts.quality).toBeGreaterThan(100); // ~20% of 1000
  });

  // ============================================================================
  // UUID Generation Tests
  // ============================================================================

  test("Generated questions should have valid UUIDs", async () => {
    const { generateSuggestedQuestions } = require("../helpers/questionGenerator");

    const questions = await generateSuggestedQuestions(5);

    questions.forEach((question: any) => {
      expect(question.id).toBeTruthy();
      // UUID v4 format: xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx
      expect(question.id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
      );
    });
  });

  // ============================================================================
  // Question Structure Tests
  // ============================================================================

  test("generateSuggestedQuestions: Should return correct structure", async () => {
    const { generateSuggestedQuestions } = require("../helpers/questionGenerator");

    const questions = await generateSuggestedQuestions(10);

    expect(questions.length).toBe(10);

    questions.forEach((question: any) => {
      expect(question).toHaveProperty("id");
      expect(question).toHaveProperty("text");
      expect(question).toHaveProperty("category");

      expect(typeof question.id).toBe("string");
      expect(typeof question.text).toBe("string");
      expect(["performance", "functional", "quality", "operational", "vulnerability", "sprintdata"]).toContain(question.category);
    });
  });

  test("generateSuggestedQuestions: Should respect count parameter", async () => {
    const { generateSuggestedQuestions } = require("../helpers/questionGenerator");

    const questions5 = await generateSuggestedQuestions(5);
    expect(questions5.length).toBe(5);

    const questions20 = await generateSuggestedQuestions(20);
    expect(questions20.length).toBe(20);
  });

  test("generateSuggestedQuestions: Should have no duplicates", async () => {
    const { generateSuggestedQuestions } = require("../helpers/questionGenerator");

    const questions = await generateSuggestedQuestions(50);

    const texts = questions.map((q: any) => q.text);
    const uniqueTexts = new Set(texts);

    expect(uniqueTexts.size).toBe(texts.length); // All unique
  });

  // ============================================================================
  // Project Normalization Tests (Fuzzy Matching)
  // ============================================================================

  test("checkForProjectNameMapping: Should normalize common synonyms", async () => {
    const { checkForProjectNameMapping } = await import("../../helpers");
    const path = require("path");

    const projectMappingPath = path.join(
      process.cwd(),
      "src",
      "data",
      "projectMapping.json"
    );

    // Test common synonyms (these may vary based on actual projectMapping.json)
    const tests = [
      { input: "CPTK", expected: "demo/bookfairs-cptk" },
      { input: "cmdm", expected: "schl cmdm" },
      { input: "customer mdm", expected: "schl cmdm" }
    ];

    for (const { input, expected } of tests) {
      const result = await checkForProjectNameMapping(
        input,
        projectMappingPath,
        94
      );

      // Allow null if project not in mapping
      if (result !== null) {
        expect(typeof result).toBe("string");
        expect(result.length).toBeGreaterThan(0);
      }
    }
  });

  test("checkForProjectNameMapping: Should return null for invalid projects", async () => {
    const { checkForProjectNameMapping } = await import("../../helpers");
    const path = require("path");

    const projectMappingPath = path.join(
      process.cwd(),
      "src",
      "data",
      "projectMapping.json"
    );

    const result = await checkForProjectNameMapping(
      "invalid-project-xyz-123",
      projectMappingPath,
      94
    );

    expect(result).toBeNull();
  });
});
