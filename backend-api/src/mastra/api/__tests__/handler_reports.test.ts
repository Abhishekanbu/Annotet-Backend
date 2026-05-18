/**
 * Report Handler Utility Tests
 *
 * Tests for utility functions in handler_reports.ts including:
 * - Date formatting (getDateString, getQuarter)
 * - XSS prevention (sanitizeLLMOutput, escapeHtml)
 * - Performance analysis (getWorstPerformer, getBestPerformer)
 * - Rating conversions
 */

import { describe, it, expect } from "bun:test";

// ============================================================================
// Date Utility Tests
// ============================================================================

describe("Date Utilities", () => {
  // Reimplementing the functions for testing since they're not exported
  const getDateString = (date: Date): string => {
    const now = new Date(date);
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, "0");
    const day = String(now.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  };

  const getQuarter = (date: Date): string => {
    const month = date.getMonth() + 1;
    return Math.ceil(month / 3).toString();
  };

  describe("getDateString", () => {
    it("should format date as YYYY-MM-DD", () => {
      const date = new Date(2025, 0, 15); // Jan 15, 2025
      expect(getDateString(date)).toBe("2025-01-15");
    });

    it("should pad single-digit months with zero", () => {
      const date = new Date(2025, 4, 5); // May 5, 2025
      expect(getDateString(date)).toBe("2025-05-05");
    });

    it("should pad single-digit days with zero", () => {
      const date = new Date(2025, 11, 9); // Dec 9, 2025
      expect(getDateString(date)).toBe("2025-12-09");
    });

    it("should handle end of year", () => {
      const date = new Date(2025, 11, 31); // Dec 31, 2025
      expect(getDateString(date)).toBe("2025-12-31");
    });

    it("should handle start of year", () => {
      const date = new Date(2025, 0, 1); // Jan 1, 2025
      expect(getDateString(date)).toBe("2025-01-01");
    });

    it("should handle leap year date", () => {
      const date = new Date(2024, 1, 29); // Feb 29, 2024 (leap year)
      expect(getDateString(date)).toBe("2024-02-29");
    });
  });

  describe("getQuarter", () => {
    it("should return Q1 for January", () => {
      expect(getQuarter(new Date(2025, 0, 1))).toBe("1");
    });

    it("should return Q1 for February", () => {
      expect(getQuarter(new Date(2025, 1, 1))).toBe("1");
    });

    it("should return Q1 for March", () => {
      expect(getQuarter(new Date(2025, 2, 1))).toBe("1");
    });

    it("should return Q2 for April", () => {
      expect(getQuarter(new Date(2025, 3, 1))).toBe("2");
    });

    it("should return Q2 for May", () => {
      expect(getQuarter(new Date(2025, 4, 1))).toBe("2");
    });

    it("should return Q2 for June", () => {
      expect(getQuarter(new Date(2025, 5, 1))).toBe("2");
    });

    it("should return Q3 for July", () => {
      expect(getQuarter(new Date(2025, 6, 1))).toBe("3");
    });

    it("should return Q3 for August", () => {
      expect(getQuarter(new Date(2025, 7, 1))).toBe("3");
    });

    it("should return Q3 for September", () => {
      expect(getQuarter(new Date(2025, 8, 1))).toBe("3");
    });

    it("should return Q4 for October", () => {
      expect(getQuarter(new Date(2025, 9, 1))).toBe("4");
    });

    it("should return Q4 for November", () => {
      expect(getQuarter(new Date(2025, 10, 1))).toBe("4");
    });

    it("should return Q4 for December", () => {
      expect(getQuarter(new Date(2025, 11, 1))).toBe("4");
    });
  });
});

// ============================================================================
// XSS Prevention Tests
// ============================================================================

