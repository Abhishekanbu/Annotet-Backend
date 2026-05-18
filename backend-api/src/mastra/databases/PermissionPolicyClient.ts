import { PostgresBaseClient } from "./PostgresBaseClient";

/**
 * Permission Policy DB Client
 * ============================
 * Stores and retrieves the full OPA permission policy from PostgreSQL.
 * Table: annotetreporting.permission_policy (auto-created on first use)
 *
 * The policy is stored as a single JSONB row (id=1) for simplicity.
 * On save, also pushes updated data to OPA via its REST API.
 */

export interface PermissionPolicyRow {
  id: number;
  policy_data: Record<string, unknown>;
  updated_by: string | null;
  updated_at: Date;
  created_at: Date;
}

export class PermissionPolicyClient extends PostgresBaseClient {
  private static instance: PermissionPolicyClient | null = null;
  private tableReady = false;

  private constructor() {
    super();
    console.log("PermissionPolicyClient initialized");
  }

  static getInstance(): PermissionPolicyClient {
    if (!PermissionPolicyClient.instance) {
      PermissionPolicyClient.instance = new PermissionPolicyClient();
    }
    return PermissionPolicyClient.instance;
  }

  /**
   * Verify the permission_policy table exists (read-only check).
   * Does NOT attempt CREATE TABLE — the table is created by DBA/migration.
   * Safe to call multiple times (idempotent, skips after first success).
   */
  async initializeTable(): Promise<boolean> {
    if (this.tableReady) return true;
    try {
      const pool = await this.getPGPool();
      // Read-only check — no CREATE TABLE (app user may lack CREATE privileges)
      const result = await pool.query(`
        SELECT 1 FROM information_schema.tables
        WHERE table_schema = 'annotetreporting' AND table_name = 'permission_policy'
      `);
      if (result.rows.length > 0) {
        this.tableReady = true;
        console.log("[PermissionPolicy] Table verified");
        return true;
      }
      console.warn("[PermissionPolicy] Table does not exist — needs DBA migration");
      return false;
    } catch (error: any) {
      console.warn(`[PermissionPolicy] Table check failed: ${error.message}`);
      return false;
    }
  }

  /** Ensure table exists before any query (cached after first success) */
  private async ensureTable(): Promise<void> {
    if (!this.tableReady) {
      await this.initializeTable();
    }
  }

  /**
   * Get the current permission policy from the database.
   * Returns null if no policy has been saved yet.
   */
  async getPolicy(): Promise<Record<string, unknown> | null> {
    try {
      await this.ensureTable();
      const pool = await this.getPGPool();
      const result = await pool.query(
        `SELECT policy_data, updated_by, updated_at FROM annotetreporting.permission_policy WHERE id = 1`
      );
      if (result.rows.length === 0) return null;
      return result.rows[0].policy_data;
    } catch (error: any) {
      console.error(`[PermissionPolicy] getPolicy error: ${error.message}`);
      throw error;
    }
  }

  /**
   * Save the full permission policy to the database.
   * Uses UPSERT so first save creates, subsequent saves update.
   * Also pushes updated group_permissions to OPA if OPA is enabled.
   */
  async savePolicy(
    policyData: Record<string, unknown>,
    updatedBy?: string
  ): Promise<{ success: boolean; opaSynced: boolean }> {
    try {
      await this.ensureTable();
      const pool = await this.getPGPool();
      await pool.query(
        `INSERT INTO annotetreporting.permission_policy (id, policy_data, updated_by, updated_at)
         VALUES (1, $1, $2, NOW())
         ON CONFLICT (id) DO UPDATE SET
           policy_data = EXCLUDED.policy_data,
           updated_by = EXCLUDED.updated_by,
           updated_at = NOW()`,
        [JSON.stringify(policyData), updatedBy || null]
      );

      // Sync to OPA if enabled
      const opaSynced = await this.syncToOPA(policyData);

      console.log(
        `[PermissionPolicy] Policy saved by ${updatedBy || "unknown"}, OPA synced: ${opaSynced}`
      );
      return { success: true, opaSynced };
    } catch (error: any) {
      console.error(`[PermissionPolicy] savePolicy error: ${error.message}`);
      throw error;
    }
  }

  /**
   * Save a single role's permissions. Merges into existing policy.
   */
  async saveRole(
    roleKey: string,
    roleData: Record<string, unknown>,
    updatedBy?: string
  ): Promise<{ success: boolean; opaSynced: boolean }> {
    try {
      await this.ensureTable();

      // Get existing policy or start fresh
      const existing = await this.getPolicy();
      const policy = existing || { group_permissions: {}, mcp_servers: {}, features: {}, domains: {} };
      const groupPerms = (policy.group_permissions as Record<string, unknown>) || {};
      groupPerms[roleKey] = roleData;
      policy.group_permissions = groupPerms;

      return await this.savePolicy(policy, updatedBy);
    } catch (error: any) {
      console.error(`[PermissionPolicy] saveRole error: ${error.message}`);
      throw error;
    }
  }

  /**
   * Delete a role from the policy.
   */
  async deleteRole(
    roleKey: string,
    updatedBy?: string
  ): Promise<{ success: boolean; opaSynced: boolean }> {
    try {
      await this.ensureTable();
      const existing = await this.getPolicy();
      if (!existing) {
        return { success: false, opaSynced: false };
      }
      const groupPerms = (existing.group_permissions as Record<string, unknown>) || {};
      delete groupPerms[roleKey];
      existing.group_permissions = groupPerms;

      return await this.savePolicy(existing, updatedBy);
    } catch (error: any) {
      console.error(`[PermissionPolicy] deleteRole error: ${error.message}`);
      throw error;
    }
  }

  /**
   * Push updated policy data to OPA via its Data API.
   * OPA's PUT /v1/data replaces the data document, so OPA immediately
   * uses the new permissions for subsequent authorization checks.
   */
  private async syncToOPA(policyData: Record<string, unknown>): Promise<boolean> {
    const opaEnabled =
      process.env.OPA_ENABLED?.toLowerCase().trim() === "true" ||
      process.env.OPA_ENABLED?.trim() === "1";

    if (!opaEnabled) return false;

    const opaUrl = process.env.OPA_URL || "http://opa:8181";

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);

      // Push the entire policy data to OPA
      // OPA expects data at /v1/data — this replaces the root data document
      const response = await fetch(`${opaUrl}/v1/data`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(policyData),
        signal: controller.signal,
      });

      clearTimeout(timeout);

      if (response.ok) {
        console.log("[PermissionPolicy] OPA data synced successfully");
        return true;
      } else {
        console.error(
          `[PermissionPolicy] OPA sync failed: ${response.status} ${response.statusText}`
        );
        return false;
      }
    } catch (error: any) {
      console.error(`[PermissionPolicy] OPA sync error: ${error.message}`);
      return false;
    }
  }
}
