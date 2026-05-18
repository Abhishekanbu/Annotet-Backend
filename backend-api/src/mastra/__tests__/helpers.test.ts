/**
 * Unit Tests for helpers.ts
 *
 * Comprehensive tests for all pure helper functions.
 * Bug fixes covered:
 * - #13: statusToStatusColor consistency
 */

import { describe, expect, it } from "bun:test";
import {
  statusToStatusColor,
  getWorstGrade,
  toMarkdownTable,
  transformTableToChart,
  toMarkdownChart,
  transformChartDataToChartJS,
} from "../helpers";

// ============================================================================
// Test Fixtures
// ============================================================================

const MOCK_TABLE_DATA_VALID = {
  format: "table" as const,
  headers: ["application_name", "avg_latency_ms", "metric_type"],
  rows: [
    { application_name: "CMDM API", avg_latency_ms: "1250", metric_type: "service_latency" },
    { application_name: "CPTK Frontend", avg_latency_ms: "890", metric_type: "service_latency" },
    { application_name: "SFDC Proxy", avg_latency_ms: "2100", metric_type: "service_latency" },
  ]
};

const MOCK_TABLE_DATA_EMPTY = {
  format: "table" as const,
  headers: ["application_name", "avg_latency_ms"],
  rows: [] as Record<string, string>[]
};

const MOCK_TABLE_DATA_SINGLE_ROW = {
  format: "table" as const,
  headers: ["name", "value"],
  rows: [{ name: "Test", value: "100" }]
};

const MOCK_TABLE_DATA_NO_NUMERIC = {
  format: "table" as const,
  headers: ["name", "description", "status"],
  rows: [
    { name: "Project A", description: "First project", status: "Active" },
    { name: "Project B", description: "Second project", status: "Inactive" },
  ]
};

const MOCK_CHART_DATA_VALID = {
  format: "chart" as const,
  chartType: "bar" as const,
  labels: ["CMDM", "CPTK", "SFDC"],
  values: [1250, 890, 2100],
  valueColumn: "avg_latency_ms",
  labelColumn: "application_name",
};

const MOCK_CHART_DATA_EMPTY = {
  format: "chart" as const,
  chartType: "bar" as const,
  labels: [] as string[],
  values: [] as number[],
  valueColumn: "value",
  labelColumn: "name",
};

const MOCK_CHART_DATA_PIE = {
  format: "chart" as const,
  chartType: "pie" as const,
  labels: ["Critical", "High", "Medium", "Low"],
  values: [2, 5, 8, 10],
  valueColumn: "count",
  labelColumn: "severity",
};

// ============================================================================
// statusToStatusColor Tests
// ============================================================================

describe("statusToStatusColor", () => {
  describe("standard status colors", () => {
    it("should return green emoji for 'green' status", () => {
      expect(statusToStatusColor("green")).toBe("🟢");
    });

    it("should return yellow emoji for 'yellow' status", () => {
      expect(statusToStatusColor("yellow")).toBe("🟡");
    });

    it("should return red emoji for 'red' status", () => {
      expect(statusToStatusColor("red")).toBe("🔴");
    });
  });

  describe("case insensitivity", () => {
    it("should handle uppercase 'GREEN'", () => {
      expect(statusToStatusColor("GREEN")).toBe("🟢");
    });

    it("should handle mixed case 'Yellow'", () => {
      expect(statusToStatusColor("Yellow")).toBe("🟡");
    });

    it("should handle uppercase 'RED'", () => {
      expect(statusToStatusColor("RED")).toBe("🔴");
    });

    it("should handle mixed case 'GrEeN'", () => {
      expect(statusToStatusColor("GrEeN")).toBe("🟢");
    });
  });

  describe("BUG FIX #13: neutral status indicators", () => {
    it("should return neutral emoji for 'unknown' status", () => {
      expect(statusToStatusColor("unknown")).toBe("⚪");
      expect(statusToStatusColor("Unknown")).toBe("⚪");
    });

    it("should return neutral emoji for 'na' status", () => {
      expect(statusToStatusColor("na")).toBe("⚪");
      expect(statusToStatusColor("NA")).toBe("⚪");
    });

    it("should return neutral emoji for 'error' status", () => {
      expect(statusToStatusColor("error")).toBe("⚪");
      expect(statusToStatusColor("Error")).toBe("⚪");
    });

    it("should return neutral emoji instead of raw string for unknown status", () => {
      // This was the bug - it used to return the raw status string
      expect(statusToStatusColor("<PH>")).toBe("⚪");
      expect(statusToStatusColor("invalid")).toBe("⚪");
      expect(statusToStatusColor("random")).toBe("⚪");
    });
  });

  describe("edge cases", () => {
    it("should return neutral emoji for empty string", () => {
      expect(statusToStatusColor("")).toBe("⚪");
    });

    it("should return neutral emoji for whitespace-only string", () => {
      expect(statusToStatusColor("   ")).toBe("⚪");
    });

    it("should return neutral emoji for status with extra whitespace", () => {
      // Note: the function doesn't trim, so this tests actual behavior
      expect(statusToStatusColor(" green ")).toBe("⚪");
    });

    it("should return neutral emoji for numeric string", () => {
      expect(statusToStatusColor("123")).toBe("⚪");
    });
  });
});

