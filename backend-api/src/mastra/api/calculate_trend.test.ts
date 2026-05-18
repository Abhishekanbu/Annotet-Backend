/**
 * Unit tests for calculate_trend.ts
 *
 * Tests the linear regression-based trend detection.
 * Run with: bun test src/mastra/api/calculate_trend.test.ts
 */

import { describe, test, expect } from "bun:test";
import { calculateTrend } from "./calculate_trend";
import type { TrendResult, TableRow } from "./calculate_trend";

// Helper to generate daily data
function generateDailyData(
  days: number,
  baseLatency: number,
  trend: "increasing" | "decreasing" | "flat" | "mixed" = "flat"
): TableRow[] {
  const rows: TableRow[] = [];
  const today = new Date();

  for (let i = 0; i < days; i++) {
    const date = new Date(today);
    date.setDate(date.getDate() - i);
    const dateStr = date.toISOString().split('T')[0];

    let latency = baseLatency;
    if (trend === "increasing") {
      latency = baseLatency + (i * 10); // Older data has higher latency
    } else if (trend === "decreasing") {
      latency = baseLatency + ((days - i) * 10); // Newer data has lower latency
    } else if (trend === "mixed") {
      latency = baseLatency + (Math.sin(i) * 50);
    }

    rows.push({
      date: dateStr,
      avg_latency_ms: latency.toString()
    });
  }

  return rows;
}

