/**
 * CardCacheClient - Caching layer for Card API responses
 *
 * Provides a unified caching mechanism for all card types:
 * - functional, operational, vulnerability, sprints, code_quality, performance
 *
 * Features:
 * - TTL-based cache expiration (configurable per card type)
 * - Cache key based on: card_type + project_name + platform (for vulnerability)
 * - Automatic cache invalidation on TTL expiry
 * - Cache hit/miss logging for analytics
 */

import { Pool } from "pg";

// =============================================================================
// HELPER: Safe JSON Stringify with Circular Reference Handling
// =============================================================================

/**
 * Safe JSON.stringify wrapper that handles circular references.
 * FIX: Added to handle circular references in cached data.
 *
 * @param value - Value to stringify
 * @param fallback - Fallback string if stringify fails (default: "{}")
 * @returns JSON string or fallback
 */
function safeStringify(value: any, fallback: string = "{}"): string {
  try {
    return JSON.stringify(value);
  } catch (error) {
    console.warn("[CardCacheClient] JSON.stringify failed, attempting with circular reference handler:", error);
    // Handle circular references by using a replacer
    try {
      const seen = new WeakSet();
      return JSON.stringify(value, (key, val) => {
        if (typeof val === "object" && val !== null) {
          if (seen.has(val)) return "[Circular]";
          seen.add(val);
        }
        return val;
      });
    } catch (innerError) {
      console.error("[CardCacheClient] JSON.stringify with replacer also failed:", innerError);
      return fallback;
    }
  }
}

// =============================================================================
// CACHE CONFIGURATION
// =============================================================================

// Default TTL: 24 hours for all card types
const TWENTY_FOUR_HOURS = 24 * 60 * 60; // 86400 seconds

export const CARD_CACHE_TTL: Record<string, number> = {
  functional: TWENTY_FOUR_HOURS,              // 24 hours
  operational: TWENTY_FOUR_HOURS,             // 24 hours
  vulnerability: TWENTY_FOUR_HOURS,           // 24 hours
  vulnerability_platforms: TWENTY_FOUR_HOURS, // 24 hours - platforms dropdown
  vulnerability_types: TWENTY_FOUR_HOURS,     // 24 hours - vulnerability types dropdown
  sprint: TWENTY_FOUR_HOURS,                  // 24 hours
  sprintdata: TWENTY_FOUR_HOURS,              // 24 hours
  code_quality: TWENTY_FOUR_HOURS,            // 24 hours
  quality: TWENTY_FOUR_HOURS,                 // 24 hours
  performance: 6 * 60 * 60,                   // 6 hours - refreshes more frequently for live latency data
  umbrella: 3 * 60 * 60,                      // 3 hours - Cisco Umbrella DNS security (org-wide, synced daily at 6AM EST)
  application_info: TWENTY_FOUR_HOURS,        // 24 hours
  // Insights and suggested questions cache
  insights: 6 * 60 * 60,                      // 6 hours - top 3 insights per card type
  suggested_questions: TWENTY_FOUR_HOURS,     // 24 hours - suggested questions per card type
  // Comparison card caches
  teamcomparison: TWENTY_FOUR_HOURS,          // 24 hours - sprint data comparison
  performancecomparison: 6 * 60 * 60,         // 6 hours - latency/performance comparison
  qualitycomparison: TWENTY_FOUR_HOURS,       // 24 hours - code quality comparison
  functionalcomparison: TWENTY_FOUR_HOURS,    // 24 hours - functional quality comparison
  vuln_trend_comparison: TWENTY_FOUR_HOURS,   // 24 hours - vulnerability trend comparison (two teams)
  vuln_trend_analysis: TWENTY_FOUR_HOURS,     // 24 hours - vulnerability trend analysis (single team)
  // Scorecard config cache
  scorecard_config: 900,                      // 15 minutes
};

// =============================================================================
// TYPE DEFINITIONS
// =============================================================================