// ============================================================================
// getWorstGrade Tests
// ============================================================================

describe("getWorstGrade", () => {
  describe("empty and null handling", () => {
    it("should return 'Green' for empty array", () => {
      expect(getWorstGrade([])).toBe("Green");
    });

    it("should return 'Green' for null input", () => {
      expect(getWorstGrade(null as unknown as string[])).toBe("Green");
    });

    it("should return 'Green' for undefined input", () => {
      expect(getWorstGrade(undefined as unknown as string[])).toBe("Green");
    });
  });

  describe("single status", () => {
    it("should return 'Green' for single green status", () => {
      expect(getWorstGrade(["green"])).toBe("Green");
    });

    it("should return 'Yellow' for single yellow status", () => {
      expect(getWorstGrade(["yellow"])).toBe("Yellow");
    });

    it("should return 'Red' for single red status", () => {
      expect(getWorstGrade(["red"])).toBe("Red");
    });

    it("should return 'Unknown' for single unknown status", () => {
      expect(getWorstGrade(["unknown"])).toBe("Unknown");
    });
  });

  describe("multiple statuses - worst wins", () => {
    it("should return 'Red' when any status is Red", () => {
      expect(getWorstGrade(["green", "yellow", "red"])).toBe("Red");
    });

    it("should return 'Red' even if Red is first", () => {
      expect(getWorstGrade(["red", "green", "green"])).toBe("Red");
    });

    it("should return 'Red' even if Red is last", () => {
      expect(getWorstGrade(["green", "green", "red"])).toBe("Red");
    });

    it("should return 'Yellow' when worst is Yellow (no Red)", () => {
      expect(getWorstGrade(["green", "yellow", "green"])).toBe("Yellow");
    });

    it("should return 'Green' when all are Green", () => {
      expect(getWorstGrade(["green", "green", "green"])).toBe("Green");
    });
  });

  describe("case sensitivity", () => {
    it("should handle mixed case statuses", () => {
      expect(getWorstGrade(["GREEN", "Yellow", "RED"])).toBe("Red");
    });

    it("should handle uppercase statuses", () => {
      expect(getWorstGrade(["GREEN", "YELLOW"])).toBe("Yellow");
    });

    it("should handle 'Green' (capital G)", () => {
      expect(getWorstGrade(["Green"])).toBe("Green");
    });
  });

  describe("M3 FIX: neutral statuses (grade 0)", () => {
    it("should treat 'unknown' as neutral (does not affect worst)", () => {
      expect(getWorstGrade(["green", "unknown"])).toBe("Green");
    });

    it("should treat 'na' as neutral", () => {
      expect(getWorstGrade(["yellow", "na"])).toBe("Yellow");
    });

    it("should treat 'error' as neutral", () => {
      expect(getWorstGrade(["red", "error"])).toBe("Red");
    });

    it("should return 'Unknown' when all statuses are neutral", () => {
      expect(getWorstGrade(["unknown", "na", "error"])).toBe("Unknown");
    });

    it("should return 'Green' when mixing green and unknown", () => {
      expect(getWorstGrade(["Green", "unknown"])).toBe("Green");
    });
  });

  describe("large arrays", () => {
    it("should handle large arrays efficiently", () => {
      const largeArray = Array(1000).fill("green");
      largeArray[500] = "red"; // One red in the middle
      expect(getWorstGrade(largeArray)).toBe("Red");
    });

    it("should handle array of all yellows", () => {
      const yellowArray = Array(100).fill("yellow");
      expect(getWorstGrade(yellowArray)).toBe("Yellow");
    });
  });
});

// ============================================================================
// toMarkdownTable Tests
// ============================================================================

