/**
 * HealthMonitor - Automatic Health Checking and Self-Healing Service
 * ====================================================================
 *
 * Background service that periodically checks all system dependencies
 * (PostgreSQL, Milvus, MCP server) and automatically attempts to repair
 * connections when failures are detected.
 *
 * Features:
 * - Periodic health checks (every 2 minutes by default)
 * - Automatic reconnection on failure
 * - Exponential backoff for failed repairs (max 5 minutes)
 * - Metrics tracking for observability
 * - Graceful shutdown support
 * - Enabled by default (opt-out via AUTO_REPAIR_ENABLED=false)
 *
 * Usage:
 *   const monitor = HealthMonitor.getInstance();
 *   monitor.start();  // Start background monitoring
 *   monitor.stop();   // Stop monitoring (on shutdown)
 */

import { getSharedPoolManager } from "../databases/SharedPoolManager";

// Component status tracking
interface ComponentStatus {
  healthy: boolean;
  failureCount: number;
  lastAttempt: number | null;
  nextAttempt: number | null;
  lastError?: string;
}

// Metrics interface
export interface HealthMonitorMetrics {
  enabled: boolean;
  checkIntervalMs: number;
  checksPerformed: number;
  repairsAttempted: number;
  repairsSucceeded: number;
  repairsFailed: number;
  componentStatus: Record<string, ComponentStatus>;
  lastCheckTime: number | null;
}

// Component names
type ComponentName = "postgres_data" | "postgres_cache" | "milvus" | "mcp_server";

export class HealthMonitor {
  // Singleton instance
  private static instance: HealthMonitor | null = null;

  // Timer management
  private intervalId: NodeJS.Timeout | null = null;
  private isRunning: boolean = false;
  private checkIntervalMs: number;
  private enabled: boolean;

  // NOTE: No longer using separate lock flags - isRunning alone provides atomic semantics
  // (removed startLock and stopLock to eliminate race condition complexity)

  // Exponential backoff configuration
  private readonly backoffSchedule = [0, 30000, 60000, 120000, 300000]; // 0s, 30s, 1m, 2m, 5m
  private readonly maxBackoffMs: number;

  // Component status tracking
  private failureCount: Map<ComponentName, number> = new Map();
  private lastAttempt: Map<ComponentName, number> = new Map();
  private componentHealthy: Map<ComponentName, boolean> = new Map();
  private previousStatus: Map<ComponentName, boolean> = new Map(); // Track previous health status for change detection
  private lastError: Map<ComponentName, string> = new Map();

  // Metrics
  private metrics = {
    checksPerformed: 0,
    repairsAttempted: 0,
    repairsSucceeded: 0,
    repairsFailed: 0,
    lastCheckTime: null as number | null,
  };

  // Component definitions
  private readonly components: ComponentName[] = [
    "postgres_data",
    "postgres_cache",
    "milvus",
    "mcp_server",
  ];

  private constructor() {
    // Read configuration from environment
    this.enabled = process.env.AUTO_REPAIR_ENABLED !== "false";
    this.checkIntervalMs = parseInt(process.env.AUTO_REPAIR_INTERVAL_MS || "120000", 10);
    this.maxBackoffMs = parseInt(process.env.AUTO_REPAIR_MAX_BACKOFF_MS || "300000", 10);

    // Initialize component status
    this.components.forEach((comp) => {
      this.failureCount.set(comp, 0);
      this.componentHealthy.set(comp, true);
    });

    console.log(
      `[HealthMonitor] Initialized: enabled=${this.enabled}, interval=${this.checkIntervalMs}ms, maxBackoff=${this.maxBackoffMs}ms`
    );
  }

  /**
   * Get singleton instance
   */
  static getInstance(): HealthMonitor {
    if (!HealthMonitor.instance) {
      HealthMonitor.instance = new HealthMonitor();
    }
    return HealthMonitor.instance;
  }

  /**
   * Check if monitoring is enabled
   */
  isEnabled(): boolean {
    return this.enabled;
  }

  /**
   * Start the health monitoring background timer
   * FIXED: Thread-safe - isRunning set BEFORE creating interval to prevent race conditions
   */
  start(): void {
    // Check enabled flag first (fast path)
    if (!this.enabled) {
      console.log("[HealthMonitor] Auto-repair disabled (AUTO_REPAIR_ENABLED=false)");
      return;
    }

    // Check if already running (idempotent - safe to call multiple times)
    if (this.isRunning) {
      console.warn("[HealthMonitor] Already running, ignoring duplicate start() call");
      return;
    }

    // CRITICAL FIX: Set isRunning BEFORE creating interval to close race window
    // This prevents another thread from passing the check above and creating a duplicate interval
    this.isRunning = true;

    console.log(`[HealthMonitor] Starting health checks (interval: ${this.checkIntervalMs}ms)`);

    // Run first check immediately
    this.performHealthCheck().catch((err) => {
      console.error("[HealthMonitor] Initial health check failed:", err);
    });

    // Schedule periodic checks (this.isRunning is already true, preventing duplicate intervals)
    this.intervalId = setInterval(() => {
      this.performHealthCheck().catch((err) => {
        console.error("[HealthMonitor] Health check failed:", err);
      });
    }, this.checkIntervalMs);
  }

