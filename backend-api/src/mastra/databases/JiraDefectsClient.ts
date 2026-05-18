/**
 * JiraDefectsClient - Direct DB queries for Sprint Defect metrics
 *
 * Fetches defect data by sprint from the sprint_jira_defects table.
 * Used for dynamic functional defects trend graph.
 *
 * Table structure:
 * - sprint_jira_defects: stores defects per severity per sprint (one row per severity)
 * - actual_applications: maps application_name to jira_team_name and application_id
 */

import { PostgresBaseClient } from "./PostgresBaseClient";
import { getSharedPoolManager } from "./SharedPoolManager";

// Interface for sprint defect data row (aggregated per sprint)
export interface SprintDefectRow {
  sprint_name: string;
  blocker_count: number;
  critical_count: number;
  high_count: number;
  medium_count: number;
  low_count: number;
  total_open_defects: number;
}

// Interface for QA vs Prod breakdown per sprint
export interface SprintDefectQAProdRow {
  sprint_name: string;
  qa_total: number;
  prod_total: number;
  qa_blocker: number;
  prod_blocker: number;
  qa_critical: number;
  prod_critical: number;
  qa_high: number;
  prod_high: number;
}

// Interface for stacked bar graph data (3 categories per environment)
export interface SprintDefectStackedRow {
  sprint_name: string;
  prod_blocker_critical: number;  // Combined blocker + critical for Prod
  prod_high: number;               // High severity for Prod
  prod_others: number;             // Medium + Low + Minor for Prod
  qa_blocker_critical: number;    // Combined blocker + critical for QA
  qa_high: number;                 // High severity for QA
  qa_others: number;               // Medium + Low + Minor for QA
}

// Interface for defect trend result
export interface DefectTrendResult {
  sprints: SprintDefectRow[];
  currentDefects: {
    total_open_defects: number;
    critical_severity: number;
    high_severity: number;
    medium_severity: number;
    low_severity: number;
  } | null;
  error?: string;
}

// Interface for production defects result (from functional_quality_metrics table)
export interface ProductionDefectsResult {
  total_open_defects: number;
  blocker_critical_severity: number;
  critical_severity: number;     // alias for backward compatibility
  high_severity: number;
  medium_severity: number;
  low_severity: number;
  others_severity: number;
  defect_resolution_rate: string;
  combined_total: number;
  qa_total: number;
  // Non-production severity breakdown (for functional comparison)
  non_prod_total: number;
  non_prod_blocker_critical: number;
  non_prod_high: number;
}

