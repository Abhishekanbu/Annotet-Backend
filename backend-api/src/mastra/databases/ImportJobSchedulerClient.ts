/**
 * ImportJobSchedulerClient - Database client for the Data Import Job Scheduler
 *
 * Provides methods for managing import tool configurations, run history,
 * config snapshots, and audit logging. Powers the Data Import Configuration UI.
 *
 * Tables: import_tools, import_job_configs, import_job_runs,
 *         import_config_snapshots, import_config_audit_log
 * Views:  v_import_dashboard_stats, v_import_run_history, v_import_config_export
 */

import { PostgresBaseClient } from "./PostgresBaseClient";
import { readFileSync } from "fs";
import { join } from "path";

// ============================================================================
// TYPES
// ============================================================================

export interface DashboardStats {
  total_tools: number;
  custom_tools: number;
  active_jobs: number;
  successful_runs: number;
  failed_runs: number;
  total_records_imported: number;
}

export interface ImportTool {
  tool_key: string;
  label: string;
  category: string;
  description: string;
  default_endpoint: string;
  color_hex: string;
  is_custom: boolean;
  is_active: boolean;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface ImportJobConfig {
  id: number;
  tool_key: string;
  enabled: boolean;
  endpoint: string;
  auth_header_vault: string | null;
  auth_token_vault: string | null;
  frequency: string;
  interval_days: number;
  historical: boolean;
  date_start: string | null;
  date_end: string | null;
  projects: string[];
  version: number;
  updated_by: string;
  created_at: Date;
  updated_at: Date;
}

export interface JobConfigWithTool extends ImportJobConfig {
  label: string;
  category: string;
  color_hex: string;
  is_custom: boolean;
  default_endpoint: string;
  description: string;
}

export interface RunHistoryRow {
  id: number;
  tool_key: string;
  tool_label: string;
  tool_category: string;
  tool_color: string;
  tool_is_custom: boolean;
  status: string;
  trigger_type: string;
  started_at: Date;
  completed_at: Date | null;
  duration_ms: number | null;
  duration_sec: number | null;
  records_imported: number;
  records_updated: number;
  records_skipped: number;
  records_errored: number;
  date_window_start: string | null;
  date_window_end: string | null;
  error_message: string | null;
  error_details: Record<string, unknown> | null;
  config_version: number;
  triggered_by: string | null;
}

export interface ConfigSnapshot {
  id: number;
  version: number;
  config_json: Record<string, unknown>;
  description: string;
  created_by: string;
  created_at: Date;
  is_active: boolean;
}

export interface UpdateConfigInput {
  enabled?: boolean;
  endpoint?: string;
  auth_header_vault?: string | null;
  auth_token_vault?: string | null;
  frequency?: string;
  interval_days?: number;
  historical?: boolean;
  date_start?: string | null;
  date_end?: string | null;
  projects?: string[];
}

// ============================================================================
// CLIENT
// ============================================================================

export class ImportJobSchedulerClient extends PostgresBaseClient {
  private static instance: ImportJobSchedulerClient | null = null;
  private static tablesReady = false;
  private static migrationInProgress = false;

  constructor() {
    super({
      user: process.env.DATA_DB_USER,
      password: process.env.DATA_DB_PASSWORD,
    });
  }

  static getInstance(): ImportJobSchedulerClient {
    if (!ImportJobSchedulerClient.instance) {
      console.log("[ImportJobSchedulerClient] Initializing singleton instance...");
      ImportJobSchedulerClient.instance = new ImportJobSchedulerClient();
    }
    return ImportJobSchedulerClient.instance;
  }

  /**
   * Ensures scheduler tables exist in the database.
   * Runs the idempotent migration SQL on first use.
   * Safe to call multiple times — skips after first successful check.
   */
  private async ensureTables(): Promise<void> {
    if (ImportJobSchedulerClient.tablesReady) return;
    if (ImportJobSchedulerClient.migrationInProgress) return;

    ImportJobSchedulerClient.migrationInProgress = true;
    try {
      // Quick check: does the main table exist?
      await this.safeQuery(`SELECT 1 FROM import_tools LIMIT 1`);
      ImportJobSchedulerClient.tablesReady = true;
      console.log("[ImportJobSchedulerClient] Tables verified — ready");
    } catch (err: any) {
      if (err.message?.includes("does not exist") || err.code === "42P01") {
        console.log("[ImportJobSchedulerClient] Tables not found — running auto-migration...");
        try {
          const sqlPath = join(__dirname, "migrations", "scheduler_tables.sql");
          const sql = readFileSync(sqlPath, "utf-8");
          await this.safeQuery(sql);

          const snykSqlPath = join(__dirname, "migrations", "snyk_vulnerabilities_table.sql");
          const snykSql = readFileSync(snykSqlPath, "utf-8");
          await this.safeQuery(snykSql);

          ImportJobSchedulerClient.tablesReady = true;
          console.log("[ImportJobSchedulerClient] Auto-migration completed successfully");
        } catch (migErr: any) {
          console.error(`[ImportJobSchedulerClient] Auto-migration failed: ${migErr.message?.substring(0, 200)}`);
          throw new Error("Scheduler tables not available. Run the migration SQL manually: src/mastra/databases/migrations/scheduler_tables.sql");
        }
      } else {
        throw err;
      }
    } finally {
      ImportJobSchedulerClient.migrationInProgress = false;
    }
  }