describe("toMarkdownTable", () => {
  describe("empty and null handling", () => {
    it("should return 'No data available.' for null input", () => {
      expect(toMarkdownTable(null as any)).toBe("No data available.");
    });

    it("should return 'No data available.' for undefined input", () => {
      expect(toMarkdownTable(undefined as any)).toBe("No data available.");
    });

    it("should return 'No data available.' for empty rows", () => {
      expect(toMarkdownTable(MOCK_TABLE_DATA_EMPTY)).toBe("No data available.");
    });

    it("should return 'No data available.' for missing rows property", () => {
      expect(toMarkdownTable({ headers: ["a", "b"] } as any)).toBe("No data available.");
    });
  });

  describe("valid table formatting", () => {
    it("should format table with headers and rows", () => {
      const result = toMarkdownTable(MOCK_TABLE_DATA_VALID);

      // Check that it contains the header line with formatted headers
      expect(result).toContain("Application Name");
      expect(result).toContain("Avg Latency Ms");
      expect(result).toContain("Metric Type");

      // Check it contains pipe characters
      expect(result).toContain("|");

      // Check it contains separator line with dashes
      expect(result).toContain("-");

      // Check it contains data values
      expect(result).toContain("CMDM API");
      expect(result).toContain("1250");
    });

    it("should format single row table", () => {
      const result = toMarkdownTable(MOCK_TABLE_DATA_SINGLE_ROW);

      expect(result).toContain("Name");
      expect(result).toContain("Value");
      expect(result).toContain("Test");
      expect(result).toContain("100");
    });

    it("should format headers with underscores to spaces", () => {
      const tableData = {
        format: "table" as const,
        headers: ["app_name", "total_count", "avg_latency_ms"],
        rows: [{ app_name: "Test", total_count: "10", avg_latency_ms: "500" }]
      };

      const result = toMarkdownTable(tableData);

      expect(result).toContain("App Name");
      expect(result).toContain("Total Count");
      expect(result).toContain("Avg Latency Ms");
    });

    it("should capitalize header words", () => {
      const tableData = {
        format: "table" as const,
        headers: ["name", "value"],
        rows: [{ name: "test", value: "123" }]
      };

      const result = toMarkdownTable(tableData);

      expect(result).toContain("Name");
      expect(result).toContain("Value");
    });
  });

  describe("column width calculation", () => {
    it("should handle cells wider than headers", () => {
      const tableData = {
        format: "table" as const,
        headers: ["id", "description"],
        rows: [{ id: "1", description: "This is a very long description" }]
      };

      const result = toMarkdownTable(tableData);
      expect(result).toContain("This is a very long description");
    });

    it("should handle empty cell values", () => {
      const tableData = {
        format: "table" as const,
        headers: ["name", "value"],
        rows: [{ name: "Test", value: "" }]
      };

      const result = toMarkdownTable(tableData);
      expect(result).toContain("Test");
    });

    it("should handle missing cell values", () => {
      const tableData = {
        format: "table" as const,
        headers: ["name", "value"],
        rows: [{ name: "Test" }] // missing 'value'
      };

      const result = toMarkdownTable(tableData);
      expect(result).toContain("Test");
    });
  });

  describe("multiple rows", () => {
    it("should format multiple rows correctly", () => {
      const result = toMarkdownTable(MOCK_TABLE_DATA_VALID);

      // Should have 3 data rows plus header and separator
      const lines = result.split("\n");
      expect(lines.length).toBe(5); // header + separator + 3 data rows
    });
  });
});

// ============================================================================
// transformTableToChart Tests
// ============================================================================