export interface CacheEntry {
  id: string;
  card_type: string;
  project_name: string;
  platform: string | null;
  time_period: number | null;  // Time period in days (e.g., 7, 30, 90)
  cache_data: any;
  created_at: Date;
  expires_at: Date;
  hit_count: number;
}

export interface CacheResult {
  hit: boolean;
  data: any | null;
  cacheKey: string;
  age?: number; // Age in seconds
}

// =============================================================================
// CARD CACHE CLIENT
// =============================================================================

export class CardCacheClient {
  private pool: Pool;
  private static instance: CardCacheClient | null = null;

  constructor() {
    // Determine SSL config from environment
    // DB_SSL not set (default) = SSL enabled for AWS RDS
    // DB_SSL=false = no SSL (explicit, for local dev)
    const sslEnv = process.env.DB_SSL?.toLowerCase();
    const sslConfig = sslEnv === 'false'
      ? false  // Explicitly disabled
      : { rejectUnauthorized: false };  // Default: SSL on (AWS RDS)

    this.pool = new Pool({
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT) || 5432,
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: process.env.DB_NAME,
      max: 5, // Small pool for cache operations
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000,
      ssl: sslConfig,
    });
  }

  /**
   * Get singleton instance
   */
  static getInstance(): CardCacheClient {
    if (!CardCacheClient.instance) {
      console.log("[CardCacheClient] Initializing singleton instance...");
      CardCacheClient.instance = new CardCacheClient();
    }
    return CardCacheClient.instance;
  }

  /**
   * Generate cache key from parameters
   */
  private generateCacheKey(cardType: string, projectName: string, platform?: string, timePeriod?: number): string {
    const normalizedCard = cardType.toLowerCase().trim();
    const normalizedProject = projectName.toLowerCase().trim();
    const normalizedPlatform = platform?.toLowerCase().trim() || "all";
    const normalizedTimePeriod = timePeriod ?? 0; // 0 means no specific time period

    return `${normalizedCard}:${normalizedProject}:${normalizedPlatform}:${normalizedTimePeriod}`;
  }

  /**
   * Get TTL for a card type (in seconds)
   */
  private getTTL(cardType: string): number {
    const normalized = cardType.toLowerCase().trim();
    return CARD_CACHE_TTL[normalized] || 5 * 60; // Default 5 minutes
  }

  /**
   * Check cache for existing valid entry
   */
  async get(
    cardType: string,
    projectName: string,
    platform?: string,
    timePeriod?: number
  ): Promise<CacheResult> {
    const cacheKey = this.generateCacheKey(cardType, projectName, platform, timePeriod);
    const client = await this.pool.connect();

    try {
      // Query for valid (non-expired) cache entry
      const result = await client.query(
        `SELECT id, cache_data, created_at, expires_at, hit_count
         FROM annotetreporting.card_cache
         WHERE card_type = $1
           AND project_name = $2
           AND COALESCE(platform, 'all') = $3
           AND COALESCE(time_period, 0) = $4
           AND expires_at > NOW()
         ORDER BY created_at DESC
         LIMIT 1`,
        [cardType.toLowerCase(), projectName.toLowerCase(), platform?.toLowerCase() || "all", timePeriod ?? 0]
      );

      if (result.rows.length > 0) {
        const row = result.rows[0];
        const age = Math.floor((Date.now() - new Date(row.created_at).getTime()) / 1000);

        // Update hit count asynchronously (don't await)
        // FIX: Log errors instead of silently swallowing them
        this.incrementHitCount(row.id).catch((err) => {
          console.warn(`[CardCacheClient] Failed to increment hit count for ${cacheKey}: ${err.message}`);
          // Connection is auto-released via pool, so no cleanup needed
        });

        console.log(`[CardCacheClient] CACHE HIT for ${cacheKey} (age: ${age}s)`);
        return {
          hit: true,
          data: row.cache_data,
          cacheKey,
          age,
        };
      }

      console.log(`[CardCacheClient] CACHE MISS for ${cacheKey}`);
      return {
        hit: false,
        data: null,
        cacheKey,
      };
    } catch (error: any) {
      // Graceful degradation: If cache table doesn't exist or no permissions, return cache miss
      if (error.code === '42P01') { // 42P01 = undefined table
        console.warn(`[CardCacheClient] Cache table doesn't exist - cache disabled`);
      } else if (error.code === '42501') { // 42501 = insufficient privilege
        console.warn(`[CardCacheClient] No SELECT permission on cache table - cache disabled`);
      } else {
        console.error(`[CardCacheClient] Error checking cache: ${error.message}`);
      }
      return {
        hit: false,
        data: null,
        cacheKey,
      };
    } finally {
      client.release();
    }
  }

  /**
   * Store data in cache
   */
  async set(
    cardType: string,
    projectName: string,
    data: any,
    platform?: string,
    timePeriod?: number,
    customTTL?: number
  ): Promise<boolean> {
    const cacheKey = this.generateCacheKey(cardType, projectName, platform, timePeriod);
    // FIX #4: Validate TTL to prevent invalid values (1 second to 7 days max)
    const rawTTL = customTTL || this.getTTL(cardType);
    const ttl = Math.max(1, Math.min(rawTTL, 86400 * 7));
    const client = await this.pool.connect();

    try {
      // FIX #6: Use transaction to prevent race condition in DELETE + INSERT
      await client.query('BEGIN');

      // Delete any existing cache for this key first
      await client.query(
        `DELETE FROM annotetreporting.card_cache
         WHERE card_type = $1
           AND project_name = $2
           AND COALESCE(platform, 'all') = $3
           AND COALESCE(time_period, 0) = $4`,
        [cardType.toLowerCase(), projectName.toLowerCase(), platform?.toLowerCase() || "all", timePeriod ?? 0]
      );

      // Insert new cache entry
      // FIX #4: Use parameterized make_interval() to prevent SQL injection
      // FIX: Use safeStringify to handle circular references
      await client.query(
        `INSERT INTO annotetreporting.card_cache
         (id, card_type, project_name, platform, time_period, cache_data, created_at, expires_at, hit_count)
         VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW() + make_interval(secs => $7), 0)`,
        [
          `${cacheKey}:${Date.now()}`,
          cardType.toLowerCase(),
          projectName.toLowerCase(),
          platform?.toLowerCase() || "all",
          timePeriod ?? 0,
          safeStringify(data),
          ttl,
        ]
      );

      await client.query('COMMIT');
      console.log(`[CardCacheClient] CACHE SET for ${cacheKey} (TTL: ${ttl}s, timePeriod: ${timePeriod ?? 0} days)`);
      return true;
    } catch (error: any) {
      // FIX #6: Rollback transaction on error
      await client.query('ROLLBACK').catch(() => {});
      // Graceful degradation: Log warning but don't break the app
      if (error.code === '42P01') { // 42P01 = undefined table
        console.warn(`[CardCacheClient] Cache table doesn't exist - skipping cache storage`);
      } else if (error.code === '42501') { // 42501 = insufficient privilege
        console.warn(`[CardCacheClient] No INSERT permission on cache table - skipping cache storage`);
      } else {
        console.warn(`[CardCacheClient] Error setting cache (app continues without caching): ${error.message}`);
      }
      return false;
    } finally {
      client.release();
    }
  }

  /**
   * Increment hit count for cache entry
   */
  private async incrementHitCount(id: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query(
        `UPDATE annotetreporting.card_cache SET hit_count = hit_count + 1 WHERE id = $1`,
        [id]
      );
    } finally {
      client.release();
    }
  }

  /**
   * Invalidate cache for a specific card/project
   * If timePeriod is provided, only invalidate that specific time period
   * If timePeriod is not provided, invalidate all time periods for that card/project
   */
  async invalidate(cardType: string, projectName: string, platform?: string, timePeriod?: number): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      let result;
      if (timePeriod !== undefined) {
        result = await client.query(
          `DELETE FROM annotetreporting.card_cache
           WHERE card_type = $1
             AND project_name = $2
             AND COALESCE(platform, 'all') = $3
             AND COALESCE(time_period, 0) = $4`,
          [cardType.toLowerCase(), projectName.toLowerCase(), platform?.toLowerCase() || "all", timePeriod]
        );
      } else {
        result = await client.query(
          `DELETE FROM annotetreporting.card_cache
           WHERE card_type = $1
             AND project_name = $2
             AND COALESCE(platform, 'all') = $3`,
          [cardType.toLowerCase(), projectName.toLowerCase(), platform?.toLowerCase() || "all"]
        );
      }
      console.log(`[CardCacheClient] CACHE INVALIDATED ${result.rowCount} entries for ${cardType}:${projectName}:${platform || "all"}`);
      return true;
    } catch (error: any) {
      console.error(`[CardCacheClient] Cache invalidation FAILED for ${cardType}:${projectName}: ${error.message}`);
      return false;
    } finally {
      client.release();
    }
  }

  /**
   * Invalidate all cache for a project (all card types)
   */
  async invalidateProject(projectName: string): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      const result = await client.query(
        `DELETE FROM annotetreporting.card_cache WHERE project_name = $1`,
        [projectName.toLowerCase()]
      );
      console.log(`[CardCacheClient] INVALIDATED ${result.rowCount} cache entries for project ${projectName}`);
      return true;
    } catch (error: any) {
      console.error(`[CardCacheClient] Error invalidating project cache: ${error.message}`);
      return false;
    } finally {
      client.release();
    }
  }

  /**
   * Clean up expired cache entries
   */
  async cleanupExpired(): Promise<number> {
    const client = await this.pool.connect();
    try {
      const result = await client.query(
        `DELETE FROM annotetreporting.card_cache WHERE expires_at < NOW()`
      );
      const count = result.rowCount || 0;
      if (count > 0) {
        console.log(`[CardCacheClient] Cleaned up ${count} expired cache entries`);
      }
      return count;
    } catch (error: any) {
      console.error(`[CardCacheClient] Error cleaning up expired cache: ${error.message}`);
      return 0;
    } finally {
      client.release();
    }
  }

  /**
   * Get cache statistics
   */
  async getStats(): Promise<{
    totalEntries: number;
    entriesByCardType: Record<string, number>;
    totalHits: number;
    oldestEntry: Date | null;
  }> {
    const client = await this.pool.connect();
    try {
      const [totalResult, byTypeResult, hitsResult, oldestResult] = await Promise.all([
        client.query(`SELECT COUNT(*) as count FROM annotetreporting.card_cache WHERE expires_at > NOW()`),
        client.query(`SELECT card_type, COUNT(*) as count FROM annotetreporting.card_cache WHERE expires_at > NOW() GROUP BY card_type`),
        client.query(`SELECT SUM(hit_count) as total FROM annotetreporting.card_cache`),
        client.query(`SELECT MIN(created_at) as oldest FROM annotetreporting.card_cache WHERE expires_at > NOW()`),
      ]);

      const entriesByCardType: Record<string, number> = {};
      for (const row of byTypeResult.rows) {
        entriesByCardType[row.card_type] = parseInt(row.count);
      }

      return {
        totalEntries: parseInt(totalResult.rows[0]?.count || "0"),
        entriesByCardType,
        totalHits: parseInt(hitsResult.rows[0]?.total || "0"),
        oldestEntry: oldestResult.rows[0]?.oldest || null,
      };
    } finally {
      client.release();
    }
  }

  /**
   * Initialize the cache table if it doesn't exist
   * DESIGN: Graceful degradation - if initialization fails (permissions, etc.),
   * the app continues working without cache (slower but functional)
   */
  async initializeTable(): Promise<boolean> {
    let client;
    try {
      client = await this.pool.connect();

      // Try to create table (may fail if already exists or no permissions)
      try {
        await client.query(`
          CREATE TABLE IF NOT EXISTS annotetreporting.card_cache (
            id TEXT PRIMARY KEY,
            card_type TEXT NOT NULL,
            project_name TEXT NOT NULL,
            platform TEXT DEFAULT 'all',
            time_period INTEGER DEFAULT 0,
            cache_data JSONB NOT NULL,
            created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
            expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
            hit_count INTEGER DEFAULT 0
          )
        `);
      } catch (createError: any) {
        // Table might already exist - that's OK
        if (createError.code !== '42P07') { // 42P07 = table already exists
          console.warn(`[CardCacheClient] Could not create table (may already exist): ${createError.message}`);
        }
      }

      // DISABLED: ALTER TABLE and CREATE INDEX operations
      // Table structure is already created by DBA with proper schema
      // These operations are commented out to avoid permission errors

      // Try to add time_period column if missing (may fail if no ALTER permissions)
      // try {
      //   await client.query(`
      //     ALTER TABLE annotetreporting.card_cache
      //     ADD COLUMN IF NOT EXISTS time_period INTEGER DEFAULT 0
      //   `);
      // } catch (alterError: any) {
      //   // Column might already exist or no permissions - that's OK
      //   if (alterError.code === '42501') { // 42501 = insufficient privilege
      //     console.warn(`[CardCacheClient] No ALTER TABLE permission - column may already exist`);
      //   } else if (alterError.code !== '42701') { // 42701 = column already exists
      //     console.warn(`[CardCacheClient] Could not add time_period column: ${alterError.message}`);
      //   }
      // }

      // Try to create indexes (may fail if no permissions)
      // try {
      //   await client.query(`
      //     CREATE INDEX IF NOT EXISTS idx_card_cache_lookup
      //     ON annotetreporting.card_cache (card_type, project_name, platform, time_period)
      //   `);

      //   await client.query(`
      //     CREATE INDEX IF NOT EXISTS idx_card_cache_expires
      //     ON annotetreporting.card_cache (expires_at)
      //   `);
      // } catch (indexError: any) {
      //   // Indexes might already exist or no permissions - that's OK
      //   console.warn(`[CardCacheClient] Could not create indexes (may already exist): ${indexError.message}`);
      // }

      console.log("[CardCacheClient] Cache table validated (or gracefully skipped initialization)");
      return true;
    } catch (error: any) {
      console.warn(`[CardCacheClient] Cache initialization failed - caching will be disabled: ${error.message}`);
      console.warn(`[CardCacheClient] App will continue working without cache (slower but functional)`);
      return false;
    } finally {
      if (client) client.release();
    }
  }

  /**
   * Close the connection pool
   */
  async close(): Promise<void> {
    await this.pool.end();
    CardCacheClient.instance = null;
    console.log("[CardCacheClient] Connection pool closed");
  }
}

