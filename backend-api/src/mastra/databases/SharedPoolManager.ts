/**
 * SharedPoolManager - Production-grade Singleton Database Connection Pool Manager
 * ================================================================================
 *
 * Thread-safe singleton connection pool for PostgreSQL using pg.Pool.
 * Mirrors the design of annotetsec-agentic-mcp-servers-repo/src/api/db_pool.py
 *
 * Features:
 * - Double-checked locking pattern for thread safety
 * - Connection validation with health check TTL caching
 * - Metrics tracking (checkouts, returns, errors, wait times)
 * - Exponential backoff retry for transient errors
 * - Graceful shutdown with close_all()
 * - Thread-safeproject Mapping initialization
 *
 * Usage:
 *   // Get singleton instance (first call initializes)
 *   const pool = getSharedPoolManager();
 *
 *   // Execute query
 *   const result = await pool.query("SELECT * FROM table WHERE id = $1", [id]);
 *
 *   // Get project mapping (thread-safe)
 *   const { projectMapping } = await pool.getProjectMapping();
 *
 *   // On app shutdown
 *   await pool.closeAll();
 */

import { Pool, type PoolClient, type QueryResult } from "pg";
import * as fs from "fs";
import * as path from "path";
import { Searcher } from "fast-fuzzy";
import {
  type ProjectMappingConfig,
  parseProjectMapping,
} from "../types/projectMapping";

// ============================================================================
// CONFIGURATION
// ============================================================================

interface PoolConfig {
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
  max?: number;                    // Maximum number of clients in the pool
  min?: number;                    // Minimum number of idle clients
  idleTimeoutMillis?: number;      // How long a client is allowed to remain idle
  connectionTimeoutMillis?: number; // Max time to wait for a connection
  statementTimeout?: number;        // Statement timeout in ms
}

// ============================================================================
// METRICS TRACKING
// ============================================================================

interface PoolMetrics {
  totalCheckouts: number;
  totalReturns: number;
  activeConnections: number;
  validationFailures: number;
  staleConnections: number;
  poolExhaustionEvents: number;
  totalWaitTimeMs: number;
  maxWaitTimeMs: number;
  queriesExecuted: number;
  queriesRetried: number;
  queryErrors: number;
}

class MetricsTracker {
  private metrics: PoolMetrics = {
    totalCheckouts: 0,
    totalReturns: 0,
    activeConnections: 0,
    validationFailures: 0,
    staleConnections: 0,
    poolExhaustionEvents: 0,
    totalWaitTimeMs: 0,
    maxWaitTimeMs: 0,
    queriesExecuted: 0,
    queriesRetried: 0,
    queryErrors: 0,
  };

  recordCheckout(waitTimeMs: number = 0): void {
    this.metrics.totalCheckouts++;
    this.metrics.activeConnections++;
    this.metrics.totalWaitTimeMs += waitTimeMs;
    this.metrics.maxWaitTimeMs = Math.max(this.metrics.maxWaitTimeMs, waitTimeMs);
  }

  recordReturn(): void {
    this.metrics.totalReturns++;
    this.metrics.activeConnections = Math.max(0, this.metrics.activeConnections - 1);
  }

  recordValidationFailure(): void {
    this.metrics.validationFailures++;
  }

  recordStaleConnection(): void {
    this.metrics.staleConnections++;
  }

  recordPoolExhaustion(): void {
    this.metrics.poolExhaustionEvents++;
  }

  recordQuery(options: { retried?: boolean; error?: boolean } = {}): void {
    this.metrics.queriesExecuted++;
    if (options.retried) this.metrics.queriesRetried++;
    if (options.error) this.metrics.queryErrors++;
  }

  getMetrics(): PoolMetrics & { avgWaitTimeMs: number } {
    const avgWaitTimeMs = this.metrics.totalCheckouts > 0
      ? this.metrics.totalWaitTimeMs / this.metrics.totalCheckouts
      : 0;
    return { ...this.metrics, avgWaitTimeMs: Math.round(avgWaitTimeMs * 100) / 100 };
  }