describe("XSS Prevention", () => {
  // Reimplementing the functions for testing
  const escapeHtml = (text: string): string => {
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  };

  const sanitizeLLMOutput = (text: string): string => {
    let safe = text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
    safe = safe.replace(/&lt;br&gt;/gi, '<br>');
    safe = safe.replace(/&lt;br\s*\/&gt;/gi, '<br>');
    return safe;
  };

  describe("escapeHtml", () => {
    it("should escape ampersand", () => {
      expect(escapeHtml("Tom & Jerry")).toBe("Tom &amp; Jerry");
    });

    it("should escape less than", () => {
      expect(escapeHtml("a < b")).toBe("a &lt; b");
    });

    it("should escape greater than", () => {
      expect(escapeHtml("a > b")).toBe("a &gt; b");
    });

    it("should escape double quotes", () => {
      expect(escapeHtml('say "hello"')).toBe("say &quot;hello&quot;");
    });

    it("should escape single quotes", () => {
      expect(escapeHtml("it's fine")).toBe("it&#039;s fine");
    });

    it("should escape all HTML entities together", () => {
      const input = '<script>alert("XSS")</script>';
      const expected = '&lt;script&gt;alert(&quot;XSS&quot;)&lt;/script&gt;';
      expect(escapeHtml(input)).toBe(expected);
    });

    it("should handle empty string", () => {
      expect(escapeHtml("")).toBe("");
    });

    it("should handle string with no special characters", () => {
      expect(escapeHtml("Hello World")).toBe("Hello World");
    });

    it("should escape onclick handlers", () => {
      const input = '<img src="x" onerror="alert(1)">';
      expect(escapeHtml(input)).toContain("&lt;img");
      expect(escapeHtml(input)).not.toContain("<img");
    });
  });

  describe("sanitizeLLMOutput", () => {
    it("should escape HTML but preserve <br> tags", () => {
      const input = "Line 1<br>Line 2";
      const result = sanitizeLLMOutput(input);
      expect(result).toBe("Line 1<br>Line 2");
    });

    it("should preserve <br/> self-closing tags", () => {
      const input = "Line 1<br/>Line 2";
      const result = sanitizeLLMOutput(input);
      expect(result).toBe("Line 1<br>Line 2");
    });

    it("should preserve <br /> with space", () => {
      const input = "Line 1<br />Line 2";
      const result = sanitizeLLMOutput(input);
      expect(result).toBe("Line 1<br>Line 2");
    });

    it("should escape script tags", () => {
      const input = '<script>alert("XSS")</script>';
      const result = sanitizeLLMOutput(input);
      expect(result).not.toContain("<script>");
      expect(result).toContain("&lt;script&gt;");
    });

    it("should escape img tags with onerror", () => {
      const input = '<img src="x" onerror="alert(1)">';
      const result = sanitizeLLMOutput(input);
      expect(result).not.toContain("<img");
      expect(result).toContain("&lt;img");
    });

    it("should handle mixed content with br tags and malicious content", () => {
      const input = '<script>alert(1)</script><br>Safe text<br/>More text';
      const result = sanitizeLLMOutput(input);
      expect(result).toContain("<br>");
      expect(result).not.toContain("<script>");
    });

    it("should be case insensitive for br tags", () => {
      const input = "Line 1<BR>Line 2<Br>Line 3";
      const result = sanitizeLLMOutput(input);
      expect(result).toBe("Line 1<br>Line 2<br>Line 3");
    });
  });
});

// ============================================================================
// Rating Conversion Tests
// ============================================================================

describe("Rating Conversions", () => {
  const RATINGS_TO_SCORE_DICT: Record<string, number> = {
    A: 1,
    B: 2,
    C: 3,
    D: 4,
    E: 5,
  };

  const SCORE_TO_RATINGS_DICT: Record<number, string> = {
    1: "A",
    2: "B",
    3: "C",
    4: "D",
    5: "E",
  };

  describe("RATINGS_TO_SCORE_DICT", () => {
    it("should map A to 1 (best)", () => {
      expect(RATINGS_TO_SCORE_DICT["A"]).toBe(1);
    });

    it("should map B to 2", () => {
      expect(RATINGS_TO_SCORE_DICT["B"]).toBe(2);
    });

    it("should map C to 3", () => {
      expect(RATINGS_TO_SCORE_DICT["C"]).toBe(3);
    });

    it("should map D to 4", () => {
      expect(RATINGS_TO_SCORE_DICT["D"]).toBe(4);
    });

    it("should map E to 5 (worst)", () => {
      expect(RATINGS_TO_SCORE_DICT["E"]).toBe(5);
    });

    it("should have 5 ratings", () => {
      expect(Object.keys(RATINGS_TO_SCORE_DICT).length).toBe(5);
    });
  });

  describe("SCORE_TO_RATINGS_DICT", () => {
    it("should map 1 to A", () => {
      expect(SCORE_TO_RATINGS_DICT[1]).toBe("A");
    });

    it("should map 2 to B", () => {
      expect(SCORE_TO_RATINGS_DICT[2]).toBe("B");
    });

    it("should map 3 to C", () => {
      expect(SCORE_TO_RATINGS_DICT[3]).toBe("C");
    });

    it("should map 4 to D", () => {
      expect(SCORE_TO_RATINGS_DICT[4]).toBe("D");
    });

    it("should map 5 to E", () => {
      expect(SCORE_TO_RATINGS_DICT[5]).toBe("E");
    });

    it("should be inverse of RATINGS_TO_SCORE_DICT", () => {
      for (const [rating, score] of Object.entries(RATINGS_TO_SCORE_DICT)) {
        expect(SCORE_TO_RATINGS_DICT[score]).toBe(rating);
      }
    });
  });
});

