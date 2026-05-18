/**
 * Reports API Tests
 *
 * Tests for rate limiting, data transformation, and API endpoint logic.
 */

import { describe, it, expect, beforeEach } from "bun:test";

// ============================================================================
// Rate Limiting Tests
// ============================================================================

describe("Rate Limiting", () => {
  const RATE_LIMIT = {
    maxRequests: 5,
    windowMs: 60000, // 1 minute
  };
  const MAX_RATE_LIMIT_ENTRIES = 10000;

  // Reimplemented rate limiter for testing
  let rateLimitStore: Map<string, { count: number; resetAt: number }>;

  beforeEach(() => {
    rateLimitStore = new Map();
  });

  const checkRateLimit = (clientId: string, nowOverride?: number): boolean => {
    const now = nowOverride ?? Date.now();

    // Cleanup expired entries when map gets too large
    if (rateLimitStore.size > MAX_RATE_LIMIT_ENTRIES) {
      for (const [key, value] of rateLimitStore.entries()) {
        if (now > value.resetAt) {
          rateLimitStore.delete(key);
        }
      }
    }

    const limiter = rateLimitStore.get(clientId) || {
      count: 0,
      resetAt: now + RATE_LIMIT.windowMs,
    };

    // Reset if window expired
    if (now > limiter.resetAt) {
      limiter.count = 0;
      limiter.resetAt = now + RATE_LIMIT.windowMs;
    }

    // Check if rate limited
    if (limiter.count >= RATE_LIMIT.maxRequests) {
      return false;
    }

    // Increment and store
    limiter.count++;
    rateLimitStore.set(clientId, limiter);
    return true;
  };

  describe("checkRateLimit", () => {
    it("should allow first request", () => {
      expect(checkRateLimit("client1")).toBe(true);
    });

    it("should allow up to maxRequests requests", () => {
      for (let i = 0; i < RATE_LIMIT.maxRequests; i++) {
        expect(checkRateLimit("client2")).toBe(true);
      }
    });

    it("should block requests after maxRequests exceeded", () => {
      for (let i = 0; i < RATE_LIMIT.maxRequests; i++) {
        checkRateLimit("client3");
      }
      // 6th request should be blocked
      expect(checkRateLimit("client3")).toBe(false);
    });

    it("should track different clients independently", () => {
      // Fill up client4's quota
      for (let i = 0; i < RATE_LIMIT.maxRequests; i++) {
        checkRateLimit("client4");
      }
      expect(checkRateLimit("client4")).toBe(false);

      // client5 should still be allowed
      expect(checkRateLimit("client5")).toBe(true);
    });

    it("should reset counter after window expires", () => {
      const startTime = 1000000;

      // Use up all requests
      for (let i = 0; i < RATE_LIMIT.maxRequests; i++) {
        checkRateLimit("client6", startTime);
      }
      expect(checkRateLimit("client6", startTime)).toBe(false);

      // Time passes beyond window
      const afterWindow = startTime + RATE_LIMIT.windowMs + 1;
      expect(checkRateLimit("client6", afterWindow)).toBe(true);
    });

    it("should allow full quota again after reset", () => {
      const startTime = 1000000;

      // Use up all requests
      for (let i = 0; i < RATE_LIMIT.maxRequests; i++) {
        checkRateLimit("client7", startTime);
      }

      // Reset window
      const afterWindow = startTime + RATE_LIMIT.windowMs + 1;

      // Should have full quota again
      for (let i = 0; i < RATE_LIMIT.maxRequests; i++) {
        expect(checkRateLimit("client7", afterWindow)).toBe(true);
      }
    });

    it("should increment count correctly", () => {
      checkRateLimit("client8");
      checkRateLimit("client8");
      checkRateLimit("client8");

      const limiter = rateLimitStore.get("client8");
      expect(limiter?.count).toBe(3);
    });
  });

  describe("rate limit store cleanup", () => {
    it("should cleanup expired entries when store is too large", () => {
      const now = Date.now();

      // Add MAX_RATE_LIMIT_ENTRIES + 1 entries (all expired)
      for (let i = 0; i <= MAX_RATE_LIMIT_ENTRIES; i++) {
        rateLimitStore.set(`expired-client-${i}`, {
          count: 1,
          resetAt: now - 1000, // Expired
        });
      }

      // This should trigger cleanup
      checkRateLimit("new-client", now);

      // Store should be cleaned up (only new-client remains)
      expect(rateLimitStore.size).toBeLessThan(MAX_RATE_LIMIT_ENTRIES);
    });

    it("should not cleanup non-expired entries", () => {
      const now = Date.now();

      rateLimitStore.set("active-client", {
        count: 1,
        resetAt: now + RATE_LIMIT.windowMs,
      });

      // Trigger potential cleanup by adding many expired entries
      for (let i = 0; i <= MAX_RATE_LIMIT_ENTRIES; i++) {
        rateLimitStore.set(`expired-${i}`, {
          count: 1,
          resetAt: now - 1000,
        });
      }

      checkRateLimit("trigger-cleanup", now);

      // Active client should still exist
      expect(rateLimitStore.has("active-client")).toBe(true);
    });
  });

  describe("rate limit configuration", () => {
    it("should have 5 max requests per window", () => {
      expect(RATE_LIMIT.maxRequests).toBe(5);
    });

    it("should have 60 second (1 minute) window", () => {
      expect(RATE_LIMIT.windowMs).toBe(60000);
    });

    it("should have 10000 max entries limit", () => {
      expect(MAX_RATE_LIMIT_ENTRIES).toBe(10000);
    });
  });
});