  reset(): void {
    this.metrics = {
      totalCheckouts: 0,
      totalReturns: 0,
      activeConnections: 0,
      validationFailures: 0,
      staleConnections: 0,
      poolExhaustionEvents: 0,
      totalWaitTimeMs: 0,
      maxWaitTimeMs: 0,
      queriesExecuted: 0,
      queriesRetried: 0,
      queryErrors: 0,
    };
  }
}

// ============================================================================
// TRANSIENT ERROR CODES (PostgreSQL)
// ============================================================================

const TRANSIENT_ERROR_CODES = new Set([
  '08000',  // Connection exception
  '08003',  // Connection does not exist
  '08006',  // Connection failure
  '08001',  // SQL client unable to establish SQL connection
  '08004',  // SQL server rejected SQL connection
  '57P01',  // Admin shutdown
  '57P02',  // Crash shutdown
  '57P03',  // Cannot connect now
  '40001',  // Serialization failure
  '40P01',  // Deadlock detected
]);

// ============================================================================
// SHARED POOL MANAGER (SINGLETON)
// ============================================================================

class SharedPoolManager {
  // Singleton instance
  private static instance: SharedPoolManager | null = null;
  // BUG FIX #3: Removed unused initLock - JavaScript is single-threaded, simple null check is sufficient

  // Pool and configuration
  private pool: Pool | null = null;
  private config: PoolConfig;
  private metrics: MetricsTracker;

  // Health check TTL cache (connection id -> last validated timestamp)
  private healthCache: Map<number, number> = new Map();
  private static readonly HEALTH_CHECK_TTL_MS = 30000; // 30 seconds
  private static readonly MAX_HEALTH_CACHE_SIZE = 1000; // FIX: Prevent unbounded growth

  // Project mapping (thread-safe initialization with TTL cache)
  private projectMapping: ProjectMappingConfig | null = null;
  private normalizationMap: Record<string, string> | null = null;
  private mappingInitPromise: Promise<void> | null = null;
  private mappingLoadedAt: number = 0;
  private static readonly MAPPING_TTL_MS = 5 * 60 * 1000; // 5 minutes

  private constructor(config?: PoolConfig) {
    // SharedPoolManager uses DATA_DB_* credentials for public schema (datadog, snyk)
    // Falls back to DB_* for backwards compatibility
    const resolvedUser = config?.user || process.env.DATA_DB_USER || process.env.DB_USER || "svc_annot_dev";
    const resolvedPassword = config?.password || process.env.DATA_DB_PASSWORD || process.env.DB_PASSWORD;
    console.log(`[SharedPoolManager] DB credentials configured: DATA_DB_USER=${process.env.DATA_DB_USER ? 'set' : 'unset'}, DB_USER=${process.env.DB_USER ? 'set' : 'unset'}`);
    console.log(`[SharedPoolManager] Password configured: ${resolvedPassword ? 'yes' : 'no'}`);
    this.config = {
      host: config?.host || process.env.DB_HOST || "",
      port: config?.port || Number(process.env.DB_PORT) || 5432,
      user: resolvedUser,
      password: config?.password || process.env.DATA_DB_PASSWORD || process.env.DB_PASSWORD,
      database: config?.database || process.env.DB_NAME || "data-ingestion",
      max: config?.max || 50,
      min: config?.min || 5,
      idleTimeoutMillis: config?.idleTimeoutMillis || 30000,
      connectionTimeoutMillis: config?.connectionTimeoutMillis || 15000,
      statementTimeout: config?.statementTimeout || 30000,
    };
    this.metrics = new MetricsTracker();
  }

  /**
   * Get singleton instance with double-checked locking pattern.
   * Thread-safe initialization.
   */
  static getInstance(config?: PoolConfig): SharedPoolManager {
    // Fast path: already initialized
    if (SharedPoolManager.instance !== null) {
      return SharedPoolManager.instance;
    }

    // Slow path: create instance (only first caller will succeed)
    if (!SharedPoolManager.instance) {
      SharedPoolManager.instance = new SharedPoolManager(config);
      console.log("[SharedPoolManager] Singleton instance created");
    }

    return SharedPoolManager.instance;
  }

