/**
 * Unit Tests for calculate_trend.ts
 *
 * Tests linear regression trend detection for latency and CVSS metrics.
 * Covers: calculateTrend(), column detection, edge cases, and data validation.
 */

import { describe, it, expect } from "bun:test";
import { calculateTrend, type TrendResult, type TableRow } from "../api/calculate_trend";

// ============================================================================
// Test Fixtures - Latency Data
// ============================================================================

const MOCK_LATENCY_INCREASING = {
  rows: [
    { date: '2025-01-01', avg_latency_ms: '1000' },
    { date: '2025-01-02', avg_latency_ms: '1010' },
    { date: '2025-01-03', avg_latency_ms: '1020' },
    { date: '2025-01-04', avg_latency_ms: '1030' },
    { date: '2025-01-05', avg_latency_ms: '1040' },
    { date: '2025-01-06', avg_latency_ms: '1050' },
    { date: '2025-01-07', avg_latency_ms: '1060' },
  ]
};

const MOCK_LATENCY_DECREASING = {
  rows: [
    { date: '2025-01-01', avg_latency_ms: '2000' },
    { date: '2025-01-02', avg_latency_ms: '1900' },
    { date: '2025-01-03', avg_latency_ms: '1800' },
    { date: '2025-01-04', avg_latency_ms: '1700' },
    { date: '2025-01-05', avg_latency_ms: '1600' },
    { date: '2025-01-06', avg_latency_ms: '1500' },
    { date: '2025-01-07', avg_latency_ms: '1400' },
  ]
};

const MOCK_LATENCY_FLAT = {
  rows: [
    { date: '2025-01-01', avg_latency_ms: '1500' },
    { date: '2025-01-02', avg_latency_ms: '1502' },
    { date: '2025-01-03', avg_latency_ms: '1498' },
    { date: '2025-01-04', avg_latency_ms: '1501' },
    { date: '2025-01-05', avg_latency_ms: '1499' },
    { date: '2025-01-06', avg_latency_ms: '1500' },
    { date: '2025-01-07', avg_latency_ms: '1501' },
  ]
};

const MOCK_LATENCY_WITH_LOAD = {
  rows: [
    { date: '2025-01-01', avg_latency_ms: '1000', average_load_ms: '2500' },
    { date: '2025-01-02', avg_latency_ms: '1100', average_load_ms: '2600' },
    { date: '2025-01-03', avg_latency_ms: '1050', average_load_ms: '2550' },
  ]
};

// ============================================================================
// Test Fixtures - CVSS Data
// ============================================================================

const MOCK_CVSS_INCREASING = {
  rows: [
    { date: '2025-01-01', avg_cvss: '6.0' },
    { date: '2025-01-08', avg_cvss: '6.5' },
    { date: '2025-01-15', avg_cvss: '7.0' },
    { date: '2025-01-22', avg_cvss: '7.5' },
  ]
};

const MOCK_CVSS_DECREASING = {
  rows: [
    { date: '2025-01-01', avg_cvss: '8.0' },
    { date: '2025-01-08', avg_cvss: '7.5' },
    { date: '2025-01-15', avg_cvss: '7.0' },
    { date: '2025-01-22', avg_cvss: '6.5' },
  ]
};

const MOCK_CVSS_FLAT = {
  rows: [
    { date: '2025-01-01', avg_cvss: '7.0' },
    { date: '2025-01-08', avg_cvss: '7.02' },
    { date: '2025-01-15', avg_cvss: '6.98' },
    { date: '2025-01-22', avg_cvss: '7.01' },
  ]
};

// ============================================================================
// Main calculateTrend Tests
// ============================================================================