  // ──────────────────────────────────────────────────────────
  // Dashboard Stats
  // ──────────────────────────────────────────────────────────

  async getStats(): Promise<DashboardStats> {
    await this.ensureTables();
    const result = await this.safeQuery<DashboardStats>(
      `SELECT * FROM v_import_dashboard_stats`
    );
    return result.rows[0] || {
      total_tools: 0,
      custom_tools: 0,
      active_jobs: 0,
      successful_runs: 0,
      failed_runs: 0,
      total_records_imported: 0,
    };
  }

  // ──────────────────────────────────────────────────────────
  // Tools
  // ──────────────────────────────────────────────────────────

  async getTools(): Promise<ImportTool[]> {
    await this.ensureTables();
    const result = await this.safeQuery<ImportTool>(
      `SELECT * FROM import_tools WHERE is_active = true ORDER BY category, label`
    );
    return result.rows;
  }

  // ──────────────────────────────────────────────────────────
  // Job Configs
  // ──────────────────────────────────────────────────────────

  async getConfigs(): Promise<JobConfigWithTool[]> {
    await this.ensureTables();
    const result = await this.safeQuery<JobConfigWithTool>(
      `SELECT jc.*, t.label, t.category, t.color_hex, t.is_custom, t.default_endpoint, t.description
       FROM import_job_configs jc
       JOIN import_tools t ON t.tool_key = jc.tool_key
       WHERE t.is_active = true
       ORDER BY t.category, t.label`
    );
    return result.rows;
  }

  async getConfig(toolKey: string): Promise<JobConfigWithTool | null> {
    await this.ensureTables();
    const result = await this.safeQuery<JobConfigWithTool>(
      `SELECT jc.*, t.label, t.category, t.color_hex, t.is_custom, t.default_endpoint, t.description
       FROM import_job_configs jc
       JOIN import_tools t ON t.tool_key = jc.tool_key
       WHERE jc.tool_key = $1 AND t.is_active = true`,
      [toolKey]
    );
    return result.rows[0] || null;
  }

  async updateConfig(
    toolKey: string,
    input: UpdateConfigInput,
    userId: string
  ): Promise<ImportJobConfig> {
    await this.ensureTables();
    // Build SET clause dynamically from provided fields
    const setClauses: string[] = [];
    const params: unknown[] = [];
    let paramIdx = 1;

    if (input.enabled !== undefined) {
      setClauses.push(`enabled = $${paramIdx++}`);
      params.push(input.enabled);
    }
    if (input.endpoint !== undefined) {
      setClauses.push(`endpoint = $${paramIdx++}`);
      params.push(input.endpoint);
    }
    if (input.auth_header_vault !== undefined) {
      setClauses.push(`auth_header_vault = $${paramIdx++}`);
      params.push(input.auth_header_vault);
    }
    if (input.auth_token_vault !== undefined) {
      setClauses.push(`auth_token_vault = $${paramIdx++}`);
      params.push(input.auth_token_vault);
    }
    if (input.frequency !== undefined) {
      setClauses.push(`frequency = $${paramIdx++}::job_frequency`);
      params.push(input.frequency);
    }
    if (input.interval_days !== undefined) {
      setClauses.push(`interval_days = $${paramIdx++}`);
      params.push(input.interval_days);
    }
    if (input.historical !== undefined) {
      setClauses.push(`historical = $${paramIdx++}`);
      params.push(input.historical);
    }
    if (input.date_start !== undefined) {
      setClauses.push(`date_start = $${paramIdx++}`);
      params.push(input.date_start);
    }
    if (input.date_end !== undefined) {
      setClauses.push(`date_end = $${paramIdx++}`);
      params.push(input.date_end);
    }
    if (input.projects !== undefined) {
      setClauses.push(`projects = $${paramIdx++}`);
      params.push(input.projects);
    }

    // Always update updated_by
    setClauses.push(`updated_by = $${paramIdx++}`);
    params.push(userId);

    // Add tool_key as last param for WHERE
    params.push(toolKey);

    if (setClauses.length === 1) {
      // Only updated_by — nothing to change
      throw new Error("No fields provided to update");
    }

    const result = await this.safeQuery<ImportJobConfig>(
      `UPDATE import_job_configs
       SET ${setClauses.join(", ")}
       WHERE tool_key = $${paramIdx}
       RETURNING *`,
      params
    );

    if (result.rows.length === 0) {
      throw new Error(`Config not found for tool: ${toolKey}`);
    }

    // Log audit
    await this.logAudit("job_updated", toolKey, null, input, userId);

    console.log(`[ImportJobSchedulerClient] Config updated for ${toolKey} by ${userId}`);
    return result.rows[0];
  }