  /**
   * Reset singleton instance (for testing only).
   * Closes all connections and allows re-initialization.
   */
  static async resetInstance(): Promise<void> {
    if (SharedPoolManager.instance) {
      await SharedPoolManager.instance.closeAll();
      SharedPoolManager.instance = null;
      console.log("[SharedPoolManager] Singleton instance reset");
    }
  }

  /**
   * Get the shared connection pool, creating it if necessary.
   */
  getPool(): Pool {
    if (!this.pool) {
      console.log("[SharedPoolManager] Creating shared PostgreSQL connection pool...");
      console.log(`[SharedPoolManager] Config: ${this.config.host}:${this.config.port}/${this.config.database} (max=${this.config.max})`);

      // Determine SSL config from environment
      // DB_SSL not set (default) = SSL enabled for AWS RDS
      // DB_SSL=false = no SSL (explicit, for local dev)
      const sslEnv = process.env.DB_SSL?.toLowerCase();
      const sslConfig = sslEnv === 'false'
        ? false  // Explicitly disabled
        : { rejectUnauthorized: false };  // Default: SSL on (AWS RDS)

      this.pool = new Pool({
        host: this.config.host,
        port: this.config.port,
        user: this.config.user,
        password: this.config.password,
        database: this.config.database,
        max: this.config.max,
        min: this.config.min,
        idleTimeoutMillis: this.config.idleTimeoutMillis,
        connectionTimeoutMillis: this.config.connectionTimeoutMillis,
        ssl: sslConfig,
      });

      // Event handlers
      this.pool.on('connect', () => {
        console.log("[SharedPoolManager] New client connected to pool");
      });

      this.pool.on('error', (err) => {
        console.error("[SharedPoolManager] Unexpected pool error:", err.message);
      });

      this.pool.on('remove', () => {
        console.log("[SharedPoolManager] Client removed from pool");
      });
    }
    return this.pool;
  }

  /**
   * Check if connection was recently validated (within TTL).
   */
  private isConnectionHealthy(clientId: number): boolean {
    const lastValidated = this.healthCache.get(clientId);
    if (lastValidated) {
      const elapsed = Date.now() - lastValidated;
      return elapsed < SharedPoolManager.HEALTH_CHECK_TTL_MS;
    }
    return false;
  }

  /**
   * Update health check timestamp for connection.
   */
  private updateHealthCache(clientId: number): void {
    // FIX: Cleanup if cache is getting too large to prevent memory leaks
    if (this.healthCache.size > SharedPoolManager.MAX_HEALTH_CACHE_SIZE) {
      this.cleanupHealthCache();
    }
    this.healthCache.set(clientId, Date.now());
  }

  /**
   * Remove stale connection from health cache.
   */
  private removeFromHealthCache(clientId: number): void {
    this.healthCache.delete(clientId);
  }

  /**
   * FIX: Cleanup stale entries from health cache to prevent memory leaks.
   * Called automatically when cache grows too large.
   */
  private cleanupHealthCache(): void {
    const now = Date.now();
    const expiredEntries: number[] = [];

    for (const [clientId, timestamp] of this.healthCache.entries()) {
      // Remove entries older than 2x TTL (definitely stale)
      if (now - timestamp > SharedPoolManager.HEALTH_CHECK_TTL_MS * 2) {
        expiredEntries.push(clientId);
      }
    }

    for (const clientId of expiredEntries) {
      this.healthCache.delete(clientId);
    }

    if (expiredEntries.length > 0) {
      console.log(`[SharedPoolManager] Cleaned up ${expiredEntries.length} stale health cache entries`);
    }
  }