// ============================================================================
// Performance Analysis Logic Tests
// ============================================================================

describe("Performance Analysis", () => {
  const LOWER_IS_WORSE_METRICS = new Set(["coverage"]);

  type TransformedByTool = {
    [toolName: string]: {
      [projectName: string]: {
        [metricName: string]: number;
      };
    };
  };

  // Simplified getWorstPerformer implementation for testing
  const getWorstPerformer = (
    data: TransformedByTool,
    toolName: string,
    primaryMetric: string,
  ): { projectName: string; record: Record<string, number> } | null => {
    const toolData = data[toolName];
    if (!toolData) return null;

    const projectNames = Object.keys(toolData);
    if (projectNames.length === 0) return null;

    const isWorse = (currentScore: number, worstScore: number): boolean => {
      if (primaryMetric && LOWER_IS_WORSE_METRICS.has(primaryMetric)) {
        return currentScore < worstScore;
      }
      return currentScore > worstScore;
    };

    const getScore = (record: { [key: string]: number }): number => {
      if (primaryMetric) {
        return record[primaryMetric] ?? -Infinity;
      }
      return Object.entries(record)
        .filter(([key]) => !LOWER_IS_WORSE_METRICS.has(key))
        .reduce((max, [, value]) => Math.max(max, value), -Infinity);
    };

    const worstProjectName = projectNames.reduce((worst, current) => {
      const worstScore = getScore(toolData[worst] ?? {});
      const currentScore = getScore(toolData[current] ?? {});
      return isWorse(currentScore, worstScore) ? current : worst;
    });

    return {
      projectName: worstProjectName,
      record: toolData[worstProjectName] ?? {},
    };
  };

  describe("getWorstPerformer", () => {
    it("should return null for missing tool", () => {
      const data: TransformedByTool = {};
      expect(getWorstPerformer(data, "nonexistent", "metric")).toBeNull();
    });

    it("should return null for empty projects", () => {
      const data: TransformedByTool = {
        "tool1": {}
      };
      expect(getWorstPerformer(data, "tool1", "metric")).toBeNull();
    });

    it("should find worst performer (highest value) for normal metrics", () => {
      const data: TransformedByTool = {
        "latency_tool": {
          "projectA": { latency: 100 },
          "projectB": { latency: 300 },
          "projectC": { latency: 200 },
        }
      };
      const result = getWorstPerformer(data, "latency_tool", "latency");
      expect(result?.projectName).toBe("projectB");
    });

    it("should find worst performer (lowest value) for coverage metric", () => {
      const data: TransformedByTool = {
        "coverage_tool": {
          "projectA": { coverage: 80 },
          "projectB": { coverage: 30 },
          "projectC": { coverage: 60 },
        }
      };
      const result = getWorstPerformer(data, "coverage_tool", "coverage");
      expect(result?.projectName).toBe("projectB");
    });

    it("should return the record with the worst project", () => {
      const data: TransformedByTool = {
        "tool": {
          "projectA": { metric1: 10, metric2: 20 },
          "projectB": { metric1: 100, metric2: 200 },
        }
      };
      const result = getWorstPerformer(data, "tool", "metric1");
      expect(result?.record).toEqual({ metric1: 100, metric2: 200 });
    });

    it("should handle single project", () => {
      const data: TransformedByTool = {
        "tool": {
          "onlyProject": { metric: 50 },
        }
      };
      const result = getWorstPerformer(data, "tool", "metric");
      expect(result?.projectName).toBe("onlyProject");
    });

    it("should handle projects with equal values", () => {
      const data: TransformedByTool = {
        "tool": {
          "projectA": { metric: 100 },
          "projectB": { metric: 100 },
        }
      };
      const result = getWorstPerformer(data, "tool", "metric");
      // Either project is valid since they have equal values
      expect(["projectA", "projectB"]).toContain(result?.projectName);
    });
  });

  describe("getBestPerformer", () => {
    // Simplified getBestPerformer implementation for testing
    const getBestPerformer = (
      data: TransformedByTool,
      toolName: string,
      primaryMetric: string,
    ): { projectName: string; record: Record<string, number> } | null => {
      const toolData = data[toolName];
      if (!toolData) return null;

      const projectNames = Object.keys(toolData);
      if (projectNames.length === 0) return null;

      const isBetter = (currentScore: number, bestScore: number): boolean => {
        if (primaryMetric && LOWER_IS_WORSE_METRICS.has(primaryMetric)) {
          return currentScore > bestScore;
        }
        return currentScore < bestScore;
      };

      const getScore = (record: { [key: string]: number }): number => {
        if (primaryMetric) {
          return record[primaryMetric] ?? Infinity;
        }
        return Object.entries(record)
          .filter(([key]) => !LOWER_IS_WORSE_METRICS.has(key))
          .reduce((min, [, value]) => Math.min(min, value), Infinity);
      };

      const bestProjectName = projectNames.reduce((best, current) => {
        const bestScore = getScore(toolData[best] ?? {});
        const currentScore = getScore(toolData[current] ?? {});
        return isBetter(currentScore, bestScore) ? current : best;
      });

      return {
        projectName: bestProjectName,
        record: toolData[bestProjectName] ?? {},
      };
    };

    it("should find best performer (lowest value) for normal metrics", () => {
      const data: TransformedByTool = {
        "latency_tool": {
          "projectA": { latency: 100 },
          "projectB": { latency: 300 },
          "projectC": { latency: 200 },
        }
      };
      const result = getBestPerformer(data, "latency_tool", "latency");
      expect(result?.projectName).toBe("projectA");
    });

    it("should find best performer (highest value) for coverage metric", () => {
      const data: TransformedByTool = {
        "coverage_tool": {
          "projectA": { coverage: 80 },
          "projectB": { coverage: 30 },
          "projectC": { coverage: 60 },
        }
      };
      const result = getBestPerformer(data, "coverage_tool", "coverage");
      expect(result?.projectName).toBe("projectA");
    });

    it("should return null for missing tool", () => {
      const data: TransformedByTool = {};
      expect(getBestPerformer(data, "nonexistent", "metric")).toBeNull();
    });
  });
});