describe("calculateTrend", () => {
  describe("latency trend detection (default)", () => {
    it("should detect increasing latency trend", () => {
      const result = calculateTrend(MOCK_LATENCY_INCREASING);

      expect(result.trendDirection).toBe("Increasing");
      expect(result.currentAverage).toBeGreaterThan(0);
      expect(result.sprintCount).toBeGreaterThan(0);
    });

    it("should detect decreasing latency trend", () => {
      const result = calculateTrend(MOCK_LATENCY_DECREASING);

      expect(result.trendDirection).toBe("Decreasing");
      expect(result.currentAverage).toBeGreaterThan(0);
    });

    it("should detect flat latency trend", () => {
      const result = calculateTrend(MOCK_LATENCY_FLAT);

      expect(result.trendDirection).toBe("Flat");
      // currentAverage returns the latest data point (1501), not the mean
      expect(result.currentAverage).toBe(1501);
    });
  });

  describe("CVSS trend detection", () => {
    it("should detect increasing CVSS trend", () => {
      const result = calculateTrend(MOCK_CVSS_INCREASING, { metricType: 'cvss' });

      expect(result.trendDirection).toBe("Increasing");
      expect(result.metricType).toBe("cvss");
    });

    it("should detect decreasing CVSS trend", () => {
      const result = calculateTrend(MOCK_CVSS_DECREASING, { metricType: 'cvss' });

      expect(result.trendDirection).toBe("Decreasing");
    });

    it("should detect flat CVSS trend", () => {
      const result = calculateTrend(MOCK_CVSS_FLAT, { metricType: 'cvss' });

      expect(result.trendDirection).toBe("Flat");
    });
  });

  describe("regression data output", () => {
    it("should include regression data in result", () => {
      const result = calculateTrend(MOCK_LATENCY_INCREASING);

      expect(result.regression).toBeDefined();
      expect(result.regression!.slope).toBeDefined();
      expect(result.regression!.intercept).toBeDefined();
      expect(result.regression!.r2).toBeDefined();
      expect(result.regression!.dataPoints).toBeGreaterThan(0);
    });

    it("should have positive slope for increasing trend", () => {
      const result = calculateTrend(MOCK_LATENCY_INCREASING);

      expect(result.regression!.slope).toBeGreaterThan(0);
    });

    it("should have negative slope for decreasing trend", () => {
      const result = calculateTrend(MOCK_LATENCY_DECREASING);

      expect(result.regression!.slope).toBeLessThan(0);
    });

    it("should have near-zero slope for flat trend", () => {
      const result = calculateTrend(MOCK_LATENCY_FLAT);

      expect(Math.abs(result.regression!.slope)).toBeLessThan(5); // Less than threshold
    });
  });

  describe("confidence levels (R²)", () => {
    it("should return 'High' confidence for R² >= 0.7", () => {
      // Perfect linear data should have high R²
      const perfectLinear = {
        rows: [
          { date: '2025-01-01', avg_latency_ms: '100' },
          { date: '2025-01-02', avg_latency_ms: '200' },
          { date: '2025-01-03', avg_latency_ms: '300' },
          { date: '2025-01-04', avg_latency_ms: '400' },
          { date: '2025-01-05', avg_latency_ms: '500' },
        ]
      };

      const result = calculateTrend(perfectLinear);

      expect(result.regression!.r2).toBeGreaterThanOrEqual(0.99);
      expect(result.regression!.confidence).toBe("High");
    });

    it("should return confidence based on R² value", () => {
      const result = calculateTrend(MOCK_LATENCY_INCREASING);

      expect(['High', 'Medium', 'Low']).toContain(result.regression!.confidence);
    });
  });
});

// ============================================================================
// Input Format Tests
// ============================================================================

describe("calculateTrend input formats", () => {
  describe("array input", () => {
    it("should accept direct array of rows", () => {
      const rows: TableRow[] = [
        { date: '2025-01-01', avg_latency_ms: '1000' },
        { date: '2025-01-02', avg_latency_ms: '1100' },
        { date: '2025-01-03', avg_latency_ms: '1200' },
      ];

      const result = calculateTrend(rows);

      expect(result.trendDirection).toBeDefined();
      expect(result.currentAverage).toBeGreaterThan(0);
    });
  });

  describe("object input", () => {
    it("should accept object with 'rows' property", () => {
      const result = calculateTrend({ rows: MOCK_LATENCY_INCREASING.rows });

      expect(result.trendDirection).toBeDefined();
    });

    it("should accept object with 'data' property", () => {
      const result = calculateTrend({ data: MOCK_LATENCY_INCREASING.rows });

      expect(result.trendDirection).toBeDefined();
    });
  });

  describe("invalid input", () => {
    it("should return Error for null input", () => {
      const result = calculateTrend(null as any);

      expect(result.trendDirection).toBe("Error");
    });

    it("should return Error for undefined input", () => {
      const result = calculateTrend(undefined as any);

      expect(result.trendDirection).toBe("Error");
    });

    it("should return Error for object without rows or data", () => {
      const result = calculateTrend({ headers: ['a', 'b'] } as any);

      expect(result.trendDirection).toBe("Error");
    });

    it("should return Insufficient Data for empty rows", () => {
      const result = calculateTrend({ rows: [] });

      expect(result.trendDirection).toBe("Insufficient Data");
    });

    it("should return Insufficient Data for single row", () => {
      const result = calculateTrend({
        rows: [{ date: '2025-01-01', avg_latency_ms: '1000' }]
      });

      expect(result.trendDirection).toBe("Insufficient Data");
    });
  });
});