describe("transformTableToChart", () => {
  describe("successful transformations", () => {
    it("should transform valid table data to chart data", () => {
      const result = transformTableToChart(MOCK_TABLE_DATA_VALID);

      expect(result).not.toBeNull();
      expect(result!.format).toBe("chart");
      expect(result!.chartType).toBe("bar");
      expect(result!.labels).toContain("CMDM API");
      expect(result!.values).toContain(1250);
    });

    it("should detect numeric column for values", () => {
      const result = transformTableToChart(MOCK_TABLE_DATA_VALID);

      expect(result!.valueColumn).toBe("avg_latency_ms");
    });

    it("should prefer application_name for labels", () => {
      const result = transformTableToChart(MOCK_TABLE_DATA_VALID);

      expect(result!.labelColumn).toBe("application_name");
    });

    it("should handle single row table", () => {
      const result = transformTableToChart(MOCK_TABLE_DATA_SINGLE_ROW);

      expect(result).not.toBeNull();
      expect(result!.labels.length).toBe(1);
      expect(result!.values.length).toBe(1);
    });
  });

  describe("label column priority", () => {
    it("should prefer 'application_name' over other columns", () => {
      const tableData = {
        format: "table" as const,
        headers: ["id", "application_name", "value"],
        rows: [{ id: "1", application_name: "App1", value: "100" }]
      };

      const result = transformTableToChart(tableData);
      expect(result!.labelColumn).toBe("application_name");
    });

    it("should use 'app_name' if 'application_name' not present", () => {
      const tableData = {
        format: "table" as const,
        headers: ["app_name", "value"],
        rows: [{ app_name: "App1", value: "100" }]
      };

      const result = transformTableToChart(tableData);
      expect(result!.labelColumn).toBe("app_name");
    });

    it("should use 'name' as fallback", () => {
      const tableData = {
        format: "table" as const,
        headers: ["name", "count"],
        rows: [{ name: "Item1", count: "50" }]
      };

      const result = transformTableToChart(tableData);
      expect(result!.labelColumn).toBe("name");
    });

    it("should use first non-numeric column if no preferred label found", () => {
      const tableData = {
        format: "table" as const,
        headers: ["category", "amount"],
        rows: [{ category: "A", amount: "100" }]
      };

      const result = transformTableToChart(tableData);
      expect(result!.labelColumn).toBe("category");
    });
  });

  describe("null returns", () => {
    it("should return null for empty rows", () => {
      const result = transformTableToChart(MOCK_TABLE_DATA_EMPTY);
      expect(result).toBeNull();
    });

    it("should return null for table with no numeric columns", () => {
      const result = transformTableToChart(MOCK_TABLE_DATA_NO_NUMERIC);
      expect(result).toBeNull();
    });

    it("should return null for empty headers", () => {
      const tableData = {
        format: "table" as const,
        headers: [] as string[],
        rows: [{ a: "1" }]
      };

      const result = transformTableToChart(tableData);
      expect(result).toBeNull();
    });
  });

  describe("numeric parsing", () => {
    it("should parse string numbers correctly", () => {
      const tableData = {
        format: "table" as const,
        headers: ["name", "value"],
        rows: [
          { name: "A", value: "100.5" },
          { name: "B", value: "200" },
        ]
      };

      const result = transformTableToChart(tableData);
      expect(result!.values).toContain(100.5);
      expect(result!.values).toContain(200);
    });

    it("should skip rows with NaN values", () => {
      const tableData = {
        format: "table" as const,
        headers: ["name", "value"],
        rows: [
          { name: "A", value: "100" },
          { name: "B", value: "not-a-number" },
          { name: "C", value: "300" },
        ]
      };

      const result = transformTableToChart(tableData);
      // B should be skipped because "not-a-number" parses to NaN
      expect(result!.values.length).toBe(2);
      expect(result!.values).toContain(100);
      expect(result!.values).toContain(300);
    });
  });
});

// ============================================================================
// toMarkdownChart Tests
// ============================================================================

describe("toMarkdownChart", () => {
  describe("valid chart rendering", () => {
    it("should render ASCII bar chart for valid data", () => {
      const result = toMarkdownChart(MOCK_CHART_DATA_VALID);

      expect(result).toContain("avg_latency_ms");
      expect(result).toContain("CMDM");
      expect(result).toContain("CPTK");
      expect(result).toContain("█"); // Bar character
      expect(result).toContain("```"); // Code block
    });

    it("should show value numbers at end of bars", () => {
      const result = toMarkdownChart(MOCK_CHART_DATA_VALID);

      expect(result).toContain("1250");
      expect(result).toContain("890");
      expect(result).toContain("2100");
    });
  });

  describe("empty data handling", () => {
    it("should return placeholder for empty labels", () => {
      const result = toMarkdownChart(MOCK_CHART_DATA_EMPTY);
      expect(result).toBe("_(No data to display)_");
    });

    it("should return placeholder for empty values", () => {
      const chartData = {
        format: "chart" as const,
        chartType: "bar" as const,
        labels: ["A", "B"],
        values: [] as number[],
        valueColumn: "value",
        labelColumn: "name",
      };

      const result = toMarkdownChart(chartData);
      expect(result).toBe("_(No data to display)_");
    });
  });

  describe("bar scaling", () => {
    it("should scale bars relative to max value", () => {
      const chartData = {
        format: "chart" as const,
        chartType: "bar" as const,
        labels: ["Small", "Large"],
        values: [100, 1000],
        valueColumn: "value",
        labelColumn: "name",
      };

      const result = toMarkdownChart(chartData);

      // Large should have more bars than Small
      const lines = result.split("\n").filter(l => l.includes("█"));
      const smallLine = lines.find(l => l.includes("Small"))!;
      const largeLine = lines.find(l => l.includes("Large"))!;

      const smallBars = (smallLine.match(/█/g) || []).length;
      const largeBars = (largeLine.match(/█/g) || []).length;

      expect(largeBars).toBeGreaterThan(smallBars);
    });

    it("should handle single value", () => {
      const chartData = {
        format: "chart" as const,
        chartType: "bar" as const,
        labels: ["Only"],
        values: [500],
        valueColumn: "value",
        labelColumn: "name",
      };

      const result = toMarkdownChart(chartData);
      // Should contain the bar character (█)
      expect(result).toContain("█");
      expect(result).toContain("500");
    });
  });
});