export class JiraDefectsClient extends PostgresBaseClient {
  constructor() {
    super({
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT),
      user: process.env.DATA_DB_USER || process.env.DB_USER,
      password: process.env.DATA_DB_PASSWORD || process.env.DB_PASSWORD,
      database: process.env.DB_NAME,
    });
  }

  /**
   * Resolve application name via projectMapping.json synonyms before DB lookup.
   * E.g., "customer mdm" → "schl cmdm" (canonical name with synonyms).
   * Falls back to original name if no match found.
   */
  private async resolveNameViaMapping(applicationName: string): Promise<string> {
    try {
      const sharedManager = getSharedPoolManager();
      const resolvedName = await sharedManager.resolveProjectName(applicationName);
      if (resolvedName && resolvedName !== applicationName) {
        console.log(`[JiraDefectsClient] Resolved "${applicationName}" → "${resolvedName}" via projectMapping.json`);
      }
      return resolvedName || applicationName;
    } catch (err) {
      // Non-fatal: fall back to original name if mapping fails
      console.warn(`[JiraDefectsClient] projectMapping resolution failed, using original name: ${applicationName}`);
      return applicationName;
    }
  }

  /**
   * Resolve a projectMapping name to the actual_applications name.
   * Tries the main name first, then synonyms.
   * This is needed because projectMapping keys (e.g., "schl cmdm") may differ
   * from actual_applications names (e.g., "cmdm").
   *
   * @param candidates - Array of name candidates to try (main name + synonyms)
   * @returns The matching actual_applications name, or null if not found
   */
  async resolveApplicationName(candidates: string[]): Promise<string | null> {
    await this.ensureConnection();
    const client = await this.pool.connect();
    try {
      const lowerCandidates = candidates.map(c => c.toLowerCase().trim()).filter(c => c.length > 0);
      if (lowerCandidates.length === 0) return null;
      const result = await client.query(
        `SELECT application_name FROM actual_applications WHERE LOWER(application_name) = ANY($1) LIMIT 1`,
        [lowerCandidates]
      );
      return result.rows.length > 0 ? result.rows[0].application_name : null;
    } finally {
      client.release();
    }
  }

  /**
   * Get defect trend for a project (last N sprints)
   * Aggregates severity rows into per-sprint totals
   * @param applicationName - The application/project name
   * @param numSprints - Number of sprints to fetch (default 6)
   */
  async getDefectTrend(applicationName: string, numSprints: number = 6): Promise<SprintDefectRow[]> {
    await this.ensureConnection();
    const client = await this.pool.connect();

    try {
      // FIX: Pre-resolve via projectMapping.json synonyms before actual_applications lookup
      const resolvedName = await this.resolveNameViaMapping(applicationName);
      const normalizedName = resolvedName.toLowerCase().trim();

      // Query that:
      // 1. Joins actual_applications to get application_id from application_name
      // 2. Aggregates defects by sprint, pivoting severity into columns
      // 3. Calculates total as sum of (existing + new) for both QA and Prod
      const query = `
        WITH app_info AS (
          SELECT application_id, jira_team_name
          FROM actual_applications
          WHERE LOWER(application_name) = $1
          LIMIT 1
        ),
        sprint_data AS (
          SELECT
            sjd.sprint_name,
            sjd.severity,
            -- Active defects at sprint end = (existing + new - fixed) for both QA and Prod
            GREATEST(0,
              COALESCE(sjd.existing_qa_defects, 0) + COALESCE(sjd.new_qa_defects_found, 0) - COALESCE(sjd.qa_defects_fixed, 0) +
              COALESCE(sjd.existing_prod_defects, 0) + COALESCE(sjd.new_prod_defects, 0) - COALESCE(sjd.prod_defects_fixed, 0)
            ) as total_defects
          FROM sprint_jira_defects sjd
          INNER JOIN app_info ai ON sjd.application_id = ai.application_id
        ),
        aggregated AS (
          SELECT
            sprint_name,
            SUM(CASE WHEN LOWER(severity) = 'blocker' THEN total_defects ELSE 0 END)::int as blocker_count,
            SUM(CASE WHEN LOWER(severity) = 'critical' THEN total_defects ELSE 0 END)::int as critical_count,
            SUM(CASE WHEN LOWER(severity) = 'high' THEN total_defects ELSE 0 END)::int as high_count,
            SUM(CASE WHEN LOWER(severity) IN ('medium', 'other') THEN total_defects ELSE 0 END)::int as medium_count,
            SUM(CASE WHEN LOWER(severity) IN ('low', 'minor') THEN total_defects ELSE 0 END)::int as low_count,
            SUM(total_defects)::int as total_open_defects
          FROM sprint_data
          GROUP BY sprint_name
          ORDER BY sprint_name DESC
          LIMIT $2
        )
        SELECT * FROM aggregated ORDER BY sprint_name ASC
      `;

      const result = await client.query(query, [normalizedName, numSprints]);

      console.log(`[JiraDefectsClient] Query returned ${result.rows.length} rows for ${applicationName}`);

      return result.rows.map((row) => ({
        sprint_name: row.sprint_name,
        blocker_count: parseInt(row.blocker_count) || 0,
        critical_count: parseInt(row.critical_count) || 0,
        high_count: parseInt(row.high_count) || 0,
        medium_count: parseInt(row.medium_count) || 0,
        low_count: parseInt(row.low_count) || 0,
        total_open_defects: parseInt(row.total_open_defects) || 0,
      }));
    } finally {
      client.release();
    }
  }

  /**
   * Get current (latest sprint) defect counts for a project
   * @param applicationName - The application/project name
   */
  async getCurrentDefects(applicationName: string): Promise<DefectTrendResult["currentDefects"]> {
    await this.ensureConnection();
    const client = await this.pool.connect();

    try {
      // FIX: Pre-resolve via projectMapping.json synonyms before actual_applications lookup
      const resolvedName = await this.resolveNameViaMapping(applicationName);
      const normalizedName = resolvedName.toLowerCase().trim();

      const query = `
        WITH app_info AS (
          SELECT application_id, jira_team_name
          FROM actual_applications
          WHERE LOWER(application_name) = $1
          LIMIT 1
        ),
        latest_sprint AS (
          SELECT MAX(sprint_name) as sprint_name
          FROM sprint_jira_defects sjd
          INNER JOIN app_info ai ON sjd.application_id = ai.application_id
        ),
        sprint_data AS (
          SELECT
            sjd.severity,
            -- Active defects at sprint end = (existing + new - fixed) for both QA and Prod
            GREATEST(0,
              COALESCE(sjd.existing_qa_defects, 0) + COALESCE(sjd.new_qa_defects_found, 0) - COALESCE(sjd.qa_defects_fixed, 0) +
              COALESCE(sjd.existing_prod_defects, 0) + COALESCE(sjd.new_prod_defects, 0) - COALESCE(sjd.prod_defects_fixed, 0)
            ) as total_defects
          FROM sprint_jira_defects sjd
          INNER JOIN app_info ai ON sjd.application_id = ai.application_id
          INNER JOIN latest_sprint ls ON sjd.sprint_name = ls.sprint_name
        )
        SELECT
          SUM(CASE WHEN LOWER(severity) IN ('blocker', 'critical') THEN total_defects ELSE 0 END)::int as critical_severity,
          SUM(CASE WHEN LOWER(severity) = 'high' THEN total_defects ELSE 0 END)::int as high_severity,
          SUM(CASE WHEN LOWER(severity) IN ('medium', 'other') THEN total_defects ELSE 0 END)::int as medium_severity,
          SUM(CASE WHEN LOWER(severity) IN ('low', 'minor') THEN total_defects ELSE 0 END)::int as low_severity,
          SUM(total_defects)::int as total_open_defects
        FROM sprint_data
      `;

      const result = await client.query(query, [normalizedName]);

      if (result.rows.length === 0 || result.rows[0].total_open_defects === null) {
        return null;
      }

      const row = result.rows[0];
      return {
        total_open_defects: parseInt(row.total_open_defects) || 0,
        critical_severity: parseInt(row.critical_severity) || 0,
        high_severity: parseInt(row.high_severity) || 0,
        medium_severity: parseInt(row.medium_severity) || 0,
        low_severity: parseInt(row.low_severity) || 0,
      };
    } finally {
      client.release();
    }
  }

  /**
   * Get defect trend for a project with QA vs Prod breakdown (last N sprints)
   * @param applicationName - The application/project name
   * @param numSprints - Number of sprints to fetch (default 6)
   */
  async getDefectTrendQAProd(applicationName: string, numSprints: number = 6): Promise<SprintDefectQAProdRow[]> {
    await this.ensureConnection();
    const client = await this.pool.connect();

    try {
      // FIX: Pre-resolve via projectMapping.json synonyms before actual_applications lookup
      const resolvedName = await this.resolveNameViaMapping(applicationName);
      const normalizedName = resolvedName.toLowerCase().trim();

      const query = `
        WITH app_info AS (
          SELECT application_id, jira_team_name
          FROM actual_applications
          WHERE LOWER(application_name) = $1
          LIMIT 1
        ),
        sprint_data AS (
          SELECT
            sjd.sprint_name,
            sjd.severity,
            -- Active QA defects at sprint end = existing + new - fixed
            GREATEST(0, COALESCE(sjd.existing_qa_defects, 0) + COALESCE(sjd.new_qa_defects_found, 0) - COALESCE(sjd.qa_defects_fixed, 0)) as qa_defects,
            -- Active Prod defects at sprint end = existing + new - fixed
            GREATEST(0, COALESCE(sjd.existing_prod_defects, 0) + COALESCE(sjd.new_prod_defects, 0) - COALESCE(sjd.prod_defects_fixed, 0)) as prod_defects
          FROM sprint_jira_defects sjd
          INNER JOIN app_info ai ON sjd.application_id = ai.application_id
        ),
        aggregated AS (
          SELECT
            sprint_name,
            SUM(qa_defects)::int as qa_total,
            SUM(prod_defects)::int as prod_total,
            SUM(CASE WHEN LOWER(severity) = 'blocker' THEN qa_defects ELSE 0 END)::int as qa_blocker,
            SUM(CASE WHEN LOWER(severity) = 'blocker' THEN prod_defects ELSE 0 END)::int as prod_blocker,
            SUM(CASE WHEN LOWER(severity) = 'critical' THEN qa_defects ELSE 0 END)::int as qa_critical,
            SUM(CASE WHEN LOWER(severity) = 'critical' THEN prod_defects ELSE 0 END)::int as prod_critical,
            SUM(CASE WHEN LOWER(severity) = 'high' THEN qa_defects ELSE 0 END)::int as qa_high,
            SUM(CASE WHEN LOWER(severity) = 'high' THEN prod_defects ELSE 0 END)::int as prod_high
          FROM sprint_data
          GROUP BY sprint_name
          ORDER BY sprint_name DESC
          LIMIT $2
        )
        SELECT * FROM aggregated ORDER BY sprint_name ASC
      `;

      const result = await client.query(query, [normalizedName, numSprints]);

      console.log(`[JiraDefectsClient] QA/Prod query returned ${result.rows.length} rows for ${applicationName}`);

      return result.rows.map((row) => ({
        sprint_name: row.sprint_name,
        qa_total: parseInt(row.qa_total) || 0,
        prod_total: parseInt(row.prod_total) || 0,
        qa_blocker: parseInt(row.qa_blocker) || 0,
        prod_blocker: parseInt(row.prod_blocker) || 0,
        qa_critical: parseInt(row.qa_critical) || 0,
        prod_critical: parseInt(row.prod_critical) || 0,
        qa_high: parseInt(row.qa_high) || 0,
        prod_high: parseInt(row.prod_high) || 0,
      }));
    } finally {
      client.release();
    }
  }

  /**
   * Get defect trend for stacked bar graph (Prod vs QA, 3 categories)
   * Categories: Blocker+Critical, High, Others (Medium+Low+Minor)
   * @param applicationName - The application/project name
   * @param numSprints - Number of sprints to fetch (default 6)
   */
  async getDefectTrendStacked(applicationName: string, numSprints: number = 6): Promise<SprintDefectStackedRow[]> {
    await this.ensureConnection();
    const client = await this.pool.connect();

    try {
      // FIX: Pre-resolve via projectMapping.json synonyms before actual_applications lookup
      const resolvedName = await this.resolveNameViaMapping(applicationName);
      const normalizedName = resolvedName.toLowerCase().trim();

      const query = `
        WITH app_info AS (
          SELECT application_id, jira_team_name
          FROM actual_applications
          WHERE LOWER(application_name) = $1
          LIMIT 1
        ),
        sprint_data AS (
          SELECT
            sjd.sprint_name,
            sjd.severity,
            -- Active QA defects at sprint end = existing + new - fixed
            GREATEST(0, COALESCE(sjd.existing_qa_defects, 0) + COALESCE(sjd.new_qa_defects_found, 0) - COALESCE(sjd.qa_defects_fixed, 0)) as qa_defects,
            -- Active Prod defects at sprint end = existing + new - fixed
            GREATEST(0, COALESCE(sjd.existing_prod_defects, 0) + COALESCE(sjd.new_prod_defects, 0) - COALESCE(sjd.prod_defects_fixed, 0)) as prod_defects
          FROM sprint_jira_defects sjd
          INNER JOIN app_info ai ON sjd.application_id = ai.application_id
        ),
        aggregated AS (
          SELECT
            sprint_name,
            -- Prod: Blocker + Critical
            SUM(CASE WHEN LOWER(severity) IN ('blocker', 'critical') THEN prod_defects ELSE 0 END)::int as prod_blocker_critical,
            -- Prod: High
            SUM(CASE WHEN LOWER(severity) = 'high' THEN prod_defects ELSE 0 END)::int as prod_high,
            -- Prod: Others (Medium, Low, Minor, Other)
            SUM(CASE WHEN LOWER(severity) IN ('medium', 'low', 'minor', 'other') THEN prod_defects ELSE 0 END)::int as prod_others,
            -- QA: Blocker + Critical
            SUM(CASE WHEN LOWER(severity) IN ('blocker', 'critical') THEN qa_defects ELSE 0 END)::int as qa_blocker_critical,
            -- QA: High
            SUM(CASE WHEN LOWER(severity) = 'high' THEN qa_defects ELSE 0 END)::int as qa_high,
            -- QA: Others (Medium, Low, Minor, Other)
            SUM(CASE WHEN LOWER(severity) IN ('medium', 'low', 'minor', 'other') THEN qa_defects ELSE 0 END)::int as qa_others
          FROM sprint_data
          GROUP BY sprint_name
          ORDER BY sprint_name DESC
          LIMIT $2
        )
        SELECT * FROM aggregated ORDER BY sprint_name ASC
      `;

      const result = await client.query(query, [normalizedName, numSprints]);

      console.log(`[JiraDefectsClient] Stacked query returned ${result.rows.length} rows for ${applicationName}`);

      return result.rows.map((row) => ({
        sprint_name: row.sprint_name,
        prod_blocker_critical: parseInt(row.prod_blocker_critical) || 0,
        prod_high: parseInt(row.prod_high) || 0,
        prod_others: parseInt(row.prod_others) || 0,
        qa_blocker_critical: parseInt(row.qa_blocker_critical) || 0,
        qa_high: parseInt(row.qa_high) || 0,
        qa_others: parseInt(row.qa_others) || 0,
      }));
    } finally {
      client.release();
    }
  }

  /**
   * Get complete defect data for an application
   * @param applicationName - The application/project name
   * @param numSprints - Number of sprints to fetch for trend (default 6)
   */
  async getDefectData(applicationName: string, numSprints: number = 6): Promise<DefectTrendResult> {
    try {
      console.log(`[JiraDefectsClient] Fetching defect data for: ${applicationName}, sprints: ${numSprints}`);

      const [sprints, currentDefects] = await Promise.all([
        this.getDefectTrend(applicationName, numSprints),
        this.getCurrentDefects(applicationName),
      ]);

      console.log(`[JiraDefectsClient] Found ${sprints.length} sprints of defect data`);

      return {
        sprints,
        currentDefects,
      };
    } catch (err: any) {
      console.error("[JiraDefectsClient] Error fetching defect data:", err.message);
      return {
        sprints: [],
        currentDefects: null,
        error: err.message,
      };
    }
  }

  /**
   * Get production defects from functional_quality_metrics table (DIRECT SQL)
   *
   * Uses the SAME query filters as the left-side static query (jira_config.py):
   * - source = 'JIRA'
   * - status <> 'Done'
   * - issue_type IN ('Bug', 'Defect', 'Bug Sub-task')
   * - source_created_at >= CURRENT_DATE - INTERVAL '30 days'
   * - bug_detected_environment = 'Prod' (PROD only for card display)
   *
   * @param applicationName - The application/project name (e.g., "core services")
   * @param jiraProjectKeys - Comma-separated Jira project keys from projectMapping.json (e.g., "CORE" or "SFDC,BFCCRM")
   */
  async getProductionDefects(applicationName: string, jiraProjectKeys: string): Promise<ProductionDefectsResult> {
    await this.ensureConnection();
    const client = await this.pool.connect();

    try {
      // Split comma-separated keys and build app_identifier LIKE filters
      const keys = jiraProjectKeys.split(",").map(k => k.trim()).filter(k => k.length > 0);

      if (keys.length === 0) {
        console.warn(`[JiraDefectsClient] No Jira project keys for ${applicationName}`);
        return this.emptyProductionDefects();
      }

      // Build WHERE clause for app_identifier matching: e.g., (LOWER(app_identifier) LIKE '%:project:core' OR LOWER(app_identifier) LIKE '%:project:sfdc')
      const appFilterParts: string[] = [];
      const params: any[] = [];
      keys.forEach((key, idx) => {
        params.push(`%:project:${key.toLowerCase()}`);
        appFilterParts.push(`LOWER(app_identifier) LIKE $${idx + 1}`);
      });
      const appFilter = appFilterParts.length === 1 ? appFilterParts[0] : `(${appFilterParts.join(" OR ")})`;

      const query = `
        SELECT
          COUNT(*) FILTER (WHERE bug_detected_environment = 'Prod') as prod_total,
          COUNT(*) FILTER (WHERE bug_detected_environment = 'Prod' AND LOWER(priority) IN ('blocker', 'critical')) as prod_blocker_critical,
          COUNT(*) FILTER (WHERE bug_detected_environment = 'Prod' AND LOWER(priority) IN ('high', 'highest', 'major')) as prod_high,
          COUNT(*) FILTER (WHERE bug_detected_environment = 'Prod' AND LOWER(priority) = 'medium') as prod_medium,
          COUNT(*) FILTER (WHERE bug_detected_environment = 'Prod' AND LOWER(priority) IN ('low', 'lowest', 'trivial', 'minor')) as prod_low,
          COUNT(*) FILTER (WHERE bug_detected_environment = 'QA') as qa_total,
          COUNT(*) as combined_total,
          COUNT(*) FILTER (WHERE bug_detected_environment != 'Prod') as non_prod_total,
          COUNT(*) FILTER (WHERE bug_detected_environment != 'Prod' AND LOWER(priority) IN ('blocker', 'critical')) as non_prod_blocker_critical,
          COUNT(*) FILTER (WHERE bug_detected_environment != 'Prod' AND LOWER(priority) IN ('high', 'highest', 'major')) as non_prod_high
        FROM public.functional_quality_metrics
        WHERE source = 'JIRA'
          AND ${appFilter}
          AND status <> 'Done'
          AND issue_type IN ('Bug', 'Defect', 'Bug Sub-task')
          AND source_created_at >= CURRENT_DATE - INTERVAL '30 days'
          AND bug_detected_environment IN ('QA', 'UAT', 'Prod', 'Stage')
      `;

      const result = await client.query(query, params);

      if (result.rows.length === 0) {
        return this.emptyProductionDefects();
      }

      const row = result.rows[0];
      const prodTotal = parseInt(row.prod_total) || 0;
      const blockerCritical = parseInt(row.prod_blocker_critical) || 0;
      const high = parseInt(row.prod_high) || 0;
      const medium = parseInt(row.prod_medium) || 0;
      const low = parseInt(row.prod_low) || 0;
      const others = prodTotal - blockerCritical - high;
      const qaTotal = parseInt(row.qa_total) || 0;
      const combinedTotal = parseInt(row.combined_total) || 0;
      const nonProdTotal = parseInt(row.non_prod_total) || 0;
      const nonProdBlockerCritical = parseInt(row.non_prod_blocker_critical) || 0;
      const nonProdHigh = parseInt(row.non_prod_high) || 0;

      console.log(`[JiraDefectsClient] Production defects for ${applicationName} (keys: ${jiraProjectKeys}): prod=${prodTotal}, critical=${blockerCritical}, high=${high}, others=${others}, qa=${qaTotal}, nonProd=${nonProdTotal}`);

      return {
        total_open_defects: prodTotal,
        blocker_critical_severity: blockerCritical,
        critical_severity: blockerCritical,
        high_severity: high,
        medium_severity: medium,
        low_severity: low,
        others_severity: others,
        defect_resolution_rate: "NA",
        combined_total: combinedTotal,
        qa_total: qaTotal,
        non_prod_total: nonProdTotal,
        non_prod_blocker_critical: nonProdBlockerCritical,
        non_prod_high: nonProdHigh,
      };
    } finally {
      client.release();
    }
  }

  private emptyProductionDefects(): ProductionDefectsResult {
    return {
      total_open_defects: 0,
      blocker_critical_severity: 0,
      critical_severity: 0,
      high_severity: 0,
      medium_severity: 0,
      low_severity: 0,
      others_severity: 0,
      defect_resolution_rate: "NA",
      combined_total: 0,
      qa_total: 0,
      non_prod_total: 0,
      non_prod_blocker_critical: 0,
      non_prod_high: 0,
    };
  }
}