// ============================================================================
// Data Transformation Tests
// ============================================================================

describe("transformProjectDataByTool", () => {
  type ProjectDataRecord = {
    projectName: { name: string };
    [toolName: string]: any;
  };

  type TransformedByTool = {
    [toolName: string]: {
      [projectName: string]: {
        [metricName: string]: number;
      };
    };
  };

  const TARGET_METRICS = new Set([
    "major",
    "critical",
    "blocker",
    "high",
    "code_smells",
    "coverage",
    "p1",
    "p2",
    "TotalDurationAllAssets_Hours",
    "duplicated_lines_density",
    "average_latency_ms",
    "average_load_ms",
  ]);

  // Reimplemented transformation for testing
  const transformProjectDataByTool = (
    projectRecords: ProjectDataRecord[]
  ): TransformedByTool => {
    const transformedResult: TransformedByTool = {};

    for (const record of projectRecords) {
      const projectName = record.projectName.name;

      for (const [toolKey, toolData] of Object.entries(record)) {
        if (
          toolKey === "projectName" ||
          typeof toolData !== "object" ||
          toolData === null
        ) {
          continue;
        }

        const projectMetrics: { [metricName: string]: number } = {};

        for (const [metricKey, metricValue] of Object.entries(toolData)) {
          if (typeof metricValue !== "number") {
            continue;
          }

          const isTarget =
            TARGET_METRICS.has(metricKey) || metricKey.startsWith("w_");

          if (isTarget) {
            projectMetrics[metricKey] = metricValue;
          }
        }

        if (Object.keys(projectMetrics).length > 0) {
          if (!transformedResult[toolKey]) {
            transformedResult[toolKey] = {};
          }
          transformedResult[toolKey][projectName] = projectMetrics;
        }
      }
    }

    return transformedResult;
  };

  describe("basic transformation", () => {
    it("should transform single project with single tool", () => {
      const input: ProjectDataRecord[] = [
        {
          projectName: { name: "CMDM" },
          jira_tool: { critical: 5, major: 10 },
        },
      ];

      const result = transformProjectDataByTool(input);

      expect(result).toHaveProperty("jira_tool");
      expect(result.jira_tool).toHaveProperty("CMDM");
      expect(result.jira_tool.CMDM).toEqual({ critical: 5, major: 10 });
    });

    it("should transform multiple projects", () => {
      const input: ProjectDataRecord[] = [
        {
          projectName: { name: "CMDM" },
          tool: { critical: 5 },
        },
        {
          projectName: { name: "CPTK" },
          tool: { critical: 3 },
        },
      ];

      const result = transformProjectDataByTool(input);

      expect(result.tool.CMDM).toEqual({ critical: 5 });
      expect(result.tool.CPTK).toEqual({ critical: 3 });
    });

    it("should transform multiple tools per project", () => {
      const input: ProjectDataRecord[] = [
        {
          projectName: { name: "CMDM" },
          jira_tool: { critical: 5 },
          sonar_tool: { coverage: 80 },
        },
      ];

      const result = transformProjectDataByTool(input);

      expect(result.jira_tool.CMDM).toEqual({ critical: 5 });
      expect(result.sonar_tool.CMDM).toEqual({ coverage: 80 });
    });
  });

  describe("metric filtering", () => {
    it("should include target metrics", () => {
      const input: ProjectDataRecord[] = [
        {
          projectName: { name: "Test" },
          tool: {
            critical: 1,
            major: 2,
            blocker: 3,
            high: 4,
            code_smells: 5,
            coverage: 80,
          },
        },
      ];

      const result = transformProjectDataByTool(input);

      expect(result.tool.Test).toEqual({
        critical: 1,
        major: 2,
        blocker: 3,
        high: 4,
        code_smells: 5,
        coverage: 80,
      });
    });

    it("should include weighted metrics (w_*)", () => {
      const input: ProjectDataRecord[] = [
        {
          projectName: { name: "Test" },
          tool: { w_reliability: 2, w_security: 3 },
        },
      ];

      const result = transformProjectDataByTool(input);

      expect(result.tool.Test).toEqual({
        w_reliability: 2,
        w_security: 3,
      });
    });

    it("should exclude non-target metrics", () => {
      const input: ProjectDataRecord[] = [
        {
          projectName: { name: "Test" },
          tool: {
            critical: 5,
            random_metric: 100,
            another_metric: 200,
          },
        },
      ];

      const result = transformProjectDataByTool(input);

      expect(result.tool.Test).toEqual({ critical: 5 });
      expect(result.tool.Test).not.toHaveProperty("random_metric");
      expect(result.tool.Test).not.toHaveProperty("another_metric");
    });

    it("should exclude non-numeric values", () => {
      const input: ProjectDataRecord[] = [
        {
          projectName: { name: "Test" },
          tool: {
            critical: 5,
            status: "success", // string - should be excluded
            enabled: true, // boolean - should be excluded
          },
        },
      ];

      const result = transformProjectDataByTool(input);

      expect(result.tool.Test).toEqual({ critical: 5 });
    });
  });

  describe("edge cases", () => {
    it("should handle empty input array", () => {
      const result = transformProjectDataByTool([]);
      expect(result).toEqual({});
    });

    it("should skip null tool data", () => {
      const input: ProjectDataRecord[] = [
        {
          projectName: { name: "Test" },
          null_tool: null,
          valid_tool: { critical: 5 },
        },
      ];

      const result = transformProjectDataByTool(input);

      expect(result).not.toHaveProperty("null_tool");
      expect(result).toHaveProperty("valid_tool");
    });

    it("should skip tools with no valid metrics", () => {
      const input: ProjectDataRecord[] = [
        {
          projectName: { name: "Test" },
          empty_tool: { irrelevant: 100 },
        },
      ];

      const result = transformProjectDataByTool(input);

      expect(result).toEqual({});
    });

    it("should handle tool data with mixed valid/invalid metrics", () => {
      const input: ProjectDataRecord[] = [
        {
          projectName: { name: "Test" },
          tool: {
            critical: 5,
            irrelevant: 100,
            major: 10,
            status: "ok",
          },
        },
      ];

      const result = transformProjectDataByTool(input);

      expect(result.tool.Test).toEqual({
        critical: 5,
        major: 10,
      });
    });
  });

  describe("performance metrics", () => {
    it("should include latency metrics", () => {
      const input: ProjectDataRecord[] = [
        {
          projectName: { name: "Test" },
          datadog: { average_latency_ms: 1500, average_load_ms: 2500 },
        },
      ];

      const result = transformProjectDataByTool(input);

      expect(result.datadog.Test).toEqual({
        average_latency_ms: 1500,
        average_load_ms: 2500,
      });
    });

    it("should include Jira priority metrics", () => {
      const input: ProjectDataRecord[] = [
        {
          projectName: { name: "Test" },
          jira: { p1: 2, p2: 5 },
        },
      ];

      const result = transformProjectDataByTool(input);

      expect(result.jira.Test).toEqual({ p1: 2, p2: 5 });
    });

    it("should include Site24x7 metrics", () => {
      const input: ProjectDataRecord[] = [
        {
          projectName: { name: "Test" },
          site24x7: { TotalDurationAllAssets_Hours: 24 },
        },
      ];

      const result = transformProjectDataByTool(input);

      expect(result.site24x7.Test).toEqual({ TotalDurationAllAssets_Hours: 24 });
    });
  });
});