// =============================================================================
// HELPER: Get or fetch with cache
// =============================================================================

/**
 * Generic helper to get data from cache or fetch fresh
 * @param cardType - The card type (functional, operational, etc.)
 * @param projectName - The project/application name
 * @param fetchFn - Async function to fetch fresh data if cache miss
 * @param platform - Optional platform filter (for vulnerability)
 * @param timePeriod - Optional time period in days (e.g., 7, 30, 90)
 * @returns Object with data and cached flag
 */
export async function getOrFetchWithCache<T>(
  cardType: string,
  projectName: string,
  fetchFn: () => Promise<T>,
  platform?: string,
  timePeriod?: number
): Promise<{ data: T; cached: boolean; cacheAge?: number }> {
  const cacheClient = CardCacheClient.getInstance();

  // Try to get from cache first
  const cacheResult = await cacheClient.get(cardType, projectName, platform, timePeriod);

  if (cacheResult.hit && cacheResult.data) {
    return {
      data: cacheResult.data as T,
      cached: true,
      cacheAge: cacheResult.age,
    };
  }

  // Cache miss - fetch fresh data
  const freshData = await fetchFn();

  // Store in cache (don't await - fire and forget)
  cacheClient.set(cardType, projectName, freshData, platform, timePeriod).catch((err) => {
    console.error(`[CardCache] Failed to cache ${cardType}:${projectName}: ${err.message}`);
  });

  return {
    data: freshData,
    cached: false,
  };
}