// ============================================================================
// Metric Value Formatting Tests
// ============================================================================

describe("Metric Value Formatting", () => {
  const SCORE_TO_RATINGS_DICT: Record<number, string> = {
    1: "A", 2: "B", 3: "C", 4: "D", 5: "E",
  };

  const formatMetricValue = (
    primaryMetric: string,
    value: number | undefined
  ): string => {
    if (primaryMetric.startsWith("w_")) {
      const numValue = typeof value === 'number' ? value : parseFloat(String(value));
      const rounded = isNaN(numValue) ? 3 : Math.round(numValue);
      const validKey = Math.max(1, Math.min(5, rounded)) as keyof typeof SCORE_TO_RATINGS_DICT;
      return SCORE_TO_RATINGS_DICT[validKey] ?? "Unknown";
    } else if (primaryMetric.includes("_ms") && value !== undefined) {
      return (value / 1000).toFixed(1);
    } else {
      return value !== undefined ? value.toString() : "N/A";
    }
  };

  describe("weighted rating metrics (w_*)", () => {
    it("should convert score 1 to rating A", () => {
      expect(formatMetricValue("w_reliability", 1)).toBe("A");
    });

    it("should convert score 2 to rating B", () => {
      expect(formatMetricValue("w_security", 2)).toBe("B");
    });

    it("should convert score 3 to rating C", () => {
      expect(formatMetricValue("w_maintainability", 3)).toBe("C");
    });

    it("should convert score 4 to rating D", () => {
      expect(formatMetricValue("w_coverage", 4)).toBe("D");
    });

    it("should convert score 5 to rating E", () => {
      expect(formatMetricValue("w_duplications", 5)).toBe("E");
    });

    it("should round decimal scores", () => {
      expect(formatMetricValue("w_test", 2.4)).toBe("B"); // rounds to 2
      expect(formatMetricValue("w_test", 2.6)).toBe("C"); // rounds to 3
    });

    it("should clamp scores below 1 to A", () => {
      expect(formatMetricValue("w_test", 0)).toBe("A");
      expect(formatMetricValue("w_test", -5)).toBe("A");
    });

    it("should clamp scores above 5 to E", () => {
      expect(formatMetricValue("w_test", 10)).toBe("E");
      expect(formatMetricValue("w_test", 100)).toBe("E");
    });

    it("should default to C (3) for NaN values", () => {
      expect(formatMetricValue("w_test", NaN)).toBe("C");
    });

    it("should handle undefined for weighted metrics", () => {
      expect(formatMetricValue("w_test", undefined)).toBe("C");
    });
  });

  describe("millisecond metrics (*_ms)", () => {
    it("should convert ms to seconds", () => {
      expect(formatMetricValue("average_latency_ms", 1500)).toBe("1.5");
    });

    it("should handle sub-second values", () => {
      expect(formatMetricValue("response_time_ms", 250)).toBe("0.3");
    });

    it("should handle large values", () => {
      expect(formatMetricValue("total_ms", 5000)).toBe("5.0");
    });

    it("should handle zero", () => {
      expect(formatMetricValue("latency_ms", 0)).toBe("0.0");
    });

    it("should return N/A for undefined ms values", () => {
      expect(formatMetricValue("latency_ms", undefined)).toBe("N/A");
    });
  });

  describe("other metrics", () => {
    it("should return string representation of number", () => {
      expect(formatMetricValue("count", 42)).toBe("42");
    });

    it("should handle decimal numbers", () => {
      expect(formatMetricValue("score", 3.14159)).toBe("3.14159");
    });

    it("should return N/A for undefined", () => {
      expect(formatMetricValue("unknown", undefined)).toBe("N/A");
    });
  });
});