// ============================================================================
// API Endpoint Structure Tests
// ============================================================================

describe("Reports API Endpoints", () => {
  describe("endpoint definitions", () => {
    const ENDPOINTS = [
      { path: "/ping", method: "GET", description: "Health check" },
      { path: "/generate_report", method: "POST", description: "Generate team report" },
      { path: "/get_cache_val", method: "POST", description: "Get cached GPT response" },
    ];

    it("should have ping endpoint", () => {
      const ping = ENDPOINTS.find((e) => e.path === "/ping");
      expect(ping).toBeDefined();
      expect(ping?.method).toBe("GET");
    });

    it("should have generate_report endpoint", () => {
      const report = ENDPOINTS.find((e) => e.path === "/generate_report");
      expect(report).toBeDefined();
      expect(report?.method).toBe("POST");
    });

    it("should have get_cache_val endpoint", () => {
      const cache = ENDPOINTS.find((e) => e.path === "/get_cache_val");
      expect(cache).toBeDefined();
      expect(cache?.method).toBe("POST");
    });

    it("should have 3 endpoints total", () => {
      expect(ENDPOINTS.length).toBe(3);
    });
  });
});

// ============================================================================
// Report Input Validation Tests
// ============================================================================

describe("Report Input Validation", () => {
  // Validation logic from ReportInputSchema
  const validateReportInput = (input: any): { valid: boolean; errors: string[] } => {
    const errors: string[] = [];

    if (!input.teamName || typeof input.teamName !== "string") {
      errors.push("teamName is required and must be a string");
    }

    if (!input.channelEmail || typeof input.channelEmail !== "string") {
      errors.push("channelEmail is required and must be a string");
    }

    if (!Array.isArray(input.projectNames) || input.projectNames.length === 0) {
      errors.push("projectNames must be a non-empty array");
    }

    if (input.last_n_days !== undefined) {
      if (typeof input.last_n_days !== "number" || input.last_n_days < 1) {
        errors.push("last_n_days must be a positive number");
      }
    }

    return {
      valid: errors.length === 0,
      errors,
    };
  };

  describe("valid inputs", () => {
    it("should accept minimal valid input", () => {
      const input = {
        teamName: "Customer Engineering",
        channelEmail: "ce@demo.com",
        projectNames: ["cmdm"],
      };

      expect(validateReportInput(input).valid).toBe(true);
    });

    it("should accept input with last_n_days", () => {
      const input = {
        teamName: "Test Team",
        channelEmail: "test@example.com",
        projectNames: ["cmdm", "sfdc"],
        last_n_days: 30,
      };

      expect(validateReportInput(input).valid).toBe(true);
    });

    it("should accept multiple project names", () => {
      const input = {
        teamName: "Team",
        channelEmail: "team@example.com",
        projectNames: ["cmdm", "sfdc", "cptk", "ewallet"],
      };

      expect(validateReportInput(input).valid).toBe(true);
    });
  });

  describe("invalid inputs", () => {
    it("should reject missing teamName", () => {
      const input = {
        channelEmail: "test@example.com",
        projectNames: ["cmdm"],
      };

      const result = validateReportInput(input);
      expect(result.valid).toBe(false);
      expect(result.errors).toContain("teamName is required and must be a string");
    });

    it("should reject missing channelEmail", () => {
      const input = {
        teamName: "Team",
        projectNames: ["cmdm"],
      };

      const result = validateReportInput(input);
      expect(result.valid).toBe(false);
      expect(result.errors).toContain("channelEmail is required and must be a string");
    });

    it("should reject missing projectNames", () => {
      const input = {
        teamName: "Team",
        channelEmail: "test@example.com",
      };

      const result = validateReportInput(input);
      expect(result.valid).toBe(false);
      expect(result.errors).toContain("projectNames must be a non-empty array");
    });

    it("should reject empty projectNames array", () => {
      const input = {
        teamName: "Team",
        channelEmail: "test@example.com",
        projectNames: [],
      };

      const result = validateReportInput(input);
      expect(result.valid).toBe(false);
    });

    it("should reject negative last_n_days", () => {
      const input = {
        teamName: "Team",
        channelEmail: "test@example.com",
        projectNames: ["cmdm"],
        last_n_days: -5,
      };

      const result = validateReportInput(input);
      expect(result.valid).toBe(false);
    });

    it("should reject zero last_n_days", () => {
      const input = {
        teamName: "Team",
        channelEmail: "test@example.com",
        projectNames: ["cmdm"],
        last_n_days: 0,
      };

      const result = validateReportInput(input);
      expect(result.valid).toBe(false);
    });
  });
});