  /**
   * Stop the health monitoring
   * FIXED: Thread-safe - simplified without lock complexity
   */
  stop(): void {
    // Check if already stopped (idempotent - safe to call multiple times)
    if (!this.isRunning) {
      console.warn("[HealthMonitor] Not running, ignoring duplicate stop() call");
      return;
    }

    // Clear interval first (prevent further executions)
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }

    // Mark as stopped AFTER clearing interval
    this.isRunning = false;
    console.log("[HealthMonitor] Stopped");
  }

  /**
   * Main health check logic - runs periodically
   * Only logs when component status changes or when a component is unhealthy
   */
  private async performHealthCheck(): Promise<void> {
    this.metrics.checksPerformed++;
    this.metrics.lastCheckTime = Date.now();

    // Check all components in parallel
    const checks = await Promise.allSettled([
      this.checkPostgresData(),
      this.checkPostgresCache(),
      this.checkMilvus(),
      this.checkMCPServer(),
    ]);

    const results: Record<ComponentName, { status: string; error?: string }> = {
      postgres_data: this.getCheckResult(checks[0]),
      postgres_cache: this.getCheckResult(checks[1]),
      milvus: this.getCheckResult(checks[2]),
      mcp_server: this.getCheckResult(checks[3]),
    };

    // Process results and trigger repairs if needed
    let hasStatusChanges = false;
    let hasUnhealthyComponents = false;

    for (const [component, result] of Object.entries(results) as Array<
      [ComponentName, { status: string; error?: string }]
    >) {
      const isHealthy = result.status === "healthy" || result.status === "skipped";
      const wasHealthy = this.previousStatus.get(component) ?? true;
      const statusChanged = wasHealthy !== isHealthy;

      // Update tracking
      this.previousStatus.set(component, isHealthy);
      this.componentHealthy.set(component, isHealthy);

      if (statusChanged || !isHealthy) {
        hasStatusChanges = true;
      }

      if (!isHealthy) {
        hasUnhealthyComponents = true;

        // Only log if this is a new failure (status changed)
        if (statusChanged) {
          console.log(`[HealthMonitor] ❌ ${component} FAILED: ${result.error || "Unknown error"}`);
        }

        // Component is unhealthy
        this.lastError.set(component, result.error || "Unknown error");

        // Check if we should attempt repair (respecting backoff)
        if (this.shouldAttemptRepair(component)) {
          await this.attemptRepair(component);
        } else {
          const nextAttempt = this.calculateNextAttemptTime(component);
          const waitTimeMs = nextAttempt - Date.now();
          // Only log backoff warning if status just changed
          if (statusChanged) {
            console.log(
              `[HealthMonitor] ${component} unhealthy, waiting ${Math.round(waitTimeMs / 1000)}s before next repair attempt (backoff)`
            );
          }
        }
      } else if (this.failureCount.get(component)! > 0) {
        // Component recovered (only log if actually recovering from failure)
        console.log(`[HealthMonitor] ✅ ${component} RECOVERED after ${this.failureCount.get(component)} failed checks`);
        this.resetFailureState(component);
      }
    }

    // Only log summary if there are status changes or unhealthy components
    if (hasStatusChanges || hasUnhealthyComponents) {
      const healthySummary = this.components
        .map((comp) => `${comp}=${this.componentHealthy.get(comp) ? "✓" : "✗"}`)
        .join(", ");
      console.log(`[HealthMonitor] Check complete: ${healthySummary}`);
    }
  }

  /**
   * Helper to extract check result from Promise.allSettled
   */
  private getCheckResult(
    result: PromiseSettledResult<{ status: string; error?: string }>
  ): { status: string; error?: string } {
    if (result.status === "fulfilled") {
      return result.value;
    } else {
      return { status: "unhealthy", error: result.reason?.message || String(result.reason) };
    }
  }

  /**
   * Check if we should attempt repair (respecting exponential backoff)
   */
  private shouldAttemptRepair(component: ComponentName): boolean {
    const lastAttemptTime = this.lastAttempt.get(component);
    if (!lastAttemptTime) {
      return true; // First attempt
    }

    const now = Date.now();
    const backoffMs = this.calculateBackoff(component);
    const timeSinceLastAttempt = now - lastAttemptTime;

    return timeSinceLastAttempt >= backoffMs;
  }

  /**
   * Calculate backoff time based on failure count
   */
  private calculateBackoff(component: ComponentName): number {
    const failures = this.failureCount.get(component) || 0;
    const scheduleIndex = Math.min(failures, this.backoffSchedule.length - 1);
    const backoffMs = this.backoffSchedule[scheduleIndex] ?? this.maxBackoffMs;
    return Math.min(backoffMs, this.maxBackoffMs);
  }

  /**
   * Calculate when the next repair attempt should occur
   */
  private calculateNextAttemptTime(component: ComponentName): number {
    const lastAttemptTime = this.lastAttempt.get(component) || Date.now();
    const backoffMs = this.calculateBackoff(component);
    return lastAttemptTime + backoffMs;
  }

  /**
   * Attempt to repair a failed component
   */
  private async attemptRepair(component: ComponentName): Promise<void> {
    this.metrics.repairsAttempted++;
    this.lastAttempt.set(component, Date.now());

    const failures = this.failureCount.get(component) || 0;
    console.log(`[HealthMonitor] 🔧 Attempting repair of ${component} (failure #${failures + 1})...`);

    let success = false;

    try {
      switch (component) {
        case "postgres_data":
          success = await this.repairPostgreSQL("data");
          break;
        case "postgres_cache":
          success = await this.repairPostgreSQL("cache");
          break;
        case "milvus":
          success = await this.repairMilvus();
          break;
        case "mcp_server":
          success = await this.repairMCPServer();
          break;
      }

      if (success) {
        this.metrics.repairsSucceeded++;
        console.log(`[HealthMonitor] ✅ Successfully repaired ${component}`);
        this.resetFailureState(component);
      } else {
        this.metrics.repairsFailed++;
        this.failureCount.set(component, failures + 1);
        console.error(`[HealthMonitor] ❌ Failed to repair ${component} (attempt ${failures + 1})`);

        // Log critical alert if down for too long
        if (failures >= 15) {
          // 15 attempts = ~30 minutes at 2-min intervals
          console.error(
            `[HealthMonitor] 🚨 CRITICAL: ${component} has been down for >30 minutes. Manual intervention may be required.`
          );
        }
      }
    } catch (error) {
      this.metrics.repairsFailed++;
      this.failureCount.set(component, failures + 1);
      console.error(`[HealthMonitor] ❌ Error during ${component} repair:`, error);
    }
  }

  /**
   * Reset failure state after successful recovery
   */
  private resetFailureState(component: ComponentName): void {
    this.failureCount.set(component, 0);
    this.lastAttempt.delete(component);
    this.componentHealthy.set(component, true);
    this.lastError.delete(component);
  }

  // ========================================================================
  // HEALTH CHECK FUNCTIONS (reuse from healthApi.ts)
  // ========================================================================

  /**
   * Check PostgreSQL data database
   * FIXED: Uses SharedPoolManager singleton instead of creating new Pool
   */
  private async checkPostgresData(): Promise<{ status: string; error?: string }> {
    try {
      // Use singleton pool manager (same pattern as DatadogPerformanceClient)
      const manager = getSharedPoolManager();

      // Execute health check query (automatic connection management)
      await manager.query("SELECT 1 AS health_check");

      return { status: "healthy" };
    } catch (error) {
      return {
        status: "unhealthy",
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Check PostgreSQL cache database
   * FIXED: Uses SharedPoolManager singleton
   */
  private async checkPostgresCache(): Promise<{ status: string; error?: string }> {
    try {
      // Use singleton pool manager with cache credentials
      const manager = getSharedPoolManager({
        user: process.env.DB_USER,
        password: process.env.DB_PASSWORD,
      });

      await manager.query("SELECT 1 AS health_check");

      return { status: "healthy" };
    } catch (error) {
      return {
        status: "unhealthy",
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Check Milvus connectivity
   */
  private async checkMilvus(): Promise<{ status: string; error?: string }> {
    try {
      // Check if Milvus is configured
      if (!process.env.MILVUS_HOST) {
        return { status: "skipped", error: "Milvus not configured" };
      }

      // Check if cache is disabled
      if (process.env.CACHE_ENABLED === "false") {
        return { status: "skipped", error: "Milvus caching disabled" };
      }

      // Import milvusCache from setup
      const { milvusCache } = await import("../setup");

      if (!milvusCache || !milvusCache.client) {
        return {
          status: "unhealthy",
          error: "Milvus client not initialized",
        };
      }

      return { status: "healthy" };
    } catch (error) {
      return {
        status: "unhealthy",
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Check MCP server connectivity
   */
  private async checkMCPServer(): Promise<{ status: string; error?: string }> {
    try {
      const { mastraMCPClient } = await import("../setup");

      const toolsObj = await mastraMCPClient.mcp.getToolsets();
      const toolCount = Object.values(toolsObj).reduce((acc, tools) => acc + Object.keys(tools).length, 0);

      if (toolCount === 0) {
        return {
          status: "degraded",
          error: "MCP server accessible but no tools available",
        };
      }

      return { status: "healthy" };
    } catch (error) {
      return {
        status: "unhealthy",
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  // ========================================================================
  // REPAIR FUNCTIONS
  // ========================================================================

  /**
   * Repair PostgreSQL connection
   */
  private async repairPostgreSQL(type: "data" | "cache"): Promise<boolean> {
    try {
      const { PostgresBaseClient } = await import("../databases/PostgresBaseClient");

      // Create a test client with appropriate credentials
      const config =
        type === "data"
          ? {
              host: process.env.DB_HOST,
              port: Number(process.env.DB_PORT),
              user: process.env.DATA_DB_USER,
              password: process.env.DATA_DB_PASSWORD,
              database: process.env.DB_NAME,
            }
          : {
              host: process.env.DB_HOST,
              port: Number(process.env.DB_PORT),
              user: process.env.DB_USER,
              password: process.env.DB_PASSWORD,
              database: process.env.DB_NAME,
            };

      const testClient = new PostgresBaseClient(config);

      // Attempt reconnection
      await testClient.reconnect();

      // Test connection
      const isHealthy = await testClient.testConnection();

      // Cleanup test client
      await testClient.disconnect();

      return true;
    } catch (error) {
      console.error(`[HealthMonitor] PostgreSQL (${type}) repair failed:`, error);
      return false;
    }
  }

  /**
   * Repair Milvus connection
   */
  private async repairMilvus(): Promise<boolean> {
    try {
      const { MilvusCacherClient } = await import("../databases/MilvusClient");

      const host = process.env.MILVUS_HOST as string;
      const port = process.env.MILVUS_PORT as string;
      const address = `${host}:${port}`;
      const username = process.env.MILVUS_USER as string;
      const password = process.env.MILVUS_KEY as string;

      // Import setup to get pgClient
      const { pgClient, milvusCache: existingCache } = await import("../setup");

      // Check if we have an existing instance with reconnect method
      if (existingCache && typeof existingCache.reconnect === "function") {
        const success = await existingCache.reconnect();
        if (success) {
          console.log("[HealthMonitor] Milvus reconnected using existing instance");
          return true;
        }
      }

      // If reconnect failed or not available, create new instance
      const newMilvusCache = new MilvusCacherClient({
        address,
        username,
        password,
        pgClient,
      });

      await newMilvusCache.client.connectPromise;

      // Update global singleton
      (globalThis as any).__milvusCache = newMilvusCache;

      console.log("[HealthMonitor] Milvus reconnected with new instance");
      return true;
    } catch (error) {
      console.error("[HealthMonitor] Milvus repair failed:", error);
      return false;
    }
  }

  /**
   * Repair MCP server connection
   */
  private async repairMCPServer(): Promise<boolean> {
    try {
      const { mastraMCPClient } = await import("../setup");

      // Use existing checkConnection method which handles reconnection
      const isConnected = await mastraMCPClient.checkConnection();

      if (isConnected) {
        console.log("[HealthMonitor] MCP server reconnected");
        return true;
      }

      return false;
    } catch (error) {
      console.error("[HealthMonitor] MCP server repair failed:", error);
      return false;
    }
  }

  // ========================================================================
  // METRICS
  // ========================================================================

  /**
   * Get current metrics
   */
  getMetrics(): HealthMonitorMetrics {
    const componentStatus: Record<string, ComponentStatus> = {};

    for (const component of this.components) {
      componentStatus[component] = {
        healthy: this.componentHealthy.get(component) || false,
        failureCount: this.failureCount.get(component) || 0,
        lastAttempt: this.lastAttempt.get(component) || null,
        nextAttempt: this.lastAttempt.get(component)
          ? this.calculateNextAttemptTime(component)
          : null,
        lastError: this.lastError.get(component),
      };
    }

    return {
      enabled: this.enabled,
      checkIntervalMs: this.checkIntervalMs,
      checksPerformed: this.metrics.checksPerformed,
      repairsAttempted: this.metrics.repairsAttempted,
      repairsSucceeded: this.metrics.repairsSucceeded,
      repairsFailed: this.metrics.repairsFailed,
      componentStatus,
      lastCheckTime: this.metrics.lastCheckTime,
    };
  }
}