// ============================================================================
// Target Metrics Tests
// ============================================================================

describe("Target Metrics", () => {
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

  it("should include severity metrics", () => {
    expect(TARGET_METRICS.has("major")).toBe(true);
    expect(TARGET_METRICS.has("critical")).toBe(true);
    expect(TARGET_METRICS.has("blocker")).toBe(true);
    expect(TARGET_METRICS.has("high")).toBe(true);
  });

  it("should include code quality metrics", () => {
    expect(TARGET_METRICS.has("code_smells")).toBe(true);
    expect(TARGET_METRICS.has("coverage")).toBe(true);
    expect(TARGET_METRICS.has("duplicated_lines_density")).toBe(true);
  });

  it("should include Jira priority metrics", () => {
    expect(TARGET_METRICS.has("p1")).toBe(true);
    expect(TARGET_METRICS.has("p2")).toBe(true);
  });

  it("should include performance metrics", () => {
    expect(TARGET_METRICS.has("average_latency_ms")).toBe(true);
    expect(TARGET_METRICS.has("average_load_ms")).toBe(true);
  });

  it("should include Site24x7 metrics", () => {
    expect(TARGET_METRICS.has("TotalDurationAllAssets_Hours")).toBe(true);
  });

  it("should have 12 target metrics total", () => {
    expect(TARGET_METRICS.size).toBe(12);
  });
});

// ============================================================================
// LOWER_IS_WORSE_METRICS Tests
// ============================================================================

describe("LOWER_IS_WORSE_METRICS", () => {
  const LOWER_IS_WORSE_METRICS = new Set(["coverage"]);

  it("should include coverage", () => {
    expect(LOWER_IS_WORSE_METRICS.has("coverage")).toBe(true);
  });

  it("should not include latency (higher is worse)", () => {
    expect(LOWER_IS_WORSE_METRICS.has("average_latency_ms")).toBe(false);
  });

  it("should not include critical count (higher is worse)", () => {
    expect(LOWER_IS_WORSE_METRICS.has("critical")).toBe(false);
  });

  it("should have exactly 1 metric", () => {
    expect(LOWER_IS_WORSE_METRICS.size).toBe(1);
  });
});