// ============================================================================
// transformChartDataToChartJS Tests
// ============================================================================

describe("transformChartDataToChartJS", () => {
  describe("basic transformation", () => {
    it("should transform to Chart.js compatible format", () => {
      const result = transformChartDataToChartJS(MOCK_CHART_DATA_VALID);

      expect(result.type).toBe("bar");
      expect(result.data.labels).toEqual(["CMDM", "CPTK", "SFDC"]);
      expect(result.data.datasets).toHaveLength(1);
      expect(result.data.datasets?.[0]?.data).toEqual([1250, 890, 2100]);
    });

    it("should include dataset label from valueColumn", () => {
      const result = transformChartDataToChartJS(MOCK_CHART_DATA_VALID);

      expect(result.data.datasets?.[0]?.label).toBe("avg_latency_ms");
    });

    it("should set chart type from input", () => {
      const result = transformChartDataToChartJS(MOCK_CHART_DATA_PIE as any);

      expect(result.type).toBe("pie");
    });
  });

  describe("styling configuration", () => {
    it("should include backgroundColor in dataset", () => {
      const result = transformChartDataToChartJS(MOCK_CHART_DATA_VALID);

      expect(result.data.datasets?.[0]?.backgroundColor).toBeDefined();
      expect(result.data.datasets?.[0]?.backgroundColor).toContain("rgba");
    });

    it("should include borderColor in dataset", () => {
      const result = transformChartDataToChartJS(MOCK_CHART_DATA_VALID);

      expect(result.data.datasets?.[0]?.borderColor).toBeDefined();
    });

    it("should set borderWidth to 1", () => {
      const result = transformChartDataToChartJS(MOCK_CHART_DATA_VALID);

      expect(result.data.datasets?.[0]?.borderWidth).toBe(1);
    });
  });

  describe("options configuration", () => {
    it("should set responsive to true", () => {
      const result = transformChartDataToChartJS(MOCK_CHART_DATA_VALID);

      expect(result.options.responsive).toBe(true);
    });

    it("should set indexAxis to 'y' for horizontal bars", () => {
      const result = transformChartDataToChartJS(MOCK_CHART_DATA_VALID);

      expect(result.options.indexAxis).toBe("y");
    });

    it("should include legend configuration", () => {
      const result = transformChartDataToChartJS(MOCK_CHART_DATA_VALID);

      expect(result.options.plugins.legend.display).toBe(true);
      expect(result.options.plugins.legend.position).toBe("top");
    });

    it("should include title with valueColumn and labelColumn", () => {
      const result = transformChartDataToChartJS(MOCK_CHART_DATA_VALID);

      expect(result.options.plugins.title.text).toContain("avg_latency_ms");
      expect(result.options.plugins.title.text).toContain("application_name");
    });

    it("should configure x-axis to begin at zero", () => {
      const result = transformChartDataToChartJS(MOCK_CHART_DATA_VALID);

      expect(result.options.scales.x.beginAtZero).toBe(true);
    });
  });

  describe("empty data handling", () => {
    it("should handle empty chart data gracefully", () => {
      const result = transformChartDataToChartJS(MOCK_CHART_DATA_EMPTY);

      expect(result.data.labels).toEqual([]);
      expect(result.data.datasets?.[0]?.data).toEqual([]);
    });
  });
});

// ============================================================================
// Integration Tests
// ============================================================================

describe("helper function integration", () => {
  it("should transform table to chart then to Chart.js format", () => {
    const chartData = transformTableToChart(MOCK_TABLE_DATA_VALID);
    expect(chartData).not.toBeNull();

    const chartJsConfig = transformChartDataToChartJS(chartData!);
    expect(chartJsConfig.type).toBe("bar");
    expect(chartJsConfig.data.labels.length).toBeGreaterThan(0);
  });

  it("should render both markdown table and chart from same data", () => {
    const tableResult = toMarkdownTable(MOCK_TABLE_DATA_VALID);
    const chartData = transformTableToChart(MOCK_TABLE_DATA_VALID);
    const chartResult = chartData ? toMarkdownChart(chartData) : null;

    expect(tableResult).toContain("CMDM API");
    expect(chartResult).toContain("CMDM");
  });
});