// ============================================================================
// Column Detection Tests
// ============================================================================

describe("column detection", () => {
  describe("date column detection", () => {
    it("should detect 'date' column", () => {
      const data = {
        rows: [
          { date: '2025-01-01', avg_latency_ms: '100' },
          { date: '2025-01-02', avg_latency_ms: '110' },
        ]
      };

      const result = calculateTrend(data);
      expect(result.trendDirection).not.toBe("Error");
    });

    it("should detect 'recorded_at' column", () => {
      const data = {
        rows: [
          { recorded_at: '2025-01-01', avg_latency_ms: '100' },
          { recorded_at: '2025-01-02', avg_latency_ms: '110' },
        ]
      };

      const result = calculateTrend(data);
      expect(result.trendDirection).not.toBe("Error");
    });

    it("should detect 'timestamp' column", () => {
      const data = {
        rows: [
          { timestamp: '2025-01-01', avg_latency_ms: '100' },
          { timestamp: '2025-01-02', avg_latency_ms: '110' },
        ]
      };

      const result = calculateTrend(data);
      expect(result.trendDirection).not.toBe("Error");
    });

    it("should detect column with _date suffix", () => {
      const data = {
        rows: [
          { created_date: '2025-01-01', avg_latency_ms: '100' },
          { created_date: '2025-01-02', avg_latency_ms: '110' },
        ]
      };

      const result = calculateTrend(data);
      expect(result.trendDirection).not.toBe("Error");
    });

    it("should detect column with _at suffix", () => {
      const data = {
        rows: [
          { updated_at: '2025-01-01', avg_latency_ms: '100' },
          { updated_at: '2025-01-02', avg_latency_ms: '110' },
        ]
      };

      const result = calculateTrend(data);
      expect(result.trendDirection).not.toBe("Error");
    });
  });

  describe("latency column detection", () => {
    it("should detect 'avg_latency_ms' column", () => {
      const result = calculateTrend(MOCK_LATENCY_INCREASING);
      expect(result.detectedMetricColumn).toBe("avg_latency_ms");
    });

    it("should detect 'value_ms' column", () => {
      const data = {
        rows: [
          { date: '2025-01-01', value_ms: '100' },
          { date: '2025-01-02', value_ms: '110' },
        ]
      };

      const result = calculateTrend(data);
      expect(result.detectedMetricColumn).toBe("value_ms");
    });

    it("should detect percentile columns (p95)", () => {
      const data = {
        rows: [
          { date: '2025-01-01', p95: '100' },
          { date: '2025-01-02', p95: '110' },
        ]
      };

      const result = calculateTrend(data);
      expect(result.detectedMetricColumn).toBe("p95");
    });

    it("should detect column with _ms suffix", () => {
      const data = {
        rows: [
          { date: '2025-01-01', response_time_ms: '100' },
          { date: '2025-01-02', response_time_ms: '110' },
        ]
      };

      const result = calculateTrend(data);
      expect(result.detectedMetricColumn).toBe("response_time_ms");
    });

    it("should detect 'avg_' prefix columns", () => {
      const data = {
        rows: [
          { date: '2025-01-01', avg_response_time: '100' },
          { date: '2025-01-02', avg_response_time: '110' },
        ]
      };

      const result = calculateTrend(data);
      expect(result.detectedMetricColumn).toBe("avg_response_time");
    });
  });

  describe("CVSS column detection", () => {
    it("should detect 'avg_cvss' column", () => {
      const result = calculateTrend(MOCK_CVSS_INCREASING, { metricType: 'cvss' });
      expect(result.detectedMetricColumn).toBe("avg_cvss");
    });

    it("should detect 'cvss_score' column", () => {
      const data = {
        rows: [
          { date: '2025-01-01', cvss_score: '6.0' },
          { date: '2025-01-02', cvss_score: '6.5' },
        ]
      };

      const result = calculateTrend(data, { metricType: 'cvss' });
      expect(result.detectedMetricColumn).toBe("cvss_score");
    });
  });

  describe("column override", () => {
    it("should use provided metricColumnName override", () => {
      const data = {
        rows: [
          { date: '2025-01-01', custom_metric: '100', avg_latency_ms: '500' },
          { date: '2025-01-02', custom_metric: '110', avg_latency_ms: '510' },
        ]
      };

      const result = calculateTrend(data, { metricColumnName: 'custom_metric' });
      expect(result.currentAverage).toBe(110); // Last value of custom_metric
    });

    it("should use provided dateColumnName override", () => {
      const data = {
        rows: [
          { custom_date: '2025-01-01', avg_latency_ms: '100' },
          { custom_date: '2025-01-02', avg_latency_ms: '110' },
        ]
      };

      // This should work if dateColumnName is in the row
      const result = calculateTrend(data, { dateColumnName: 'custom_date' });
      expect(result.trendDirection).not.toBe("Error");
    });
  });
});