  async toggleConfig(toolKey: string, userId: string): Promise<ImportJobConfig> {
    await this.ensureTables();
    const result = await this.safeQuery<ImportJobConfig>(
      `UPDATE import_job_configs
       SET enabled = NOT enabled, updated_by = $1
       WHERE tool_key = $2
       RETURNING *`,
      [userId, toolKey]
    );

    if (result.rows.length === 0) {
      throw new Error(`Config not found for tool: ${toolKey}`);
    }

    const action = result.rows[0].enabled ? "job_enabled" : "job_disabled";
    await this.logAudit(action, toolKey, null, { enabled: result.rows[0].enabled }, userId);

    console.log(`[ImportJobSchedulerClient] ${toolKey} ${action} by ${userId}`);
    return result.rows[0];
  }

  async resetConfig(toolKey: string, userId: string): Promise<ImportJobConfig> {
    await this.ensureTables();
    const result = await this.safeQuery<ImportJobConfig>(
      `UPDATE import_job_configs jc
       SET enabled = false,
           endpoint = t.default_endpoint,
           auth_header_vault = NULL,
           auth_token_vault = NULL,
           frequency = 'daily',
           interval_days = 1,
           historical = false,
           date_start = NULL,
           date_end = NULL,
           projects = '{}',
           updated_by = $1
       FROM import_tools t
       WHERE jc.tool_key = $2 AND t.tool_key = jc.tool_key
       RETURNING jc.*`,
      [userId, toolKey]
    );

    if (result.rows.length === 0) {
      throw new Error(`Config not found for tool: ${toolKey}`);
    }

    await this.logAudit("job_reset", toolKey, null, null, userId);

    console.log(`[ImportJobSchedulerClient] ${toolKey} reset to defaults by ${userId}`);
    return result.rows[0];
  }

  // ──────────────────────────────────────────────────────────
  // Run Management
  // ──────────────────────────────────────────────────────────

  async insertRun(
    toolKey: string,
    triggerType: string,
    userId: string | null
  ): Promise<{ id: number }> {
    await this.ensureTables();
    // Get config version
    const configResult = await this.safeQuery<{ id: number; version: number }>(
      `SELECT id, version FROM import_job_configs WHERE tool_key = $1`,
      [toolKey]
    );

    const configId = configResult.rows[0]?.id || null;
    const configVersion = configResult.rows[0]?.version || 1;

    const result = await this.safeQuery<{ id: number }>(
      `INSERT INTO import_job_runs (tool_key, job_config_id, config_version, status, trigger_type, triggered_by)
       VALUES ($1, $2, $3, 'pending'::run_status, $4, $5)
       RETURNING id`,
      [toolKey, configId, configVersion, triggerType, userId]
    );

    // Log audit for manual triggers
    if (triggerType === "manual") {
      await this.logAudit("manual_run_triggered", toolKey, null, { run_id: result.rows[0].id }, userId || "system");
    }

    console.log(`[ImportJobSchedulerClient] Run created for ${toolKey}: id=${result.rows[0].id}, trigger=${triggerType}`);
    return result.rows[0];
  }

