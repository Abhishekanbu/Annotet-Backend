/**
 * Metrics API - Cache write monitoring and health checks
 *
 * Provides endpoints to monitor cache write queue health and system metrics.
 */

import { Hono } from "hono";
import { pendingCacheWrites, cacheWriteMetrics } from "./handler.ts";
import { describeRoute } from "hono-openapi";
import { z } from "zod/v4";
import { createRequestLogger } from "../middleware/requestLogger";
import { getBypassMetrics } from "../utils/toolMapping";

const metricsApi = new Hono();

/**
 * GET /metrics/cache-writes
 *
 * Returns detailed statistics about the cache write queue including:
 * - Current size and capacity
 * - Age distribution of pending writes
 * - Historical metrics (total writes, skipped, failed)
 * - Overall health status
 */
metricsApi.get("/cache-writes", createRequestLogger(), async (ctx) => {
  const now = Date.now();
  const entries = Array.from(pendingCacheWrites.values());

  // Calculate age distribution
  const distribution = {
    "<30s": entries.filter(e => now - e.timestamp < 30000).length,
    "30s-1m": entries.filter(e => {
      const age = now - e.timestamp;
      return age >= 30000 && age < 60000;
    }).length,
    "1m-2m": entries.filter(e => {
      const age = now - e.timestamp;
      return age >= 60000 && age < 120000;
    }).length,
    ">2m": entries.filter(e => now - e.timestamp >= 120000).length,
  };

  // Find oldest entry
  const oldestAge = entries.length > 0
    ? now - Math.min(...entries.map(e => e.timestamp))
    : 0;

  // Determine health status
  const status = pendingCacheWrites.size > 8000 ? "CRITICAL" :
                 pendingCacheWrites.size > 5000 ? "WARNING" : "OK";

  return ctx.json({
    current_size: pendingCacheWrites.size,
    max_capacity: 10000,
    capacity_percent: ((pendingCacheWrites.size / 10000) * 100).toFixed(2),
    oldest_entry_age_ms: oldestAge,
    oldest_entry_age_human: `${Math.floor(oldestAge / 1000)}s`,
    age_distribution: distribution,
    metrics: {
      total_writes: cacheWriteMetrics.totalWrites,
      total_skipped: cacheWriteMetrics.totalSkipped,
      total_failed: cacheWriteMetrics.totalFailed,
      force_cleanups: cacheWriteMetrics.forceCleanups,
      last_cleanup_time: new Date(cacheWriteMetrics.lastCleanupTime).toISOString(),
      last_cleanup_count: cacheWriteMetrics.lastCleanupCount,
    },
    status: status,
    timestamp: new Date().toISOString(),
  });
});

// ============================================================================
// CIRCUIT BREAKER STATE (shared with healthApi.ts via import)
// ============================================================================
interface CircuitBreakerState {
  isOpen: boolean;
  failureCount: number;
  lastFailureTime: number;
  nextAttemptTime: number;
}

// Export for healthApi.ts to use
export const milvusCircuitBreaker: CircuitBreakerState = {
  isOpen: false,
  failureCount: 0,
  lastFailureTime: 0,
  nextAttemptTime: 0,
};

/**
 * GET /metrics/auto-repair
 *
 * Returns statistics about health monitor's auto-repair attempts
 */
metricsApi.get(
  "/auto-repair",
  createRequestLogger(),
  describeRoute({
    tags: ["Metrics"],
    summary: "Auto-repair metrics",
    description: "Get statistics about the health monitor's automatic repair attempts, including success/failure rates and component status.",
    responses: {
      200: {
        description: "Auto-repair metrics",
        content: {
          "application/json": {
            schema: { type: "object" },
          },
        },
      },
    },
  }),
  async (ctx) => {
    const { HealthMonitor } = await import("../services/HealthMonitor");
    const monitor = HealthMonitor.getInstance();

    return ctx.json(monitor.getMetrics(), 200);
  }
);

/**
 * GET /metrics/circuit-breakers
 *
 * Returns current state of all circuit breakers for monitoring
 */
metricsApi.get(
  "/circuit-breakers",
  createRequestLogger(),
  describeRoute({
    tags: ["Metrics"],
    summary: "Circuit breaker status",
    description: "Get status of all circuit breakers (Milvus, etc.) for monitoring and observability",
    responses: {
      200: {
        description: "Circuit breaker status",
        content: {
          "application/json": {
            schema: { type: "object" },
          },
        },
      },
    },
  }),
  async (ctx) => {
    const state = milvusCircuitBreaker.isOpen ? 'OPEN' :
                  milvusCircuitBreaker.failureCount > 0 ? 'HALF-OPEN' : 'CLOSED';

    return ctx.json({
      milvus: {
        state,
        ...milvusCircuitBreaker,
      },
    }, 200);
  }
);

/**
 * GET /metrics/bypass
 *
 * Returns statistics about pattern-based tool bypass optimization including:
 * - Bypass rate (target: 50%)
 * - Average latency for bypassed vs LLM calls
 * - Breakdown by category
 * - Fallback reasons when bypass fails
 */
metricsApi.get(
  "/bypass",
  createRequestLogger(),
  describeRoute({
    tags: ["Metrics"],
    summary: "Pattern bypass metrics",
    description: "Get statistics about pattern-based tool bypass optimization including bypass rate, latencies, and fallback reasons.",
    responses: {
      200: {
        description: "Bypass metrics",
        content: {
          "application/json": {
            schema: { type: "object" },
          },
        },
      },
    },
  }),
  async (ctx) => {
    const metrics = getBypassMetrics();

    return ctx.json({
      ...metrics,
      target_bypass_rate: 0.50, // 50% target
      feature_flag: true, // Always enabled — pattern bypass is production-ready
      latency_savings_estimate_ms:
        metrics.bypass_count > 0 && metrics.avg_llm_latency_ms > 0
          ? Math.round((metrics.avg_llm_latency_ms - metrics.avg_bypass_latency_ms) * (metrics.bypass_rate_percent / 100))
          : 0,
      timestamp: new Date().toISOString(),
    }, 200);
  }
);

export default metricsApi;
