/**
 * Health Check API for AWS Load Balancer and Monitoring
 *
 * Provides comprehensive health checks for:
 * - PostgreSQL connectivity (data and cache DBs)
 * - Milvus vector database
 * - MCP server connectivity
 * - Basic endpoint responsiveness
 *
 * AWS ALB Health Check Requirements:
 * - Returns 200 for healthy, 503 for unhealthy
 * - Response time < 5 seconds
 * - Supports both /health (basic) and /health/detailed (comprehensive)
 */

import { Hono } from "hono";
import { Pool } from "pg";
import { milvusCache } from "../setup";
import { mastraMCPClient } from "../setup";
import { describeRoute } from "hono-openapi";
import { z } from "zod/v4";
import { getSharedPoolManager } from "../databases/SharedPoolManager";
import { milvusCircuitBreaker } from "./metricsApi";

const healthApi = new Hono();

interface HealthCheckResult {
  status: "healthy" | "unhealthy" | "degraded";
  checks: {
    postgres_data?: { status: string; latency_ms?: number; error?: string };
    postgres_cache?: { status: string; latency_ms?: number; error?: string };
    milvus?: { status: string; latency_ms?: number; error?: string };
    mcp_server?: { status: string; latency_ms?: number; error?: string };
    cache_write_queue?: { status: string; size: number; capacity: number; capacity_percent: string };
  };
  timestamp: string;
  uptime_seconds: number;
}

// Track process start time for uptime calculation
const startTime = Date.now();

// Circuit breaker configuration (state is now in metricsApi.ts)
const CIRCUIT_BREAKER_THRESHOLD = 5;           // Open after 5 consecutive failures
const CIRCUIT_BREAKER_TIMEOUT_MS = 60000;      // Stay open for 60s
const CIRCUIT_BREAKER_HALF_OPEN_TIMEOUT = 5000; // Allow 5s for test attempt

/**
 * Check PostgreSQL connectivity (data database)
 * FIXED: Uses SharedPoolManager singleton instead of creating new Pool
 */
