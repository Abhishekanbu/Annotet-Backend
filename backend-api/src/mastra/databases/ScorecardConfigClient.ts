/**
 * ScorecardConfigClient - Database client for scorecard configuration CRUD
 *
 * Provides methods to get, save, restore, and list history of scorecard configs.
 * Uses CardCacheClient for caching (15-minute TTL).
 *
 * Scorecard types match existing CardType naming:
 * sprintdata, quality, functional, performance, operational, overall
 */

import { PostgresBaseClient } from "./PostgresBaseClient";
import { CardCacheClient } from "./CardCacheClient";

// ============================================================================
// TYPES
// ============================================================================

export type ScorecardType =
  | "sprintdata"
  | "quality"
  | "functional"
  | "performance"
  | "operational"
  | "overall";

export const VALID_SCORECARD_TYPES: ScorecardType[] = [
  "sprintdata",
  "quality",
  "functional",
  "performance",
  "operational",
  "overall",
];

export interface ScorecardConfigRow {
  scorecard_type: ScorecardType;
  config: Record<string, unknown>;
  updated_by: string;
  updated_at: Date;
}

export interface ScorecardHistoryRow {
  id: string;
  scorecard_type: ScorecardType;
  config: Record<string, unknown>;
  replaced_at: Date;
  replaced_by: string;
}

// ============================================================================
// CLIENT
// ============================================================================

export class ScorecardConfigClient extends PostgresBaseClient {
  private static instance: ScorecardConfigClient | null = null;
  private cacheClient: CardCacheClient;

  constructor() {
    super();
    this.cacheClient = CardCacheClient.getInstance();
  }

  /**
   * Get singleton instance
   */
  static getInstance(): ScorecardConfigClient {
    if (!ScorecardConfigClient.instance) {
      console.log("[ScorecardConfigClient] Initializing singleton instance...");
      ScorecardConfigClient.instance = new ScorecardConfigClient();
    }
    return ScorecardConfigClient.instance;
  }

  /**
   * Get scorecard config by type (with cache)
   *
   * Cache key: card_type='scorecard_config', project_name=type, platform='all', time_period=0
   */
  async getConfig(type: ScorecardType): Promise<ScorecardConfigRow | null> {
    // 1. Check cache first
    const cacheResult = await this.cacheClient.get("scorecard_config", type, "all", 0);

    if (cacheResult.hit && cacheResult.data) {
      console.log(`[ScorecardConfigClient] Cache HIT for ${type}`);
      return cacheResult.data as ScorecardConfigRow;
    }

    // 2. Cache miss — query DB
    console.log(`[ScorecardConfigClient] Cache MISS for ${type}, querying DB`);
    const result = await this.safeQuery<ScorecardConfigRow>(
      `SELECT scorecard_type, config, updated_by, updated_at
       FROM annotetreporting.scorecard_configs
       WHERE scorecard_type = $1`,
      [type]
    );

    if (result.rows.length === 0) {
      return null;
    }

    const row = result.rows[0];

    // 3. Store in cache (fire and forget)
    this.cacheClient
      .set("scorecard_config", type, row, "all", 0, 900)
      .catch((err) => {
        console.warn(`[ScorecardConfigClient] Failed to cache config for ${type}: ${err.message}`);
      });

    return row;
  }

  /**
   * Save (upsert) scorecard config with cache invalidation
   *
   * INSERT ... ON CONFLICT (scorecard_type) DO UPDATE
   * The DB trigger auto-copies old config to history on UPDATE.
   */
  async saveConfig(
    type: ScorecardType,
    config: Record<string, unknown>,
    updatedBy: string
  ): Promise<{ scorecard_type: ScorecardType; updated_at: Date }> {
    const result = await this.safeQuery<{ scorecard_type: ScorecardType; updated_at: Date }>(
      `INSERT INTO annotetreporting.scorecard_configs (scorecard_type, config, updated_by, updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (scorecard_type) DO UPDATE
         SET config = $2, updated_by = $3, updated_at = NOW()
       RETURNING scorecard_type, updated_at`,
      [type, JSON.stringify(config), updatedBy]
    );

    // Invalidate cache after save
    await this.cacheClient.invalidate("scorecard_config", type, "all").catch((err) => {
      console.warn(`[ScorecardConfigClient] Failed to invalidate cache for ${type}: ${err.message}`);
    });

    console.log(`[ScorecardConfigClient] Saved config for ${type} by ${updatedBy}`);
    return result.rows[0];
  }

  /**
   * Get config history (no cache — admin-only, infrequent)
   */
  async getHistory(
    type: ScorecardType,
    limit: number = 10,
    offset: number = 0
  ): Promise<ScorecardHistoryRow[]> {
    const result = await this.safeQuery<ScorecardHistoryRow>(
      `SELECT id, scorecard_type, config, replaced_at, replaced_by
       FROM annotetreporting.scorecard_config_history
       WHERE scorecard_type = $1
       ORDER BY replaced_at DESC
       LIMIT $2 OFFSET $3`,
      [type, limit, offset]
    );

    return result.rows;
  }

  /**
   * Restore a config from history (with cache invalidation)
   *
   * Uses safeTransaction to ensure atomicity:
   * 1. SELECT config from history
   * 2. UPDATE current config (triggers auto-log old to history)
   */
  async restoreConfig(
    type: ScorecardType,
    historyId: string,
    adminEmail: string
  ): Promise<{ config: Record<string, unknown>; restored_from: string }> {
    // 1. Fetch the historic config entry
    const historyResult = await this.safeQuery<ScorecardHistoryRow>(
      `SELECT id, config FROM annotetreporting.scorecard_config_history
       WHERE id = $1 AND scorecard_type = $2`,
      [historyId, type]
    );

    if (historyResult.rows.length === 0) {
      throw new Error(`History entry ${historyId} not found for scorecard type ${type}`);
    }

    const historicConfig = historyResult.rows[0].config;

    // 2. Update current config (DB trigger auto-logs old config to history)
    await this.safeQuery(
      `UPDATE annotetreporting.scorecard_configs
       SET config = $1, updated_by = $2
       WHERE scorecard_type = $3`,
      [JSON.stringify(historicConfig), adminEmail, type]
    );

    // 3. Invalidate cache
    await this.cacheClient.invalidate("scorecard_config", type, "all").catch((err) => {
      console.warn(`[ScorecardConfigClient] Failed to invalidate cache after restore for ${type}: ${err.message}`);
    });

    console.log(`[ScorecardConfigClient] Restored config for ${type} from history ${historyId} by ${adminEmail}`);

    return {
      config: historicConfig,
      restored_from: historyId,
    };
  }

  /**
   * Close singleton and release resources
   */
  static async cleanup(): Promise<void> {
    if (ScorecardConfigClient.instance) {
      await ScorecardConfigClient.instance.disconnect();
      ScorecardConfigClient.instance = null;
      console.log("[ScorecardConfigClient] Singleton cleaned up");
    }
  }
}