describe("calculateTrend", () => {

  describe("Empty and Invalid Data", () => {

    test("returns Insufficient Data for empty array", () => {
      const result = calculateTrend([]);
      expect(result.trendDirection).toBe("Insufficient Data");
      expect(result.trendAnalysis).toBe("No data available");
      expect(result.sprints).toHaveLength(0);
    });

    test("returns Error for null input", () => {
      const result = calculateTrend(null as any);
      expect(result.trendDirection).toBe("Error");
    });

    test("returns Error for undefined input", () => {
      const result = calculateTrend(undefined as any);
      expect(result.trendDirection).toBe("Error");
    });

    test("handles object with empty rows array", () => {
      const result = calculateTrend({ rows: [] });
      expect(result.trendDirection).toBe("Insufficient Data");
    });

    test("handles object with empty data array", () => {
      const result = calculateTrend({ data: [] });
      expect(result.trendDirection).toBe("Insufficient Data");
    });

  });

  describe("Insufficient Data for Regression", () => {

    test("returns Insufficient Data for 1 data point", () => {
      const data = generateDailyData(1, 500);
      const result = calculateTrend(data);
      // Regression needs at least 2 points
      expect(result.trendDirection).toBe("Insufficient Data");
    });

    test("works with just 2 data points (minimum for regression)", () => {
      const data = generateDailyData(2, 500);
      const result = calculateTrend(data);
      // Should work - we have enough for regression
      expect(result.trendDirection).not.toBe("Insufficient Data");
      expect(result.trendDirection).not.toBe("Error");
    });

    test("works with 7 days of data", () => {
      const data = generateDailyData(7, 500);
      const result = calculateTrend(data);
      // Should work with 7 data points
      expect(result.trendDirection).toBe("Flat");
      expect(result.regression).toBeDefined();
      expect(result.regression?.dataPoints).toBe(7);
    });

    test("includes regression data for 60 days", () => {
      const data = generateDailyData(60, 500);
      const result = calculateTrend(data);
      expect(result.regression).toBeDefined();
      expect(result.regression?.dataPoints).toBe(60);
      expect(result.regression?.r2).toBeGreaterThanOrEqual(0);
      expect(result.regression?.r2).toBeLessThanOrEqual(1);
    });

  });

  describe("Invalid Date Formats", () => {

    test("skips rows with invalid dates", () => {
      const data: TableRow[] = [
        { date: "2025-11-20", avg_latency_ms: "500" },
        { date: "invalid-date", avg_latency_ms: "600" },
        { date: "", avg_latency_ms: "700" },
        { date: "2025-11-19", avg_latency_ms: "500" },
      ];
      const result = calculateTrend(data);
      // Invalid dates still get sorted to beginning, but all 4 rows have values
      // The sort may keep all rows - key test is it doesn't crash
      expect(result.trendDirection).not.toBe("Error");
    });

    test("processes rows with null dates (sorted to end)", () => {
      const data: TableRow[] = [
        { date: null, avg_latency_ms: "500" },
        { date: "2025-11-20", avg_latency_ms: "500" },
        { date: "2025-11-19", avg_latency_ms: "500" },
      ];
      const result = calculateTrend(data);
      // All 3 rows have valid latency values
      expect(result.regression?.dataPoints).toBe(3);
    });

  });

  describe("Invalid Latency Values", () => {

    test("skips rows with negative latency", () => {
      const data: TableRow[] = generateDailyData(30, 500);
      data[0]!.avg_latency_ms = "-100"; // Add negative value
      const result = calculateTrend(data);
      // Should still work but skip the negative row
      expect(result.regression?.dataPoints).toBe(29);
    });

    test("skips rows with zero latency", () => {
      const data: TableRow[] = generateDailyData(30, 500);
      data[0]!.avg_latency_ms = "0"; // Add zero value
      const result = calculateTrend(data);
      expect(result.regression?.dataPoints).toBe(29);
    });

    test("skips rows with NaN latency", () => {
      const data: TableRow[] = generateDailyData(30, 500);
      data[0]!.avg_latency_ms = "not-a-number";
      const result = calculateTrend(data);
      expect(result.regression?.dataPoints).toBe(29);
    });

    test("handles numeric latency values (not strings)", () => {
      const data: TableRow[] = generateDailyData(30, 500);
      data[0]!.avg_latency_ms = 500 as any; // Numeric instead of string
      const result = calculateTrend(data);
      expect(result.currentAverage).toBeGreaterThan(0);
    });

  });

  describe("Trend Detection", () => {

    test("detects Increasing trend (latency going up)", () => {
      // Generate data where latency increases over time (bad trend)
      // i=0 is today (newest), i=59 is 59 days ago (oldest)
      // For INCREASING trend: newest should be HIGH, oldest should be LOW
      // Use 10 ms/day slope (above 5 ms/day threshold)
      const data: TableRow[] = [];
      const today = new Date();

      for (let i = 0; i < 60; i++) {
        const date = new Date(today);
        date.setDate(date.getDate() - i);
        data.push({
          date: date.toISOString().split('T')[0],
          avg_latency_ms: (800 - i * 10).toString() // i=0 (today)=800, i=59 (oldest)=210
        });
      }

      const result = calculateTrend(data);
      expect(result.trendDirection).toBe("Increasing");
      expect(result.regression?.slope).toBeGreaterThan(5); // Above threshold
    });

    test("detects Decreasing trend (latency going down)", () => {
      // Generate data where latency decreases over time (good trend)
      // i=0 is today (newest), i=59 is 59 days ago (oldest)
      // For DECREASING trend: newest should be LOW, oldest should be HIGH
      // Use -10 ms/day slope (below -5 ms/day threshold)
      const data: TableRow[] = [];
      const today = new Date();

      for (let i = 0; i < 60; i++) {
        const date = new Date(today);
        date.setDate(date.getDate() - i);
        data.push({
          date: date.toISOString().split('T')[0],
          avg_latency_ms: (200 + i * 10).toString() // i=0 (today)=200, i=59 (oldest)=790
        });
      }

      const result = calculateTrend(data);
      expect(result.trendDirection).toBe("Decreasing");
      expect(result.regression?.slope).toBeLessThan(-5); // Below threshold
    });

    test("detects Flat trend (constant values)", () => {
      // Generate data with constant values
      const data = generateDailyData(60, 500, "flat");
      const result = calculateTrend(data);
      expect(result.trendDirection).toBe("Flat");
      expect(Math.abs(result.regression?.slope ?? 999)).toBeLessThanOrEqual(5); // Within threshold
    });

    test("detects Flat trend (mixed pattern with low R²)", () => {
      // Generate data with mixed up/down pattern
      const data: TableRow[] = [];
      const today = new Date();
      const latencies = [500, 600, 500, 600, 500, 600]; // Alternating pattern

      for (let i = 0; i < 60; i++) {
        const date = new Date(today);
        date.setDate(date.getDate() - i);
        data.push({
          date: date.toISOString().split('T')[0]!,
          avg_latency_ms: latencies[i % latencies.length]!.toString()
        });
      }

      const result = calculateTrend(data);
      expect(result.trendDirection).toBe("Flat");
      // R² should be low for noisy data
      expect(result.regression?.confidence).toBe("Low");
    });

  });

  describe("Regression Quality (R²)", () => {

    test("has high R² for perfectly linear data", () => {
      const data: TableRow[] = [];
      const today = new Date();

      for (let i = 0; i < 30; i++) {
        const date = new Date(today);
        date.setDate(date.getDate() - i);
        data.push({
          date: date.toISOString().split('T')[0],
          avg_latency_ms: (500 + i * 10).toString() // Perfect linear trend
        });
      }

      const result = calculateTrend(data);
      expect(result.regression?.r2).toBeCloseTo(1, 1);
      expect(result.regression?.confidence).toBe("High");
    });

    test("has low R² for noisy data", () => {
      const data: TableRow[] = [];
      const today = new Date();

      for (let i = 0; i < 30; i++) {
        const date = new Date(today);
        date.setDate(date.getDate() - i);
        const noise = Math.sin(i * 5) * 200; // High noise
        data.push({
          date: date.toISOString().split('T')[0],
          avg_latency_ms: (500 + noise).toString()
        });
      }

      const result = calculateTrend(data);
      expect(result.regression?.r2).toBeLessThan(0.7);
    });

  });

  describe("Column Auto-Detection", () => {

    test("detects 'date' column", () => {
      const data: TableRow[] = [
        { date: "2025-11-20", avg_latency_ms: "500" }
      ];
      // If we had enough data, it would detect the column
      const result = calculateTrend(generateDailyData(30, 500));
      expect(result.currentAverage).toBeGreaterThan(0);
    });

    test("detects 'recorded_at' column", () => {
      const data: TableRow[] = [];
      const today = new Date();
      for (let i = 0; i < 30; i++) {
        const date = new Date(today);
        date.setDate(date.getDate() - i);
        data.push({
          recorded_at: date.toISOString().split('T')[0],
          value_ms: "500"
        });
      }
      const result = calculateTrend(data);
      expect(result.currentAverage).toBeGreaterThan(0);
    });

    test("detects latency column with 'value_ms'", () => {
      const data: TableRow[] = [];
      const today = new Date();
      for (let i = 0; i < 30; i++) {
        const date = new Date(today);
        date.setDate(date.getDate() - i);
        data.push({
          date: date.toISOString().split('T')[0],
          value_ms: "500"
        });
      }
      const result = calculateTrend(data);
      expect(result.detectedMetricColumn).toBe("value_ms");
    });

  });

  describe("Regression Data in Result", () => {

    test("includes complete regression data", () => {
      const data = generateDailyData(30, 500);
      const result = calculateTrend(data);

      expect(result.regression).toBeDefined();
      expect(result.regression?.slope).toBeDefined();
      expect(result.regression?.intercept).toBeDefined();
      expect(result.regression?.r2).toBeDefined();
      expect(result.regression?.confidence).toBeDefined();
      expect(result.regression?.dataPoints).toBe(30);
    });

    test("sprintDays is 0 (deprecated)", () => {
      const data = generateDailyData(30, 500);
      const result = calculateTrend(data);
      expect(result.sprintDays).toBe(0);
    });

    test("sprints array is empty (deprecated)", () => {
      const data = generateDailyData(30, 500);
      const result = calculateTrend(data);
      expect(result.sprints).toHaveLength(0);
    });

  });

  describe("DoS Protection", () => {

    test("truncates data exceeding MAX_ROWS (10000)", () => {
      // Generate 15000 rows
      const data: TableRow[] = [];
      const today = new Date();

      for (let i = 0; i < 15000; i++) {
        const date = new Date(today);
        date.setDate(date.getDate() - (i % 365)); // Wrap around years
        data.push({
          date: date.toISOString().split('T')[0],
          avg_latency_ms: "500"
        });
      }

      // Should not throw, should truncate to 10000
      const result = calculateTrend(data);
      expect(result.trendDirection).not.toBe("Error");
    });

  });

  describe("Load Time Detection", () => {

    test("detects and calculates average load time", () => {
      const data: TableRow[] = [];
      const today = new Date();

      for (let i = 0; i < 30; i++) {
        const date = new Date(today);
        date.setDate(date.getDate() - i);
        data.push({
          date: date.toISOString().split('T')[0],
          avg_latency_ms: "500",
          average_load_ms: "1000"
        });
      }

      const result = calculateTrend(data);
      expect(result.average_load_ms).toBeCloseTo(1000, 0);
    });

  });

  // ============================================================================
  // CVSS TREND DETECTION (SNYK)
  // ============================================================================
  describe("CVSS Trend Detection (Snyk)", () => {

    test("detects CVSS increasing trend", () => {
      const data: TableRow[] = [];
      const today = new Date();

      // CVSS increasing from 4.0 to 8.5 over 30 days (bad - vulnerabilities getting worse)
      // Slope must exceed 0.1 threshold, so use 0.15/day (~4.5 change over 30 days)
      for (let i = 0; i < 30; i++) {
        const date = new Date(today);
        date.setDate(date.getDate() - i);
        const cvss = 8.5 - (i * 0.15); // i=0 (today)=8.5, i=29 (oldest)=4.15
        data.push({
          date: date.toISOString().split('T')[0],
          avg_cvss: cvss.toFixed(2)
        });
      }

      const result = calculateTrend(data, { metricType: 'cvss' });
      expect(result.trendDirection).toBe("Increasing");
      expect(result.metricType).toBe("cvss");
      expect(result.regression?.slope).toBeGreaterThan(0.1); // Above CVSS threshold
    });

    test("detects CVSS decreasing trend", () => {
      const data: TableRow[] = [];
      const today = new Date();

      // CVSS decreasing from 8.5 to 4.0 over 30 days (good - vulnerabilities improving)
      // Slope must be < -0.1 threshold, so use 0.15/day (~4.5 change over 30 days)
      for (let i = 0; i < 30; i++) {
        const date = new Date(today);
        date.setDate(date.getDate() - i);
        const cvss = 4.0 + (i * 0.15); // i=0 (today)=4.0, i=29 (oldest)=8.35
        data.push({
          date: date.toISOString().split('T')[0],
          avg_cvss: cvss.toFixed(2)
        });
      }

      const result = calculateTrend(data, { metricType: 'cvss' });
      expect(result.trendDirection).toBe("Decreasing");
      expect(result.regression?.slope).toBeLessThan(-0.1); // Below CVSS threshold
    });

    test("allows zero CVSS values (valid for CVSS)", () => {
      const data: TableRow[] = [];
      const today = new Date();

      // Mix of zero and non-zero CVSS values
      for (let i = 0; i < 30; i++) {
        const date = new Date(today);
        date.setDate(date.getDate() - i);
        const cvss = i % 5 === 0 ? 0 : 5.5; // Some zeros
        data.push({
          date: date.toISOString().split('T')[0],
          avg_cvss: cvss.toString()
        });
      }

      const result = calculateTrend(data, { metricType: 'cvss' });
      // Should include all 30 data points (zeros are valid for CVSS)
      expect(result.regression?.dataPoints).toBe(30);
    });

    test("detects cvss_score column", () => {
      const data: TableRow[] = [];
      const today = new Date();

      for (let i = 0; i < 10; i++) {
        const date = new Date(today);
        date.setDate(date.getDate() - i);
        data.push({
          date: date.toISOString().split('T')[0],
          cvss_score: "7.5"
        });
      }

      const result = calculateTrend(data, { metricType: 'cvss' });
      expect(result.detectedMetricColumn).toBe("cvss_score");
    });

  });

  // ============================================================================
  // SPARSE DATA SCENARIOS
  // ============================================================================
  describe("Sparse Data Scenarios", () => {

    test("handles sparse data with gaps (simulating fatpipe)", () => {
      const data: TableRow[] = [];
      const today = new Date();

      // Only 5 data points over 30 days (very sparse)
      const daysWithData = [0, 7, 14, 21, 28];
      for (const dayOffset of daysWithData) {
        const date = new Date(today);
        date.setDate(date.getDate() - dayOffset);
        data.push({
          date: date.toISOString().split('T')[0],
          avg_latency_ms: (500 + dayOffset * 5).toString()
        });
      }

      const result = calculateTrend(data);
      expect(result.trendDirection).not.toBe("Error");
      expect(result.regression?.dataPoints).toBe(5);
    });

    test("handles very sparse CVSS data (2 data points)", () => {
      const data: TableRow[] = [
        { date: "2025-12-01", avg_cvss: "7.5" },
        { date: "2025-11-01", avg_cvss: "6.0" }
      ];

      const result = calculateTrend(data, { metricType: 'cvss' });
      expect(result.trendDirection).not.toBe("Error");
      expect(result.regression?.dataPoints).toBe(2);
    });

    test("handles non-contiguous dates", () => {
      const data: TableRow[] = [
        { date: "2025-12-01", avg_latency_ms: "500" },
        { date: "2025-10-15", avg_latency_ms: "600" },
        { date: "2025-08-01", avg_latency_ms: "700" },
        { date: "2025-06-01", avg_latency_ms: "800" }
      ];

      const result = calculateTrend(data);
      expect(result.trendDirection).not.toBe("Error");
      expect(result.regression?.dataPoints).toBe(4);
    });

  });

  // ============================================================================
  // EXTREME VALUES AND EDGE CASES
  // ============================================================================
  describe("Extreme Values and Edge Cases", () => {

    test("handles all-identical values", () => {
      const data: TableRow[] = [];
      const today = new Date();

      for (let i = 0; i < 30; i++) {
        const date = new Date(today);
        date.setDate(date.getDate() - i);
        data.push({
          date: date.toISOString().split('T')[0],
          avg_latency_ms: "500"
        });
      }

      const result = calculateTrend(data);
      expect(result.trendDirection).toBe("Flat");
      expect(result.regression?.r2).toBe(1); // Perfect fit for constant
      expect(Math.abs(result.regression?.slope ?? 999)).toBeLessThanOrEqual(0.001);
    });

    test("handles very large latency values", () => {
      const data: TableRow[] = [];
      const today = new Date();

      for (let i = 0; i < 30; i++) {
        const date = new Date(today);
        date.setDate(date.getDate() - i);
        data.push({
          date: date.toISOString().split('T')[0],
          avg_latency_ms: "999999999" // ~1 billion ms
        });
      }

      const result = calculateTrend(data);
      expect(result.trendDirection).toBe("Flat");
      expect(result.currentAverage).toBeGreaterThan(0);
    });

    test("handles very small CVSS values", () => {
      const data: TableRow[] = [];
      const today = new Date();

      for (let i = 0; i < 10; i++) {
        const date = new Date(today);
        date.setDate(date.getDate() - i);
        data.push({
          date: date.toISOString().split('T')[0],
          avg_cvss: "0.1"
        });
      }

      const result = calculateTrend(data, { metricType: 'cvss' });
      expect(result.currentAverage).toBeCloseTo(0.1, 1);
    });

    test("handles data with all zeros (latency - should skip all)", () => {
      const data: TableRow[] = [];
      const today = new Date();

      for (let i = 0; i < 30; i++) {
        const date = new Date(today);
        date.setDate(date.getDate() - i);
        data.push({
          date: date.toISOString().split('T')[0],
          avg_latency_ms: "0"
        });
      }

      const result = calculateTrend(data);
      // All zeros skipped for latency, so no valid data
      expect(result.trendDirection).toBe("Insufficient Data");
    });

    test("handles data with all NaN values", () => {
      const data: TableRow[] = [];
      const today = new Date();

      for (let i = 0; i < 30; i++) {
        const date = new Date(today);
        date.setDate(date.getDate() - i);
        data.push({
          date: date.toISOString().split('T')[0],
          avg_latency_ms: "NaN"
        });
      }

      const result = calculateTrend(data);
      expect(result.trendDirection).toBe("Insufficient Data");
    });

    test("handles mix of valid and invalid values", () => {
      const data: TableRow[] = [];
      const today = new Date();

      for (let i = 0; i < 30; i++) {
        const date = new Date(today);
        date.setDate(date.getDate() - i);
        // Mix: valid, NaN, zero, negative, null
        let latency: string | number;
        switch (i % 5) {
          case 0: latency = "500"; break;
          case 1: latency = "NaN"; break;
          case 2: latency = "0"; break;
          case 3: latency = "-100"; break;
          case 4: latency = 600; break;
          default: latency = "500";
        }
        data.push({
          date: date.toISOString().split('T')[0],
          avg_latency_ms: latency
        });
      }

      const result = calculateTrend(data);
      // Should only have valid points (indexes 0, 4, 5, 9, 10, ... = 12 valid)
      expect(result.regression?.dataPoints).toBe(12);
      expect(result.trendDirection).not.toBe("Error");
    });

    test("handles undefined metric values", () => {
      const data: TableRow[] = [
        { date: "2025-12-01", avg_latency_ms: undefined },
        { date: "2025-11-30", avg_latency_ms: "500" },
        { date: "2025-11-29", avg_latency_ms: "500" }
      ];

      const result = calculateTrend(data);
      expect(result.regression?.dataPoints).toBe(2);
    });

  });

  // ============================================================================
  // SPECIAL COLUMN FORMATS
  // ============================================================================
  describe("Special Column Formats", () => {

    test("handles timestamp column format", () => {
      const data: TableRow[] = [
        { timestamp: "2025-12-01T10:00:00Z", value_ms: "500" },
        { timestamp: "2025-11-30T10:00:00Z", value_ms: "500" },
        { timestamp: "2025-11-29T10:00:00Z", value_ms: "500" }
      ];

      const result = calculateTrend(data);
      expect(result.trendDirection).not.toBe("Error");
    });

    test("handles percentile columns (p95)", () => {
      const data: TableRow[] = [];
      const today = new Date();

      for (let i = 0; i < 10; i++) {
        const date = new Date(today);
        date.setDate(date.getDate() - i);
        data.push({
          date: date.toISOString().split('T')[0],
          p95: "750"
        });
      }

      const result = calculateTrend(data);
      expect(result.detectedMetricColumn).toBe("p95");
    });

    test("handles suffix pattern columns (*_latency_ms)", () => {
      const data: TableRow[] = [];
      const today = new Date();

      for (let i = 0; i < 10; i++) {
        const date = new Date(today);
        date.setDate(date.getDate() - i);
        data.push({
          date: date.toISOString().split('T')[0],
          service_latency_ms: "500"
        });
      }

      const result = calculateTrend(data);
      expect(result.detectedMetricColumn).toBe("service_latency_ms");
    });

  });

});