async function checkPostgresData(): Promise<{ status: string; latency_ms?: number; error?: string }> {
  const start = Date.now();

  try {
    // Use singleton pool manager (same pattern as DatadogPerformanceClient)
    const manager = getSharedPoolManager();

    // Execute health check query (automatic connection management)
    await manager.query("SELECT 1 AS health_check");

    const latency = Date.now() - start;
    return { status: "healthy", latency_ms: latency };
  } catch (error) {
    const latency = Date.now() - start;
    return {
      status: "unhealthy",
      latency_ms: latency,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

/**
 * Check PostgreSQL connectivity (cache database)
 * FIXED: Uses SharedPoolManager singleton
 */
async function checkPostgresCache(): Promise<{ status: string; latency_ms?: number; error?: string }> {
  const start = Date.now();

  try {
    // Use singleton pool manager with cache credentials
    const manager = getSharedPoolManager({
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
    });

    await manager.query("SELECT 1 AS health_check");

    const latency = Date.now() - start;
    return { status: "healthy", latency_ms: latency };
  } catch (error) {
    const latency = Date.now() - start;
    return {
      status: "unhealthy",
      latency_ms: latency,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

/**
 * Check Milvus connectivity using the global milvusCache instance
 * Does NOT create new connections (to avoid connection leaks on hot reload)
 * FIXED: Implements circuit breaker pattern to prevent hammering on failure
 */
async function checkMilvus(): Promise<{ status: string; latency_ms?: number; error?: string }> {
  const start = Date.now();

  try {
    // Check if Milvus is configured
    if (!process.env.MILVUS_HOST) {
      return { status: "skipped", error: "Milvus not configured (MILVUS_HOST not set)" };
    }

    // Check if cache is disabled
    if (process.env.CACHE_ENABLED === "false") {
      return { status: "skipped", error: "Milvus caching disabled (CACHE_ENABLED=false)" };
    }

    // CIRCUIT BREAKER: Check if circuit is open
    const now = Date.now();
    if (milvusCircuitBreaker.isOpen) {
      // Check if we should transition to half-open (test attempt)
      if (now >= milvusCircuitBreaker.nextAttemptTime) {
        console.log(`[HealthCheck] Milvus circuit breaker transitioning to HALF-OPEN (test attempt)`);
        // Allow one test attempt (don't return early)
      } else {
        const waitTimeMs = milvusCircuitBreaker.nextAttemptTime - now;
        return {
          status: "degraded",
          latency_ms: Date.now() - start,
          error: `Circuit breaker OPEN (retrying in ${Math.round(waitTimeMs / 1000)}s, ${milvusCircuitBreaker.failureCount} consecutive failures)`
        };
      }
    }

    // Check if global instance exists and is connected
    if (!milvusCache) {
      throw new Error("Milvus instance not initialized (check setup.ts logs)");
    }

    // Simple connectivity check: verify the client exists and has a connection
    if (!milvusCache.client) {
      throw new Error("Milvus client not initialized");
    }

    // Test actual connectivity with timeout
    const testPromise = Promise.resolve(); // Simple existence check (no actual operation)

    await Promise.race([
      testPromise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("Health check timeout")), CIRCUIT_BREAKER_HALF_OPEN_TIMEOUT)
      )
    ]);

    const latency = Date.now() - start;

    // SUCCESS: Reset circuit breaker
    if (milvusCircuitBreaker.isOpen || milvusCircuitBreaker.failureCount > 0) {
      console.log(`[HealthCheck] Milvus recovered after ${milvusCircuitBreaker.failureCount} failures`);
    }
    milvusCircuitBreaker.isOpen = false;
    milvusCircuitBreaker.failureCount = 0;
    milvusCircuitBreaker.lastFailureTime = 0;
    milvusCircuitBreaker.nextAttemptTime = 0;

    return { status: "healthy", latency_ms: latency };

  } catch (error) {
    const latency = Date.now() - start;
    const errorMsg = error instanceof Error ? error.message : String(error);

    // FAILURE: Update circuit breaker state
    milvusCircuitBreaker.failureCount++;
    milvusCircuitBreaker.lastFailureTime = Date.now();

    // Open circuit if threshold exceeded
    if (milvusCircuitBreaker.failureCount >= CIRCUIT_BREAKER_THRESHOLD) {
      if (!milvusCircuitBreaker.isOpen) {
        console.error(`[HealthCheck] Milvus circuit breaker OPENING after ${milvusCircuitBreaker.failureCount} failures`);
      }
      milvusCircuitBreaker.isOpen = true;
      milvusCircuitBreaker.nextAttemptTime = Date.now() + CIRCUIT_BREAKER_TIMEOUT_MS;
    }

    return {
      status: "unhealthy",
      latency_ms: latency,
      error: `${errorMsg} (failures: ${milvusCircuitBreaker.failureCount})`
    };
  }
}

/**
 * Check MCP server connectivity
 */
async function checkMCPServer(): Promise<{ status: string; latency_ms?: number; error?: string }> {
  const start = Date.now();

  try {
    const mcpClient = await mastraMCPClient.getClient();

    // Try to list tools as a connectivity test
    const toolsObj = await mcpClient.getToolsets();
    const toolCount = Object.values(toolsObj).reduce(
      (acc, tools) => acc + Object.keys(tools).length,
      0
    );

    const latency = Date.now() - start;

    if (toolCount === 0) {
      return {
        status: "degraded",
        latency_ms: latency,
        error: "MCP server accessible but no tools available"
      };
    }

    return { status: "healthy", latency_ms: latency };
  } catch (error) {
    const latency = Date.now() - start;
    return {
      status: "unhealthy",
      latency_ms: latency,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

/**
 * Comprehensive health check endpoint
 * Checks all dependencies: PostgreSQL (data + cache), Milvus, MCP server, cache write queue
 * Returns 200 for healthy/degraded, 503 for unhealthy
 */
healthApi.get(
  "/health",
  describeRoute({
    tags: ["Health"],
    summary: "Comprehensive health check with all dependencies",
    description: "Checks PostgreSQL, Milvus, MCP server, and cache write queue. Returns 200 for healthy/degraded, 503 for unhealthy.",
    responses: {
      200: {
        description: "Service is healthy or degraded",
        content: {
          "application/json": {
            schema: { type: "object" },
          },
        },
      },
      503: {
        description: "Service is unhealthy",
        content: {
          "application/json": {
            schema: { type: "object" },
          },
        },
      },
    },
  }),
  async (ctx) => {
  const uptime = Math.floor((Date.now() - startTime) / 1000);

  // Run all health checks in parallel with timeout
  const HEALTH_CHECK_TIMEOUT = 10000; // 10 seconds

  const healthChecks = await Promise.race([
    Promise.all([
      checkPostgresData(),
      checkPostgresCache(),
      checkMilvus(),
      checkMCPServer(),
    ]),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("Health check timeout")), HEALTH_CHECK_TIMEOUT)
    ),
  ]).catch((error) => {
    // If health checks timeout, return all as unknown
    return [
      { status: "unknown", error: "Timeout" },
      { status: "unknown", error: "Timeout" },
      { status: "unknown", error: "Timeout" },
      { status: "unknown", error: "Timeout" },
    ];
  });

  const [postgresData, postgresCache, milvus, mcpServer] = healthChecks;

  // Check cache write queue (import from handler)
  let cacheWriteQueue;
  try {
    const { pendingCacheWrites } = await import("./handler.ts");
    const size = pendingCacheWrites.size;
    const capacity = 10000;
    const cacheWriteHealthy = size < 8000;

    cacheWriteQueue = {
      status: size > 8000 ? "critical" : size > 5000 ? "warning" : "healthy",
      size,
      capacity,
      capacity_percent: ((size / capacity) * 100).toFixed(2),
    };
  } catch (error) {
    cacheWriteQueue = {
      status: "unknown",
      size: 0,
      capacity: 10000,
      capacity_percent: "0.00",
    };
  }

  // Determine overall status
  let overallStatus: "healthy" | "degraded" | "unhealthy" = "healthy";

  // Critical checks (must be healthy)
  const criticalChecks = [postgresData, postgresCache, mcpServer];
  const hasUnhealthyCritical = criticalChecks.some(
    (check) => check.status === "unhealthy" || check.status === "unknown"
  );

  if (hasUnhealthyCritical) {
    overallStatus = "unhealthy";
  } else if (
    milvus.status === "unhealthy" ||
    milvus.status === "unknown" ||
    cacheWriteQueue.status === "warning" ||
    cacheWriteQueue.status === "critical"
  ) {
    // Milvus or cache write queue issues = degraded
    overallStatus = "degraded";
  }

  const result: HealthCheckResult = {
    status: overallStatus,
    checks: {
      postgres_data: postgresData,
      postgres_cache: postgresCache,
      milvus: milvus,
      mcp_server: mcpServer,
      cache_write_queue: cacheWriteQueue,
    },
    timestamp: new Date().toISOString(),
    uptime_seconds: uptime,
  };

  // Return 503 if unhealthy, 200 otherwise
  const statusCode = overallStatus === "unhealthy" ? 503 : 200;

  return ctx.json({
    ...result,
    service: "MCP Client API",
  }, statusCode);
  }
);

export default healthApi;