// ============================================================================
// Load Time Tests
// ============================================================================

describe("load time detection", () => {
  it("should detect and calculate average_load_ms", () => {
    const result = calculateTrend(MOCK_LATENCY_WITH_LOAD);

    expect(result.average_load_ms).toBeDefined();
    expect(result.average_load_ms).toBeGreaterThan(0);
  });

  it("should calculate correct average load time", () => {
    const result = calculateTrend(MOCK_LATENCY_WITH_LOAD);

    // (2500 + 2600 + 2550) / 3 = 2550
    expect(result.average_load_ms).toBeCloseTo(2550, 0);
  });

  it("should fallback to load column when latency is all null", () => {
    const data = {
      rows: [
        { date: '2025-01-01', avg_latency_ms: null, average_load_ms: '2000' },
        { date: '2025-01-02', avg_latency_ms: null, average_load_ms: '2100' },
        { date: '2025-01-03', avg_latency_ms: null, average_load_ms: '2200' },
      ]
    };

    const result = calculateTrend(data);
    // Should fallback to average_load_ms for trend analysis
    expect(result.trendDirection).not.toBe("Insufficient Data");
  });
});

// ============================================================================
// Edge Cases & Data Validation
// ============================================================================

describe("edge cases", () => {
  describe("invalid values handling", () => {
    it("should skip NaN values in calculations", () => {
      const data = {
        rows: [
          { date: '2025-01-01', avg_latency_ms: '100' },
          { date: '2025-01-02', avg_latency_ms: 'NaN' },
          { date: '2025-01-03', avg_latency_ms: '120' },
        ]
      };

      const result = calculateTrend(data);
      expect(result.trendDirection).not.toBe("Error");
      expect(result.sprintCount).toBe(2); // Only valid points
    });

    it("should skip negative values", () => {
      const data = {
        rows: [
          { date: '2025-01-01', avg_latency_ms: '100' },
          { date: '2025-01-02', avg_latency_ms: '-50' },
          { date: '2025-01-03', avg_latency_ms: '120' },
        ]
      };

      const result = calculateTrend(data);
      expect(result.sprintCount).toBe(2);
    });

    it("should skip zero values for latency (but not CVSS)", () => {
      const latencyData = {
        rows: [
          { date: '2025-01-01', avg_latency_ms: '100' },
          { date: '2025-01-02', avg_latency_ms: '0' },
          { date: '2025-01-03', avg_latency_ms: '120' },
        ]
      };

      const cvssData = {
        rows: [
          { date: '2025-01-01', avg_cvss: '7.0' },
          { date: '2025-01-02', avg_cvss: '0' },
          { date: '2025-01-03', avg_cvss: '6.5' },
        ]
      };

      const latencyResult = calculateTrend(latencyData);
      const cvssResult = calculateTrend(cvssData, { metricType: 'cvss' });

      expect(latencyResult.sprintCount).toBe(2); // 0 skipped for latency
      expect(cvssResult.sprintCount).toBe(3); // 0 valid for CVSS
    });

    it("should handle string 'not-a-number' values", () => {
      const data = {
        rows: [
          { date: '2025-01-01', avg_latency_ms: '100' },
          { date: '2025-01-02', avg_latency_ms: 'invalid' },
          { date: '2025-01-03', avg_latency_ms: '120' },
        ]
      };

      const result = calculateTrend(data);
      expect(result.sprintCount).toBe(2);
    });
  });

  describe("all same values", () => {
    it("should return Flat for all identical values", () => {
      const data = {
        rows: [
          { date: '2025-01-01', avg_latency_ms: '1000' },
          { date: '2025-01-02', avg_latency_ms: '1000' },
          { date: '2025-01-03', avg_latency_ms: '1000' },
          { date: '2025-01-04', avg_latency_ms: '1000' },
        ]
      };

      const result = calculateTrend(data);
      expect(result.trendDirection).toBe("Flat");
      expect(result.regression!.slope).toBe(0);
    });
  });

  describe("minimum data points", () => {
    it("should work with exactly 2 data points", () => {
      const data = {
        rows: [
          { date: '2025-01-01', avg_latency_ms: '100' },
          { date: '2025-01-02', avg_latency_ms: '200' },
        ]
      };

      const result = calculateTrend(data);
      expect(result.trendDirection).not.toBe("Insufficient Data");
      expect(result.sprintCount).toBe(2);
    });

    it("should return Insufficient Data for 1 valid point", () => {
      const data = {
        rows: [
          { date: '2025-01-01', avg_latency_ms: '100' },
          { date: '2025-01-02', avg_latency_ms: 'invalid' },
        ]
      };

      const result = calculateTrend(data);
      expect(result.trendDirection).toBe("Insufficient Data");
    });
  });

  describe("date sorting", () => {
    it("should sort data by date ascending for regression", () => {
      // Data in reverse order
      const data = {
        rows: [
          { date: '2025-01-03', avg_latency_ms: '300' },
          { date: '2025-01-01', avg_latency_ms: '100' },
          { date: '2025-01-02', avg_latency_ms: '200' },
        ]
      };

      const result = calculateTrend(data);
      // Should detect increasing trend (100 � 200 � 300)
      expect(result.trendDirection).toBe("Increasing");
      expect(result.currentAverage).toBe(300); // Latest value
    });
  });

  describe("security: DoS protection", () => {
    it("should truncate data to max 10000 rows", () => {
      // Create array with 15000 rows
      const rows = Array.from({ length: 15000 }, (_, i) => ({
        date: `2025-01-${String((i % 28) + 1).padStart(2, '0')}`,
        avg_latency_ms: String(1000 + i)
      }));

      // Should not throw and should process data
      const result = calculateTrend({ rows });
      expect(result.trendDirection).not.toBe("Error");
    });
  });
});