  /**
   * Get a validated connection from pool with retry logic.
   * Implements exponential backoff for stale connections and pool exhaustion.
   */
  private async getValidatedConnection(maxRetries: number = 3): Promise<PoolClient> {
    const t0 = Date.now();
    // FIX: Explicit connection acquisition timeout (separate from pool's connectionTimeoutMillis)
    const CONNECTION_ACQUIRE_TIMEOUT_MS = 10000;

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        const pool = this.getPool();

        // FIX: Add explicit timeout wrapper to connection acquisition
        const client = await Promise.race([
          pool.connect(),
          new Promise<never>((_, reject) =>
            setTimeout(
              () => reject(new Error(`Connection acquisition timeout after ${CONNECTION_ACQUIRE_TIMEOUT_MS}ms`)),
              CONNECTION_ACQUIRE_TIMEOUT_MS
            )
          )
        ]);

        // Generate a pseudo client ID for health caching
        const clientId = (client as any).processID || Date.now();

        // Check if recently validated (TTL caching)
        if (this.isConnectionHealthy(clientId)) {
          const waitTimeMs = Date.now() - t0;
          this.metrics.recordCheckout(waitTimeMs);
          return client;
        }

        // Validate connection with SELECT 1
        try {
          await client.query('SELECT 1');
          this.updateHealthCache(clientId);
          const waitTimeMs = Date.now() - t0;
          this.metrics.recordCheckout(waitTimeMs);
          return client;
        } catch (validationError) {
          // Connection is stale
          this.removeFromHealthCache(clientId);
          this.metrics.recordStaleConnection();
          this.metrics.recordValidationFailure();
          console.warn(`[SharedPoolManager] Stale connection (attempt ${attempt + 1}/${maxRetries})`);
          client.release(true); // Release and destroy

          if (attempt >= maxRetries - 1) {
            throw new Error(`Failed to get valid database connection after ${maxRetries} attempts`);
          }
        }
      } catch (error: unknown) {
        const errMsg = error instanceof Error ? error.message : String(error);

        if (errMsg.includes('timeout') || errMsg.includes('exhausted')) {
          this.metrics.recordPoolExhaustion();
        }

        if (attempt < maxRetries - 1) {
          const waitTime = 100 * Math.pow(2, attempt); // 100ms, 200ms, 400ms
          console.warn(`[SharedPoolManager] Connection error (attempt ${attempt + 1}/${maxRetries}): ${errMsg}. Retrying in ${waitTime}ms...`);
          await this.sleep(waitTime);
        } else {
          throw error;
        }
      }
    }

    throw new Error("Unexpected state in getValidatedConnection");
  }

  /**
   * Execute a query with automatic connection management and retry logic.
   */
  async query<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
    options: { timeoutMs?: number; maxRetries?: number } = {}
  ): Promise<{ rows: T[]; rowCount: number; runtimeMs: number }> {
    const { timeoutMs = 30000, maxRetries = 3 } = options;
    let lastError: Error | null = null;
    let totalRuntimeMs = 0;

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      const client = await this.getValidatedConnection();
      try {
        // Set statement timeout
        await client.query(`SET statement_timeout = ${timeoutMs}`);

        const t0 = Date.now();
        const result: QueryResult = params
          ? await client.query(sql, params)
          : await client.query(sql);
        const runtimeMs = Date.now() - t0;
        totalRuntimeMs += runtimeMs;

        if (attempt > 0) {
          console.log(`[SharedPoolManager] Query succeeded on retry ${attempt + 1}: ${result.rowCount} rows in ${runtimeMs}ms`);
          this.metrics.recordQuery({ retried: true });
        } else {
          this.metrics.recordQuery();
        }

        return {
          rows: result.rows as T[],
          rowCount: result.rowCount ?? 0,
          runtimeMs: totalRuntimeMs,
        };
      } catch (error: unknown) {
        lastError = error instanceof Error ? error : new Error(String(error));
        const pgError = error as { code?: string };

        // Check if transient error
        if (pgError.code && TRANSIENT_ERROR_CODES.has(pgError.code)) {
          if (attempt < maxRetries - 1) {
            const waitTime = 100 * Math.pow(2, attempt);
            console.warn(`[SharedPoolManager] Transient error (attempt ${attempt + 1}/${maxRetries}): ${lastError.message}. Retrying in ${waitTime}ms...`);
            await this.sleep(waitTime);
            continue;
          }
        }

        // Non-transient or max retries reached
        this.metrics.recordQuery({ error: true });
        throw lastError;
      } finally {
        client.release();
        this.metrics.recordReturn();
      }
    }

    if (lastError) throw lastError;
    throw new Error("Unexpected state in query");
  }

  /**
   * Execute query and return single row (or null).
   */
  async querySingle<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[]
  ): Promise<T | null> {
    const result = await this.query<T>(sql, params);
    return result.rows[0] ?? null;
  }

  // ==========================================================================
  // PROJECT MAPPING (Thread-safe)
  // ==========================================================================

  /**
   * Thread-safe project mapping initialization.
   * Uses Promise-based locking to ensure only one initialization runs.
   */
  async getProjectMapping(): Promise<{
    projectMapping: ProjectMappingConfig;
    normalizationMap: Record<string, string>;
  }> {
    const now = Date.now();
    const isCacheValid = this.projectMapping &&
                         this.normalizationMap &&
                         (now - this.mappingLoadedAt) < SharedPoolManager.MAPPING_TTL_MS;

    // Fast path: already loaded and not expired
    if (isCacheValid) {
      return {
        projectMapping: this.projectMapping!,
        normalizationMap: this.normalizationMap!,
      };
    }

    // If cache expired, reset the init promise to allow reload
    if (this.mappingInitPromise && this.mappingLoadedAt > 0 && (now - this.mappingLoadedAt) >= SharedPoolManager.MAPPING_TTL_MS) {
      console.log("[SharedPoolManager] Project mapping cache expired, reloading...");
      this.mappingInitPromise = null;
    }

    // If initialization is in progress, wait for it
    if (this.mappingInitPromise) {
      await this.mappingInitPromise;
      return {
        projectMapping: this.projectMapping!,
        normalizationMap: this.normalizationMap!,
      };
    }

    // Start initialization (thread-safe via Promise)
    this.mappingInitPromise = this.doLoadProjectMapping();
    await this.mappingInitPromise;

    return {
      projectMapping: this.projectMapping!,
      normalizationMap: this.normalizationMap!,
    };
  }

  /**
   * Internal: Actually load the project mapping file.
   */
  private async doLoadProjectMapping(): Promise<void> {
    const possiblePaths = [
      process.env.PROJECT_NAME_MAPPING_PATH,
      path.join(__dirname, "../../data/projectMapping.json"),
      path.join(__dirname, "../data/projectMapping.json"),
      "/usr/src/data/projectMapping.json",
      path.resolve(process.cwd(), "src/data/projectMapping.json"),
    ].filter(Boolean) as string[];

    let mappingPath: string | null = null;
    for (const p of possiblePaths) {
      if (fs.existsSync(p)) {
        mappingPath = p;
        console.log(`[SharedPoolManager] Found projectMapping.json at: ${p}`);
        break;
      }
    }

    if (!mappingPath) {
      console.error(`[SharedPoolManager] Could not find projectMapping.json in:`, possiblePaths);
      throw new Error(`Failed to load project mapping: File not found`);
    }

    try {
      const content = fs.readFileSync(mappingPath, "utf-8");
      const parsed = JSON.parse(content);

      this.projectMapping = parseProjectMapping(parsed);

      // Build normalization map from synonyms
      this.normalizationMap = {};
      for (const canonicalKey in this.projectMapping) {
        const entry = this.projectMapping[canonicalKey];
        if (entry && Array.isArray(entry.synonyms)) {
          for (const synonym of entry.synonyms) {
            this.normalizationMap[synonym.toLowerCase()] = canonicalKey;
          }
        }
      }

      console.log(`[SharedPoolManager] Loaded project mapping: ${Object.keys(this.projectMapping).length} projects`);
      this.mappingLoadedAt = Date.now();
    } catch (error: unknown) {
      const errMsg = error instanceof Error ? error.message : String(error);
      console.error("[SharedPoolManager] Failed to load project mapping:", errMsg);
      throw new Error(`Failed to load project mapping: ${errMsg}`);
    }
  }

  /**
   * Resolve project name to canonical key using fuzzy matching.
   * Mirrors Python helper_methods.py check_for_project_name_mapping() behavior
   * using fast-fuzzy (equivalent to thefuzz with partial_ratio).
   *
   * @param projectName User input project name
   * @param scoreThreshold Minimum match score (0-100), default 90
   */
  async resolveProjectName(projectName: string, scoreThreshold: number = 90): Promise<string | null> {
    const { normalizationMap } = await this.getProjectMapping();

    const normalized = projectName.toLowerCase().trim();

    // Fast path: exact match
    if (normalizationMap[normalized]) {
      return normalizationMap[normalized] as string;
    }

    // Fuzzy match using fast-fuzzy (similar to Python's thefuzz.fuzz.partial_ratio)
    const choices = Object.keys(normalizationMap);
    const searcher = new Searcher(choices, {
      caseSensitive: false,
      returnMatchData: true,
      threshold: scoreThreshold / 100, // fast-fuzzy uses 0-1 scale
      keySelector: (s) => s,
    });

    const results = searcher.search(normalized);

    if (results.length > 0) {
      const bestMatch = results[0];
      // bestMatch.item is the matched synonym, bestMatch.score is 0-1
      if (bestMatch && bestMatch.item) {
        const matchedSynonym = bestMatch.item;
        const canonicalName = normalizationMap[matchedSynonym];
        console.log(`[SharedPoolManager] Fuzzy matched "${projectName}" → "${matchedSynonym}" → canonical: "${canonicalName}" (score: ${(bestMatch.score * 100).toFixed(0)}%)`);
        return canonicalName as string;
      }
    }

    console.warn(`[SharedPoolManager] No project mapping found for: "${projectName}"`);
    return null;
  }

  // ==========================================================================
  // POOL MANAGEMENT
  // ==========================================================================

  /**
   * Get current pool statistics.
   */
  getPoolStats(): {
    config: {
      max: number;
      min: number;
      host: string;
      database: string;
    };
    pool: {
      totalCount: number;
      idleCount: number;
      waitingCount: number;
    };
    metrics: PoolMetrics & { avgWaitTimeMs: number };
    healthCacheSize: number;
  } {
    const pool = this.getPool();
    return {
      config: {
        max: this.config.max!,
        min: this.config.min!,
        host: this.config.host!,
        database: this.config.database!,
      },
      pool: {
        totalCount: pool.totalCount,
        idleCount: pool.idleCount,
        waitingCount: pool.waitingCount,
      },
      metrics: this.metrics.getMetrics(),
      healthCacheSize: this.healthCache.size,
    };
  }

  /**
   * Close all connections gracefully.
   * Call this on application shutdown.
   * Uses 5-second timeout to prevent hanging on stuck connections.
   */
  async closeAll(): Promise<void> {
    if (this.pool) {
      console.log("[SharedPoolManager] Closing all database connections...");

      // Timeout wrapper to prevent hanging on stuck connections
      const closePromise = this.pool.end();
      const timeoutPromise = new Promise<void>((_, reject) =>
        setTimeout(() => reject(new Error("Pool close timeout after 5000ms")), 5000)
      );

      try {
        await Promise.race([closePromise, timeoutPromise]);
      } catch (err) {
        console.warn("[SharedPoolManager] Pool close warning:", err);
        // Continue cleanup even if pool.end() fails/times out
      }

      this.pool = null;
      this.healthCache.clear();
      console.log("[SharedPoolManager] All connections closed");
    }
  }

  /**
   * Test connection to the database.
   */
  async testConnection(): Promise<boolean> {
    try {
      await this.query("SELECT 1");
      console.log("[SharedPoolManager] Connection test successful");
      return true;
    } catch (error: unknown) {
      const errMsg = error instanceof Error ? error.message : String(error);
      console.error("[SharedPoolManager] Connection test failed:", errMsg);
      return false;
    }
  }

  /**
   * Reset metrics (for testing).
   */
  resetMetrics(): void {
    this.metrics.reset();
  }

  // ==========================================================================
  // UTILITIES
  // ==========================================================================

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}

// ============================================================================
// EXPORTS
// ============================================================================

/**
 * Get the singleton SharedPoolManager instance.
 */
export function getSharedPoolManager(config?: PoolConfig): SharedPoolManager {
  return SharedPoolManager.getInstance(config);
}

export { SharedPoolManager, type PoolConfig, type PoolMetrics };
