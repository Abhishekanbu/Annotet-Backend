/**
 * DatadogPerformanceClient Unit Tests
 *
 * Tests for the performance status calculation logic.
 * Thresholds:
 *   APM (avg_latency_ms): Red >500ms, Yellow >300ms, Green ≤300ms
 *   RUM (average_load_ms): Red >4000ms, Yellow >2500ms, Green ≤2500ms
 *   Returns worst of APM + RUM
 *
 * Note: Database queries are not tested here (would require integration tests with mocked PostgreSQL)
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { DatadogPerformanceClient } from "../DatadogPerformanceClient";

// Type definitions for test data
interface DailyLatencyRow {
  date: string;
  avg_latency_ms: string;
  average_load_ms: string;
  avg_rps: string;  // Requests per second from application_performance_metrics
}

interface ComprehensiveDailyRow {
  date: string;
  service_count: string;
  avg_latency_ms: string;
  median_latency_ms: string;
  p95_latency_ms: string;
  max_latency_ms: string;
  min_latency_ms: string;
  average_load_ms: string;
  avg_rps: string;
  avg_error_rate: string;
}

describe("DatadogPerformanceClient", () => {
  let client: DatadogPerformanceClient;

  beforeEach(() => {
    // Note: Constructor will try to connect to DB, but we only test pure logic methods
    // In a real test environment, we'd mock the database connection
    client = new DatadogPerformanceClient();
  });

  // ============================================================================
  // getPerformanceStatus() TESTS — APM thresholds: 500/300ms
  // ============================================================================

  describe("getPerformanceStatus", () => {
    describe("APM-only status determination (new 500/300ms thresholds)", () => {
      it("should return Green for APM latency ≤300ms", () => {
        const rows: DailyLatencyRow[] = [
          { date: "2025-01-01", avg_latency_ms: "200", average_load_ms: "", avg_rps: "" },
          { date: "2025-01-02", avg_latency_ms: "250", average_load_ms: "", avg_rps: "" },
          { date: "2025-01-03", avg_latency_ms: "220", average_load_ms: "", avg_rps: "" },
        ];

        const result = client.getPerformanceStatus(rows);
        expect(result.status).toBe("Green");
        expect(result.medianLatency).toBe(220);
        expect(result.explanation).toContain("APM");
      });

      it("should return Yellow for APM latency 300-500ms", () => {
        const rows: DailyLatencyRow[] = [
          { date: "2025-01-01", avg_latency_ms: "350", average_load_ms: "", avg_rps: "" },
          { date: "2025-01-02", avg_latency_ms: "400", average_load_ms: "", avg_rps: "" },
          { date: "2025-01-03", avg_latency_ms: "380", average_load_ms: "", avg_rps: "" },
        ];

        const result = client.getPerformanceStatus(rows);
        expect(result.status).toBe("Yellow");
        expect(result.medianLatency).toBe(380);
        expect(result.explanation).toContain("APM");
      });

      it("should return Red for APM latency >500ms", () => {
        const rows: DailyLatencyRow[] = [
          { date: "2025-01-01", avg_latency_ms: "540", average_load_ms: "", avg_rps: "" },
          { date: "2025-01-02", avg_latency_ms: "600", average_load_ms: "", avg_rps: "" },
          { date: "2025-01-03", avg_latency_ms: "580", average_load_ms: "", avg_rps: "" },
        ];

        const result = client.getPerformanceStatus(rows);
        expect(result.status).toBe("Red");
        expect(result.medianLatency).toBe(580);
        expect(result.explanation).toContain("APM");
        expect(result.explanation).toContain("500ms");
      });

      it("should return Red for high APM latency (was formerly Green under old 4000/2500 thresholds)", () => {
        const rows: DailyLatencyRow[] = [
          { date: "2025-01-01", avg_latency_ms: "1000", average_load_ms: "", avg_rps: "" },
          { date: "2025-01-02", avg_latency_ms: "1200", average_load_ms: "", avg_rps: "" },
          { date: "2025-01-03", avg_latency_ms: "1100", average_load_ms: "", avg_rps: "" },
        ];

        const result = client.getPerformanceStatus(rows);
        // Under new APM thresholds (>500ms = Red), 1100ms median is Red
        expect(result.status).toBe("Red");
        expect(result.medianLatency).toBe(1100);
      });

      it("should return Unknown for empty rows", () => {
        const rows: DailyLatencyRow[] = [];

        const result = client.getPerformanceStatus(rows);
        expect(result.status).toBe("Unknown");
        expect(result.medianLatency).toBeNull();
        expect(result.explanation).toContain("No performance data");
      });

      it("should return Unknown for rows with no valid latency", () => {
        const rows: DailyLatencyRow[] = [
          { date: "2025-01-01", avg_latency_ms: "", average_load_ms: "", avg_rps: "" },
          { date: "2025-01-02", avg_latency_ms: "NaN", average_load_ms: "", avg_rps: "" },
          { date: "2025-01-03", avg_latency_ms: "invalid", average_load_ms: "", avg_rps: "" },
        ];

        const result = client.getPerformanceStatus(rows);
        expect(result.status).toBe("Unknown");
        expect(result.medianLatency).toBeNull();
        expect(result.explanation).toContain("No valid latency");
      });
    });

    describe("RUM-only status determination (4000/2500ms thresholds)", () => {
      it("should return Green for RUM load ≤2500ms (no APM data)", () => {
        const rows: DailyLatencyRow[] = [
          { date: "2025-01-01", avg_latency_ms: "", average_load_ms: "1800", avg_rps: "" },
          { date: "2025-01-02", avg_latency_ms: "", average_load_ms: "2000", avg_rps: "" },
          { date: "2025-01-03", avg_latency_ms: "", average_load_ms: "1900", avg_rps: "" },
        ];

        const result = client.getPerformanceStatus(rows);
        expect(result.status).toBe("Green");
        expect(result.explanation).toContain("RUM");
      });

      it("should return Yellow for RUM load 2500-4000ms (no APM data)", () => {
        const rows: DailyLatencyRow[] = [
          { date: "2025-01-01", avg_latency_ms: "", average_load_ms: "3000", avg_rps: "" },
          { date: "2025-01-02", avg_latency_ms: "", average_load_ms: "3200", avg_rps: "" },
          { date: "2025-01-03", avg_latency_ms: "", average_load_ms: "3100", avg_rps: "" },
        ];

        const result = client.getPerformanceStatus(rows);
        expect(result.status).toBe("Yellow");
        expect(result.explanation).toContain("RUM");
      });

      it("should return Red for RUM load >4000ms (no APM data)", () => {
        const rows: DailyLatencyRow[] = [
          { date: "2025-01-01", avg_latency_ms: "", average_load_ms: "5000", avg_rps: "" },
          { date: "2025-01-02", avg_latency_ms: "", average_load_ms: "4500", avg_rps: "" },
          { date: "2025-01-03", avg_latency_ms: "", average_load_ms: "4800", avg_rps: "" },
        ];

        const result = client.getPerformanceStatus(rows);
        expect(result.status).toBe("Red");
        expect(result.explanation).toContain("RUM");
        expect(result.explanation).toContain("4000ms");
      });
    });

    describe("Dual APM+RUM evaluation (worst wins)", () => {
      it("should return Red when APM is Red and RUM is Green", () => {
        const rows: DailyLatencyRow[] = [
          { date: "2025-01-01", avg_latency_ms: "600", average_load_ms: "1500", avg_rps: "" },
          { date: "2025-01-02", avg_latency_ms: "700", average_load_ms: "1800", avg_rps: "" },
        ];

        const result = client.getPerformanceStatus(rows);
        expect(result.status).toBe("Red"); // APM 650ms > 500ms = Red
        expect(result.explanation).toContain("APM");
        expect(result.explanation).toContain("RUM");
      });

      it("should return Red when APM is Green but RUM is Red", () => {
        const rows: DailyLatencyRow[] = [
          { date: "2025-01-01", avg_latency_ms: "200", average_load_ms: "5000", avg_rps: "" },
          { date: "2025-01-02", avg_latency_ms: "250", average_load_ms: "4500", avg_rps: "" },
        ];

        const result = client.getPerformanceStatus(rows);
        expect(result.status).toBe("Red"); // RUM 4750ms > 4000ms = Red
        expect(result.explanation).toContain("APM");
        expect(result.explanation).toContain("RUM");
      });

      it("should return Yellow when APM is Yellow and RUM is Green", () => {
        const rows: DailyLatencyRow[] = [
          { date: "2025-01-01", avg_latency_ms: "350", average_load_ms: "1500", avg_rps: "" },
          { date: "2025-01-02", avg_latency_ms: "400", average_load_ms: "1800", avg_rps: "" },
        ];

        const result = client.getPerformanceStatus(rows);
        expect(result.status).toBe("Yellow"); // APM 375ms, 300-500 = Yellow
      });

      it("should return Green when both APM and RUM are Green", () => {
        const rows: DailyLatencyRow[] = [
          { date: "2025-01-01", avg_latency_ms: "200", average_load_ms: "1500", avg_rps: "" },
          { date: "2025-01-02", avg_latency_ms: "250", average_load_ms: "1800", avg_rps: "" },
        ];

        const result = client.getPerformanceStatus(rows);
        expect(result.status).toBe("Green");
      });
    });

    describe("Median calculation", () => {
      it("should calculate median correctly for odd number of rows", () => {
        const rows: DailyLatencyRow[] = [
          { date: "2025-01-01", avg_latency_ms: "100", average_load_ms: "", avg_rps: "" },
          { date: "2025-01-02", avg_latency_ms: "200", average_load_ms: "", avg_rps: "" },
          { date: "2025-01-03", avg_latency_ms: "300", average_load_ms: "", avg_rps: "" },
        ];

        const result = client.getPerformanceStatus(rows);
        expect(result.medianLatency).toBe(200);
      });

      it("should calculate median correctly for even number of rows", () => {
        const rows: DailyLatencyRow[] = [
          { date: "2025-01-01", avg_latency_ms: "100", average_load_ms: "", avg_rps: "" },
          { date: "2025-01-02", avg_latency_ms: "200", average_load_ms: "", avg_rps: "" },
          { date: "2025-01-03", avg_latency_ms: "300", average_load_ms: "", avg_rps: "" },
          { date: "2025-01-04", avg_latency_ms: "400", average_load_ms: "", avg_rps: "" },
        ];

        const result = client.getPerformanceStatus(rows);
        // Median of sorted [100, 200, 300, 400] = (200 + 300) / 2 = 250
        expect(result.medianLatency).toBe(250);
      });

      it("should handle single row", () => {
        const rows: DailyLatencyRow[] = [
          { date: "2025-01-01", avg_latency_ms: "150", average_load_ms: "", avg_rps: "" },
        ];

        const result = client.getPerformanceStatus(rows);
        expect(result.medianLatency).toBe(150);
        expect(result.status).toBe("Green"); // 150 ≤ 300 = Green
      });

      it("should filter out invalid/zero values before calculating median", () => {
        const rows: DailyLatencyRow[] = [
          { date: "2025-01-01", avg_latency_ms: "0", average_load_ms: "", avg_rps: "" },
          { date: "2025-01-02", avg_latency_ms: "100", average_load_ms: "", avg_rps: "" },
          { date: "2025-01-03", avg_latency_ms: "-100", average_load_ms: "", avg_rps: "" },
          { date: "2025-01-04", avg_latency_ms: "200", average_load_ms: "", avg_rps: "" },
          { date: "2025-01-05", avg_latency_ms: "", average_load_ms: "", avg_rps: "" },
          { date: "2025-01-06", avg_latency_ms: "300", average_load_ms: "", avg_rps: "" },
        ];

        const result = client.getPerformanceStatus(rows);
        // Only valid values are 100, 200, 300 → median = 200
        expect(result.medianLatency).toBe(200);
      });
    });

    describe("APM edge cases at boundaries", () => {
      it("should return Green at exactly 300ms (APM boundary)", () => {
        const rows: DailyLatencyRow[] = [
          { date: "2025-01-01", avg_latency_ms: "300", average_load_ms: "", avg_rps: "" },
        ];

        const result = client.getPerformanceStatus(rows);
        expect(result.status).toBe("Green");
      });

      it("should return Yellow at 301ms (just above APM Green threshold)", () => {
        const rows: DailyLatencyRow[] = [
          { date: "2025-01-01", avg_latency_ms: "301", average_load_ms: "", avg_rps: "" },
        ];

        const result = client.getPerformanceStatus(rows);
        expect(result.status).toBe("Yellow");
      });

      it("should return Yellow at exactly 500ms (APM boundary)", () => {
        const rows: DailyLatencyRow[] = [
          { date: "2025-01-01", avg_latency_ms: "500", average_load_ms: "", avg_rps: "" },
        ];

        const result = client.getPerformanceStatus(rows);
        expect(result.status).toBe("Yellow");
      });

      it("should return Red at 501ms (just above APM Yellow threshold)", () => {
        const rows: DailyLatencyRow[] = [
          { date: "2025-01-01", avg_latency_ms: "501", average_load_ms: "", avg_rps: "" },
        ];

        const result = client.getPerformanceStatus(rows);
        expect(result.status).toBe("Red");
      });
    });
  });

  // ============================================================================
  // getComprehensivePerformanceStatus() TESTS — APM: 500/300ms, RUM: 4000/2500ms
  // ============================================================================

  describe("getComprehensivePerformanceStatus", () => {
    describe("Status determination with dual APM/RUM thresholds", () => {
      it("should return Red for APM avg_latency >500ms even with low RUM", () => {
        const rows: ComprehensiveDailyRow[] = [
          {
            date: "2025-01-01",
            service_count: "5",
            avg_latency_ms: "1000",
            median_latency_ms: "900",
            p95_latency_ms: "2000",
            max_latency_ms: "3000",
            min_latency_ms: "500",
            average_load_ms: "2000",
            avg_rps: "100",
            avg_error_rate: "0.001",
          },
          {
            date: "2025-01-02",
            service_count: "5",
            avg_latency_ms: "1200",
            median_latency_ms: "1100",
            p95_latency_ms: "2200",
            max_latency_ms: "3200",
            min_latency_ms: "600",
            average_load_ms: "2100",
            avg_rps: "110",
            avg_error_rate: "0.002",
          },
        ];

        const result = client.getComprehensivePerformanceStatus(rows);
        // APM avg = (1000+1200)/2 = 1100ms > 500ms = Red
        expect(result.status).toBe("Red");
        expect(result.explanation).toContain("APM");
        expect(result.metrics.medianLatency).toBeCloseTo(1100, 0);
      });

      it("should return Green for low APM and low RUM", () => {
        const rows: ComprehensiveDailyRow[] = [
          {
            date: "2025-01-01",
            service_count: "5",
            avg_latency_ms: "200",
            median_latency_ms: "180",
            p95_latency_ms: "350",
            max_latency_ms: "400",
            min_latency_ms: "100",
            average_load_ms: "1500",
            avg_rps: "100",
            avg_error_rate: "0.001",
          },
        ];

        const result = client.getComprehensivePerformanceStatus(rows);
        expect(result.status).toBe("Green");
      });

      it("should return Red when APM is Green but RUM is Red", () => {
        const rows: ComprehensiveDailyRow[] = [
          {
            date: "2025-01-01",
            service_count: "5",
            avg_latency_ms: "200",
            median_latency_ms: "180",
            p95_latency_ms: "350",
            max_latency_ms: "400",
            min_latency_ms: "100",
            average_load_ms: "5000",
            avg_rps: "100",
            avg_error_rate: "0.001",
          },
        ];

        const result = client.getComprehensivePerformanceStatus(rows);
        expect(result.status).toBe("Red"); // RUM 5000ms > 4000ms = Red
      });

      it("should return Red for critical latency (both APM and RUM high)", () => {
        const rows: ComprehensiveDailyRow[] = [
          {
            date: "2025-01-01",
            service_count: "5",
            avg_latency_ms: "5000",
            median_latency_ms: "4800",
            p95_latency_ms: "9000",
            max_latency_ms: "12000",
            min_latency_ms: "3000",
            average_load_ms: "6000",
            avg_rps: "50",
            avg_error_rate: "0.01",
          },
        ];

        const result = client.getComprehensivePerformanceStatus(rows);
        expect(result.status).toBe("Red");
      });

      it("should return Unknown for empty rows", () => {
        const rows: ComprehensiveDailyRow[] = [];

        const result = client.getComprehensivePerformanceStatus(rows);
        expect(result.status).toBe("Unknown");
        expect(result.explanation).toContain("No performance data");
        expect(result.metrics.medianLatency).toBeNull();
      });
    });

    describe("Error rate impact", () => {
      it("should upgrade to Yellow when error rate > 1% with Green latency", () => {
        const rows: ComprehensiveDailyRow[] = [
          {
            date: "2025-01-01",
            service_count: "5",
            avg_latency_ms: "200",
            median_latency_ms: "180",
            p95_latency_ms: "350",
            max_latency_ms: "400",
            min_latency_ms: "100",
            average_load_ms: "1500",
            avg_rps: "100",
            avg_error_rate: "0.02", // 2% error rate
          },
        ];

        const result = client.getComprehensivePerformanceStatus(rows);
        expect(result.status).toBe("Yellow");
        expect(result.explanation).toContain("Error rate");
      });

      it("should not downgrade Red status for high error rate", () => {
        const rows: ComprehensiveDailyRow[] = [
          {
            date: "2025-01-01",
            service_count: "5",
            avg_latency_ms: "5000",
            median_latency_ms: "4800",
            p95_latency_ms: "9000",
            max_latency_ms: "12000",
            min_latency_ms: "3000",
            average_load_ms: "6000",
            avg_rps: "50",
            avg_error_rate: "0.05", // 5% error rate
          },
        ];

        const result = client.getComprehensivePerformanceStatus(rows);
        expect(result.status).toBe("Red"); // Should stay Red
        expect(result.explanation).toContain("Error rate");
      });
    });

    describe("Metrics calculation", () => {
      it("should calculate average metrics across multiple days", () => {
        const rows: ComprehensiveDailyRow[] = [
          {
            date: "2025-01-01",
            service_count: "5",
            avg_latency_ms: "100",
            median_latency_ms: "90",
            p95_latency_ms: "200",
            max_latency_ms: "300",
            min_latency_ms: "50",
            average_load_ms: "2000",
            avg_rps: "100",
            avg_error_rate: "0.001",
          },
          {
            date: "2025-01-02",
            service_count: "5",
            avg_latency_ms: "200",
            median_latency_ms: "180",
            p95_latency_ms: "300",
            max_latency_ms: "400",
            min_latency_ms: "100",
            average_load_ms: "2500",
            avg_rps: "120",
            avg_error_rate: "0.003",
          },
        ];

        const result = client.getComprehensivePerformanceStatus(rows);
        expect(result.metrics.medianLatency).toBeCloseTo(150, 0); // (100+200)/2
        expect(result.metrics.p95Latency).toBeCloseTo(250, 0); // (200+300)/2
        expect(result.metrics.avgRps).toBeCloseTo(110, 0); // (100+120)/2
        expect(result.metrics.avgErrorRate).toBeCloseTo(0.002, 3); // (0.001+0.003)/2
      });

      it("should handle rows with missing/invalid data", () => {
        const rows: ComprehensiveDailyRow[] = [
          {
            date: "2025-01-01",
            service_count: "5",
            avg_latency_ms: "200",
            median_latency_ms: "",
            p95_latency_ms: "",
            max_latency_ms: "",
            min_latency_ms: "",
            average_load_ms: "",
            avg_rps: "",
            avg_error_rate: "",
          },
        ];

        const result = client.getComprehensivePerformanceStatus(rows);
        expect(result.metrics.medianLatency).toBeCloseTo(200, 0);
        expect(result.metrics.p95Latency).toBeNull();
        expect(result.metrics.avgRps).toBeNull();
        expect(result.metrics.avgErrorRate).toBeNull();
      });
    });
  });
});