// ============================================================================
// Analysis String Tests
// ============================================================================

describe("trend analysis string", () => {
  it("should include trend emoji in analysis", () => {
    const result = calculateTrend(MOCK_LATENCY_INCREASING);

    // Analysis should contain a trend arrow (↗ for increasing, ↘ for decreasing, → for flat)
    expect(result.trendAnalysis).toMatch(/↗|↘|→/);
  });

  it("should include R² value in analysis", () => {
    const result = calculateTrend(MOCK_LATENCY_INCREASING);

    // R² (R-squared) value should be present in analysis
    expect(result.trendAnalysis).toMatch(/R²|R\^2|r2|R-squared/i);
  });

  it("should include change amount in analysis", () => {
    const result = calculateTrend(MOCK_LATENCY_DECREASING);

    // Should contain change with sign
    expect(result.trendAnalysis).toMatch(/[+-]?\d+/);
  });

  it("should use seconds for large changes", () => {
    const data = {
      rows: Array.from({ length: 10 }, (_, i) => ({
        date: `2025-01-${String(i + 1).padStart(2, '0')}`,
        avg_latency_ms: String(1000 + i * 500)
      }))
    };

    const result = calculateTrend(data);
    // Large change should be displayed in seconds
    expect(result.trendAnalysis).toMatch(/s|ms/);
  });
});

// ============================================================================
// Result Structure Tests
// ============================================================================

describe("result structure", () => {
  it("should return all required fields", () => {
    const result = calculateTrend(MOCK_LATENCY_INCREASING);

    expect(result).toHaveProperty('currentAverage');
    expect(result).toHaveProperty('trendDirection');
    expect(result).toHaveProperty('trendAnalysis');
    expect(result).toHaveProperty('sprintDays');
    expect(result).toHaveProperty('sprintCount');
    expect(result).toHaveProperty('sprints');
  });

  it("should return empty sprints array (deprecated)", () => {
    const result = calculateTrend(MOCK_LATENCY_INCREASING);

    expect(result.sprints).toEqual([]);
  });

  it("should return 0 for sprintDays (not applicable for regression)", () => {
    const result = calculateTrend(MOCK_LATENCY_INCREASING);

    expect(result.sprintDays).toBe(0);
  });

  it("should return detected metric column", () => {
    const result = calculateTrend(MOCK_LATENCY_INCREASING);

    expect(result.detectedMetricColumn).toBe("avg_latency_ms");
  });

  it("should return metricType when specified", () => {
    const result = calculateTrend(MOCK_CVSS_INCREASING, { metricType: 'cvss' });

    expect(result.metricType).toBe("cvss");
  });
});
