import { describe, test, expect } from "bun:test";
import { getPerformanceMetrics } from "../cardsApi";
import { DatadogPerformanceClient } from "../../databases/DatadogPerformanceClient";

function generateIncreasingRows(days: number, start = 100, step = 5) {
  const rows: any[] = [];
  const today = new Date();
  for (let i = 0; i < days; i++) {
    const d = new Date(today);
    d.setDate(d.getDate() - i);
    rows.push({
      date: d.toISOString().split("T")[0],
      avg_latency_ms: (start + i * step).toString(),
      average_load_ms: (start + i * step + 50).toString(),
    });
  }
  return rows;
}

describe("getPerformanceMetrics sprint analysis", () => {
  const original = DatadogPerformanceClient.prototype.getDailyLatencyTrend;

  test("returns weekly sprint analysis for short window (1 month)", async () => {
    DatadogPerformanceClient.prototype.getDailyLatencyTrend = async () => ({
      format: "table",
      headers: ["date", "avg_latency_ms", "average_load_ms"],
      rows: generateIncreasingRows(30, 100, 3),
      metadata: { projectName: "TEST", apmServices: [], rumIds: [], queryDays: 30, rowCount: 30 }
    } as any);

    const res = await getPerformanceMetrics("TEST", {}, 1);

    expect(res).toBeDefined();
    expect(res.sprintDays).toBe(7);
    expect(typeof res.sprintCount).toBe("number");
    expect(["Increasing", "Decreasing", "Flat", "Insufficient Data"]).toContain(res.trendDirection);

  });

  test("returns bi-weekly sprint analysis for long window (>=56 days)", async () => {
    DatadogPerformanceClient.prototype.getDailyLatencyTrend = async () => ({
      format: "table",
      headers: ["date", "avg_latency_ms", "average_load_ms"],
      rows: generateIncreasingRows(180, 50, 4),
      metadata: { projectName: "TEST", apmServices: [], rumIds: [], queryDays: 180, rowCount: 180 }
    } as any);

    const res = await getPerformanceMetrics("TEST", {}, 12);

    expect(res).toBeDefined();
    expect(res.sprintDays).toBe(14);
    expect(res.sprintCount).toBeGreaterThan(0);
    expect(res.trendDirection).toBe("Increasing");

  });

  // Restore original method
  DatadogPerformanceClient.prototype.getDailyLatencyTrend = original;
});