  async getRunHistory(
    toolKey?: string,
    status?: string,
    limit: number = 25,
    offset: number = 0
  ): Promise<{ runs: RunHistoryRow[]; total: number }> {
    await this.ensureTables();
    const conditions: string[] = [];
    const params: unknown[] = [];
    let paramIdx = 1;

    if (toolKey && toolKey !== "all") {
      conditions.push(`tool_key = $${paramIdx++}`);
      params.push(toolKey);
    }
    if (status && status !== "all") {
      conditions.push(`status = $${paramIdx++}`);
      params.push(status);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    // Get total count
    const countResult = await this.safeQuery<{ count: string }>(
      `SELECT COUNT(*) as count FROM v_import_run_history ${where}`,
      params
    );
    const total = parseInt(countResult.rows[0]?.count || "0", 10);

    // Get paginated results
    const dataParams = [...params, limit, offset];
    const result = await this.safeQuery<RunHistoryRow>(
      `SELECT * FROM v_import_run_history ${where}
       ORDER BY started_at DESC
       LIMIT $${paramIdx++} OFFSET $${paramIdx}`,
      dataParams
    );

    return { runs: result.rows, total };
  }

  // ──────────────────────────────────────────────────────────
  // Config Export & Snapshots
  // ──────────────────────────────────────────────────────────

  async getExportConfig(): Promise<Record<string, unknown>> {
    await this.ensureTables();
    const result = await this.safeQuery<{ config_document: Record<string, unknown> }>(
      `SELECT * FROM v_import_config_export`
    );
    return result.rows[0]?.config_document || { import_jobs: {}, metadata: {} };
  }

  async getActiveSnapshot(): Promise<ConfigSnapshot | null> {
    await this.ensureTables();
    const result = await this.safeQuery<ConfigSnapshot>(
      `SELECT * FROM import_config_snapshots WHERE is_active = true`
    );
    return result.rows[0] || null;
  }

  async getSnapshots(limit: number = 10): Promise<ConfigSnapshot[]> {
    await this.ensureTables();
    const result = await this.safeQuery<ConfigSnapshot>(
      `SELECT * FROM import_config_snapshots ORDER BY version DESC LIMIT $1`,
      [limit]
    );
    return result.rows;
  }

  async publishSnapshot(description: string, userId: string): Promise<number> {
    await this.ensureTables();
    const result = await this.safeQuery<{ publish_import_config_snapshot: number }>(
      `SELECT publish_import_config_snapshot($1, $2)`,
      [description, userId]
    );
    const version = result.rows[0]?.publish_import_config_snapshot;
    console.log(`[ImportJobSchedulerClient] Snapshot published: version=${version} by ${userId}`);
    return version;
  }

  async rollbackSnapshot(targetVersion: number, userId: string): Promise<number> {
    await this.ensureTables();
    const result = await this.safeQuery<{ rollback_import_config: number }>(
      `SELECT rollback_import_config($1, $2)`,
      [targetVersion, userId]
    );
    const version = result.rows[0]?.rollback_import_config;
    console.log(`[ImportJobSchedulerClient] Config rolled back to version ${targetVersion}, new version=${version} by ${userId}`);
    return version;
  }

  // ──────────────────────────────────────────────────────────
  // Custom Tools
  // ──────────────────────────────────────────────────────────

  async createCustomTool(
    toolKey: string,
    label: string,
    category: string,
    description: string,
    defaultEndpoint: string,
    userId: string
  ): Promise<string> {
    await this.ensureTables();
    const result = await this.safeQuery<{ create_custom_import_tool: string }>(
      `SELECT create_custom_import_tool($1, $2, $3::tool_category, $4, $5, $6)`,
      [toolKey, label, category, description, defaultEndpoint, userId]
    );
    console.log(`[ImportJobSchedulerClient] Custom tool created: ${toolKey} by ${userId}`);
    return result.rows[0]?.create_custom_import_tool || toolKey;
  }

  async deleteCustomTool(toolKey: string, userId: string): Promise<boolean> {
    await this.ensureTables();
    const result = await this.safeQuery<{ delete_custom_import_tool: boolean }>(
      `SELECT delete_custom_import_tool($1, $2)`,
      [toolKey, userId]
    );
    console.log(`[ImportJobSchedulerClient] Custom tool deleted: ${toolKey} by ${userId}`);
    return result.rows[0]?.delete_custom_import_tool || false;
  }

  // ──────────────────────────────────────────────────────────
  // Audit Log (internal helper)
  // ──────────────────────────────────────────────────────────

  private async logAudit(
    action: string,
    toolKey: string | null,
    oldValue: unknown,
    newValue: unknown,
    performedBy: string
  ): Promise<void> {
    try {
      await this.safeQuery(
        `INSERT INTO import_config_audit_log (action, tool_key, old_value, new_value, performed_by)
         VALUES ($1::job_config_action, $2, $3::jsonb, $4::jsonb, $5)`,
        [
          action,
          toolKey,
          oldValue ? JSON.stringify(oldValue) : null,
          newValue ? JSON.stringify(newValue) : null,
          performedBy,
        ]
      );
    } catch (err: any) {
      // Audit logging should never break main operations
      console.warn(`[ImportJobSchedulerClient] Audit log failed (non-critical): ${err.message?.substring(0, 100)}`);
    }
  }

  // ──────────────────────────────────────────────────────────
  // Cleanup
  // ──────────────────────────────────────────────────────────

  static async cleanup(): Promise<void> {
    if (ImportJobSchedulerClient.instance) {
      await ImportJobSchedulerClient.instance.disconnect();
      ImportJobSchedulerClient.instance = null;
      console.log("[ImportJobSchedulerClient] Singleton cleaned up");
    }
  }
}
