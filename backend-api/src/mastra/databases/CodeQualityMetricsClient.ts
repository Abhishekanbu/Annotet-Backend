/**
 * CodeQualityMetricsClient - Direct DB queries for Code Quality metrics
 *
 * Fetches SonarQube code coverage and vulnerabilities data from:
 * - code_quality_metrics table (for coverage)
 * - sprint_sonarqube_metrics table (for critical and blocker vulnerabilities)
 * - sprints table (for sprint end dates)
 *
 * Uses projectMapping.json for explicit SonarQube project keys (config-based, no wildcard matching)
 *
 * OPTIMIZED: Uses SharedPoolManager singleton instead of separate PostgresBaseClient pool.
 * Eliminates 1 redundant connection pool (was 10 extra connections) — all queries now
 * go through the shared pool with built-in health checks, retries, and metrics.
 */

import { getSharedPoolManager, type SharedPoolManager } from "./SharedPoolManager";
import { getWorstGrade } from "../helpers";

// Interface for code quality graph data (last 6 sprints)
export interface CodeQualitySprintRow {
  sprint_name: string;
  sprint_end_date: string;
  coverage: number | null;
  blocker_vulnerabilities: number; // Blocker severity
  critical_vulnerabilities: number; // Critical severity
  high_vulnerabilities: number; // High severity
  others_vulnerabilities: number; // Medium + Low + Info severities combined
  // Legacy field for backward compatibility
  blocker_critical_vulnerabilities: number; // Combined blocker + critical
  // Aging breakdown per severity bucket
  blocker_critical_0_60: number;
  blocker_critical_60_90: number;
  blocker_critical_90_plus: number;
  high_0_60: number;
  high_60_90: number;
  high_90_plus: number;
  others_0_60: number;
  others_60_90: number;
  others_90_plus: number;
}

// Main code quality metrics result interface
export interface CodeQualityMetricsResult {
  sprintMetrics: CodeQualitySprintRow[];
  error?: string;
}

export class CodeQualityMetricsClient {
  // SharedPoolManager singleton — single shared pool for all DB queries
  private sharedManager: SharedPoolManager;

  constructor() {
    this.sharedManager = getSharedPoolManager();
  }

  /**
   * Get SonarQube project keys from projectMapping.json for an application
   * Returns array of project keys configured for this application
   * Falls back to wildcard pattern if no config found
   */
  private async getSonarqubeProjectKeys(applicationName: string): Promise<string[] | null> {
    try {
      const { projectMapping } = await this.sharedManager.getProjectMapping();

      // Resolve to canonical name using fuzzy matching
      const canonicalName = await this.sharedManager.resolveProjectName(applicationName);

      if (!canonicalName || !projectMapping) {
        console.log(`[CodeQualityMetricsClient] No project mapping found for: ${applicationName}`);
        return null;
      }

      const mapping = projectMapping[canonicalName];
      if (!mapping || !mapping.sonarqube) {
        console.log(`[CodeQualityMetricsClient] No sonarqube config for: ${canonicalName}`);
        return null;
      }

      // Split comma-separated sonarqube keys
      const keys = mapping.sonarqube.split(',').map((k: string) => k.trim()).filter((k: string) => k.length > 0);
      console.log(`[CodeQualityMetricsClient] Found ${keys.length} SonarQube projects for ${canonicalName}`);

      return keys;
    } catch (error) {
      console.error(`[CodeQualityMetricsClient] Error getting sonarqube keys:`, error);
      return null;
    }
  }

  /**
   * Escape special LIKE characters to prevent SQL injection
   * ✅ FIX CRITICAL-1: Add pattern escaping for SQL LIKE queries
   */
  private escapeSqlLike(pattern: string): string {
    // Escape special LIKE characters: %, _, \
    return pattern.replace(/[%_\\]/g, '\\$&');
  }

  /**
   * Get team name for a given application
   * Uses actual_applications table to map application to Jira team
   * ✅ OPTIMIZED: Single query with priority-based matching (was 1-3 queries, now 1)
   * ✅ OPTIMIZED: Uses SharedPoolManager — automatic connection management, health checks, retries
   */
  private async getTeamForApplication(
    applicationName: string
  ): Promise<string | null> {
    const result = await this.getTeamAndAppId(applicationName);
    return result ? result.jira_team_name : null;
  }

  /**
   * Get team name AND application_id for a given application.
   * Returns both so sprint metric queries can filter by application_id
   * (prevents 10x inflation when multiple apps share a team).
   *
   * ✅ FIX: Pre-resolves via projectMapping.json synonyms before DB lookup
   * ✅ FIX: Returns application_id for precise sprint metric filtering
   */
  private async getTeamAndAppId(
    applicationName: string
  ): Promise<{ jira_team_name: string; application_id: number } | null> {
    // Step 1: Pre-resolve via projectMapping.json synonyms
    const resolvedName = await this.sharedManager.resolveProjectName(applicationName);
    const nameToUse = resolvedName || applicationName;

    const normalizedName = nameToUse.toLowerCase().trim();
    const escapedName = this.escapeSqlLike(normalizedName);

    // OPTIMIZATION: Single query with priority-based matching
    // Uses UNION ALL with priority column to try exact → partial → reverse in one query
    const combinedQuery = `
      WITH matches AS (
        -- Priority 1: Exact match
        SELECT jira_team_name, application_id, 1 as priority, LENGTH(application_name) as name_len
        FROM actual_applications
        WHERE LOWER(application_name) = $1

        UNION ALL

        -- Priority 2: Input contains app name
        SELECT jira_team_name, application_id, 2 as priority, LENGTH(application_name) as name_len
        FROM actual_applications
        WHERE $2 LIKE '%' || LOWER(application_name) || '%'

        UNION ALL

        -- Priority 3: App name contains input
        SELECT jira_team_name, application_id, 3 as priority, LENGTH(application_name) as name_len
        FROM actual_applications
        WHERE LOWER(application_name) LIKE '%' || $2 || '%'
      )
      SELECT jira_team_name, application_id
      FROM matches
      ORDER BY priority ASC, name_len ASC, jira_team_name ASC
      LIMIT 1
    `;

    const result = await this.sharedManager.query(combinedQuery, [normalizedName, escapedName]);
    if (result.rows.length > 0) {
      const row = result.rows[0] as any;
      return {
        jira_team_name: row.jira_team_name,
        application_id: parseInt(row.application_id),
      };
    }
    return null;
  }

  /**
   * Get code quality metrics for last N sprints
   * Combines coverage data from code_quality_metrics and vulnerabilities from sprint_sonarqube_metrics
   */
  async getCodeQualityMetrics(
    applicationName: string,
    numSprints: number = 6
  ): Promise<CodeQualityMetricsResult> {
    try {
      console.log(`[CodeQualityMetricsClient] Fetching code quality metrics for: ${applicationName}`);

      // Step 1: Get team name AND application_id for this application
      const teamAndApp = await this.getTeamAndAppId(applicationName);

      // ✅ FIX HIGH-2: Add empty string validation
      if (!teamAndApp || !teamAndApp.jira_team_name || teamAndApp.jira_team_name.trim() === '') {
        console.warn(`[CodeQualityMetricsClient] No team mapping found for: ${applicationName}`);
        return {
          sprintMetrics: [],
          error: `No Jira team mapping found for application: ${applicationName}`,
        };
      }

      const teamName = teamAndApp.jira_team_name;
      const appId = teamAndApp.application_id;
      console.log(`[CodeQualityMetricsClient] Found team: ${teamName} (appId=${appId})`);

      // Step 2: Get SonarQube project keys from projectMapping.json
      const sonarqubeKeys = await this.getSonarqubeProjectKeys(applicationName);

      let result;

      if (sonarqubeKeys && sonarqubeKeys.length > 0) {
        // PERF V2: Use SPLIT_PART + = ANY instead of LIKE ANY (10x faster for large arrays)
        const query = `
          WITH last_sprints AS (
            SELECT sprint_name, end_date as sprint_end_date
            FROM sprints
            WHERE jira_team_name = $1
              AND end_date IS NOT NULL
            ORDER BY end_date DESC
            LIMIT $2
          ),
          latest_coverage AS (
            SELECT DISTINCT ON (app_identifier)
              app_identifier,
              metric_value as coverage
            FROM code_quality_metrics
            WHERE source = 'SONARQUBE'
              AND metric_type = 'coverage'
              AND SPLIT_PART(app_identifier, ':project:', 2) = ANY($3::text[])
            ORDER BY app_identifier, recorded_at DESC
          ),
          latest_ncloc AS (
            SELECT DISTINCT ON (app_identifier)
              app_identifier,
              metric_value as ncloc
            FROM code_quality_metrics
            WHERE source = 'SONARQUBE'
              AND metric_type = 'ncloc'
              AND SPLIT_PART(app_identifier, ':project:', 2) = ANY($3::text[])
            ORDER BY app_identifier, recorded_at DESC
          ),
          weighted_coverage AS (
            SELECT
              CASE
                WHEN COALESCE(SUM(ln.ncloc), 0) > 0
                THEN (SUM(lc.coverage * COALESCE(ln.ncloc, 0)) / SUM(ln.ncloc))::numeric
                ELSE AVG(lc.coverage)::numeric
              END as coverage
            FROM latest_coverage lc
            LEFT JOIN latest_ncloc ln ON lc.app_identifier = ln.app_identifier
          )
          SELECT
            ls.sprint_name,
            TO_CHAR(ls.sprint_end_date, 'YYYY-MM-DD') as sprint_end_date,
            COALESCE(wc.coverage, 0)::numeric as coverage,
            -- Open at sprint end: existing + new - fixed
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) = 'blocker' THEN (COALESCE(ssm.existing_sonarqube_vulnerabilities, 0) + COALESCE(ssm.new_code_sonarqube_vulnerabilities_found, 0) - COALESCE(ssm.code_sonarqube_vulnerabilities_fixed, 0)) END), 0) as blocker_vulnerabilities,
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) = 'critical' THEN (COALESCE(ssm.existing_sonarqube_vulnerabilities, 0) + COALESCE(ssm.new_code_sonarqube_vulnerabilities_found, 0) - COALESCE(ssm.code_sonarqube_vulnerabilities_fixed, 0)) END), 0) as critical_vulnerabilities,
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) = 'high' THEN (COALESCE(ssm.existing_sonarqube_vulnerabilities, 0) + COALESCE(ssm.new_code_sonarqube_vulnerabilities_found, 0) - COALESCE(ssm.code_sonarqube_vulnerabilities_fixed, 0)) END), 0) as high_vulnerabilities,
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) IN ('other', 'medium', 'low', 'info') THEN (COALESCE(ssm.existing_sonarqube_vulnerabilities, 0) + COALESCE(ssm.new_code_sonarqube_vulnerabilities_found, 0) - COALESCE(ssm.code_sonarqube_vulnerabilities_fixed, 0)) END), 0) as others_vulnerabilities,
            -- Aging: blocker+critical
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) IN ('blocker','critical') THEN ssm.open_vulnerabilities_0_60_days END), 0) as blocker_critical_0_60,
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) IN ('blocker','critical') THEN ssm.open_vulnerabilities_60_90_days END), 0) as blocker_critical_60_90,
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) IN ('blocker','critical') THEN ssm.open_vulnerabilities_90_plus_days END), 0) as blocker_critical_90_plus,
            -- Aging: high
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) = 'high' THEN ssm.open_vulnerabilities_0_60_days END), 0) as high_0_60,
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) = 'high' THEN ssm.open_vulnerabilities_60_90_days END), 0) as high_60_90,
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) = 'high' THEN ssm.open_vulnerabilities_90_plus_days END), 0) as high_90_plus,
            -- Aging: others
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) IN ('other','medium','low','info') THEN ssm.open_vulnerabilities_0_60_days END), 0) as others_0_60,
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) IN ('other','medium','low','info') THEN ssm.open_vulnerabilities_60_90_days END), 0) as others_60_90,
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) IN ('other','medium','low','info') THEN ssm.open_vulnerabilities_90_plus_days END), 0) as others_90_plus
          FROM last_sprints ls
          CROSS JOIN weighted_coverage wc
          LEFT JOIN sprint_sonarqube_metrics ssm
            ON ssm.jira_team_name = $1
            AND ssm.sprint_name = ls.sprint_name
            AND ssm.application_id = $4
          GROUP BY ls.sprint_name, ls.sprint_end_date, wc.coverage
          ORDER BY ls.sprint_end_date ASC
        `;

        result = await this.sharedManager.query(query, [teamName, numSprints, sonarqubeKeys, appId]);
        console.log(`[CodeQualityMetricsClient] Used config-based query with ${sonarqubeKeys.length} project keys (appId=${appId})`);
      } else {
        // Fallback: use wildcard matching (legacy behavior)
        console.log(`[CodeQualityMetricsClient] No sonarqube config found, using wildcard fallback`);
        const appPattern = `%${applicationName.toLowerCase()}%`;
        const query = `
          WITH last_sprints AS (
            SELECT sprint_name, end_date as sprint_end_date
            FROM sprints
            WHERE jira_team_name = $1
              AND end_date IS NOT NULL
            ORDER BY end_date DESC
            LIMIT $2
          ),
          latest_coverage AS (
            SELECT DISTINCT ON (app_identifier)
              app_identifier,
              metric_value as coverage
            FROM code_quality_metrics
            WHERE source = 'SONARQUBE'
              AND metric_type = 'coverage'
              AND LOWER(app_identifier) LIKE $3
            ORDER BY app_identifier, recorded_at DESC
          ),
          latest_ncloc AS (
            SELECT DISTINCT ON (app_identifier)
              app_identifier,
              metric_value as ncloc
            FROM code_quality_metrics
            WHERE source = 'SONARQUBE'
              AND metric_type = 'ncloc'
              AND LOWER(app_identifier) LIKE $3
            ORDER BY app_identifier, recorded_at DESC
          ),
          weighted_coverage AS (
            SELECT
              CASE
                WHEN COALESCE(SUM(ln.ncloc), 0) > 0
                THEN (SUM(lc.coverage * COALESCE(ln.ncloc, 0)) / SUM(ln.ncloc))::numeric
                ELSE AVG(lc.coverage)::numeric
              END as coverage
            FROM latest_coverage lc
            LEFT JOIN latest_ncloc ln ON lc.app_identifier = ln.app_identifier
          )
          SELECT
            ls.sprint_name,
            TO_CHAR(ls.sprint_end_date, 'YYYY-MM-DD') as sprint_end_date,
            COALESCE(wc.coverage, 0)::numeric as coverage,
            -- Open at sprint end: existing + new - fixed
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) = 'blocker' THEN (COALESCE(ssm.existing_sonarqube_vulnerabilities, 0) + COALESCE(ssm.new_code_sonarqube_vulnerabilities_found, 0) - COALESCE(ssm.code_sonarqube_vulnerabilities_fixed, 0)) END), 0) as blocker_vulnerabilities,
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) = 'critical' THEN (COALESCE(ssm.existing_sonarqube_vulnerabilities, 0) + COALESCE(ssm.new_code_sonarqube_vulnerabilities_found, 0) - COALESCE(ssm.code_sonarqube_vulnerabilities_fixed, 0)) END), 0) as critical_vulnerabilities,
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) = 'high' THEN (COALESCE(ssm.existing_sonarqube_vulnerabilities, 0) + COALESCE(ssm.new_code_sonarqube_vulnerabilities_found, 0) - COALESCE(ssm.code_sonarqube_vulnerabilities_fixed, 0)) END), 0) as high_vulnerabilities,
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) IN ('other', 'medium', 'low', 'info') THEN (COALESCE(ssm.existing_sonarqube_vulnerabilities, 0) + COALESCE(ssm.new_code_sonarqube_vulnerabilities_found, 0) - COALESCE(ssm.code_sonarqube_vulnerabilities_fixed, 0)) END), 0) as others_vulnerabilities,
            -- Aging: blocker+critical
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) IN ('blocker','critical') THEN ssm.open_vulnerabilities_0_60_days END), 0) as blocker_critical_0_60,
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) IN ('blocker','critical') THEN ssm.open_vulnerabilities_60_90_days END), 0) as blocker_critical_60_90,
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) IN ('blocker','critical') THEN ssm.open_vulnerabilities_90_plus_days END), 0) as blocker_critical_90_plus,
            -- Aging: high
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) = 'high' THEN ssm.open_vulnerabilities_0_60_days END), 0) as high_0_60,
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) = 'high' THEN ssm.open_vulnerabilities_60_90_days END), 0) as high_60_90,
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) = 'high' THEN ssm.open_vulnerabilities_90_plus_days END), 0) as high_90_plus,
            -- Aging: others
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) IN ('other','medium','low','info') THEN ssm.open_vulnerabilities_0_60_days END), 0) as others_0_60,
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) IN ('other','medium','low','info') THEN ssm.open_vulnerabilities_60_90_days END), 0) as others_60_90,
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) IN ('other','medium','low','info') THEN ssm.open_vulnerabilities_90_plus_days END), 0) as others_90_plus
          FROM last_sprints ls
          CROSS JOIN weighted_coverage wc
          LEFT JOIN sprint_sonarqube_metrics ssm
            ON ssm.jira_team_name = $1
            AND ssm.sprint_name = ls.sprint_name
            AND ssm.application_id = $4
          GROUP BY ls.sprint_name, ls.sprint_end_date, wc.coverage
          ORDER BY ls.sprint_end_date ASC
        `;

        result = await this.sharedManager.query(query, [teamName, numSprints, appPattern, appId]);
      }

      console.log(
        `[CodeQualityMetricsClient] Query returned ${result.rows.length} sprint records for team: ${teamName}`
      );

      const sprintMetrics: CodeQualitySprintRow[] = result.rows.map((row: any) => {
        const blocker = parseInt(row.blocker_vulnerabilities) || 0;
        const critical = parseInt(row.critical_vulnerabilities) || 0;
        return {
          sprint_name: row.sprint_name,
          sprint_end_date: row.sprint_end_date,
          coverage: row.coverage ? parseFloat(row.coverage) : null,
          blocker_vulnerabilities: blocker,
          critical_vulnerabilities: critical,
          high_vulnerabilities: parseInt(row.high_vulnerabilities) || 0,
          others_vulnerabilities: parseInt(row.others_vulnerabilities) || 0,
          blocker_critical_vulnerabilities: blocker + critical,
          blocker_critical_0_60: parseInt(row.blocker_critical_0_60) || 0,
          blocker_critical_60_90: parseInt(row.blocker_critical_60_90) || 0,
          blocker_critical_90_plus: parseInt(row.blocker_critical_90_plus) || 0,
          high_0_60: parseInt(row.high_0_60) || 0,
          high_60_90: parseInt(row.high_60_90) || 0,
          high_90_plus: parseInt(row.high_90_plus) || 0,
          others_0_60: parseInt(row.others_0_60) || 0,
          others_60_90: parseInt(row.others_60_90) || 0,
          others_90_plus: parseInt(row.others_90_plus) || 0,
        };
      });

      return { sprintMetrics };
    } catch (err: any) {
      console.error("[CodeQualityMetricsClient] Error fetching code quality metrics:", err.message);
      return {
        sprintMetrics: [],
        error: err.message,
      };
    }
  }

  /**
   * OPTIMIZED: Get ALL quality data in minimal DB calls
   * Single mega-query with all CTEs — 1 DB round-trip for metrics + vulns + sprints
   *
   * PERF V3: Single mega-query with all CTEs - 1 DB round-trip
   * Team lookup embedded as CTE, eliminates sequential Phase1→Phase2 dependency
   * Coverage CTEs shared between metrics and sprint calculations (no duplicate work)
   * Uses SharedPoolManager — automatic connection management, health checks, retries
   */
  async getAllQualityDataOptimized(
    applicationName: string,
    numSprints: number = 6
  ): Promise<{
    metrics: {
      overall_quality_rating: string;
      critical_vulnerabilities: number;
      high_vulnerabilities: number;
      code_coverage: string;
      last_analysis: string;
      code_smells: number | string;
      duplicated_lines_density: string;
      bugs: number | string;
      ncloc: number | string;
      reliability_rating: string;
      maintainability_rating: string;
      technical_debt: string;
      duplicated_lines: number | string;
      duplicated_blocks: number | string;
      w_reliability_rating: number | string;
      w_maintainability_rating: number | string;
      w_sqale_rating: number | string;
      error?: string;
    };
    sprintMetrics: CodeQualityMetricsResult;
  }> {
    const startTime = Date.now();
    console.log(`[CodeQualityMetricsClient] getAllQualityDataOptimized: Starting for ${applicationName}`);

    try {
      // Step 1: Get SonarQube keys from config (file read, not DB)
      const sonarqubeKeys = await this.getSonarqubeProjectKeys(applicationName);
      if (!sonarqubeKeys || sonarqubeKeys.length === 0) {
        console.warn(`[CodeQualityMetricsClient] No sonarqube keys found for: ${applicationName}`);
        return {
          metrics: { error: `No SonarQube projects configured for: ${applicationName}` } as any,
          sprintMetrics: { sprintMetrics: [], error: `No SonarQube projects configured` },
        };
      }

      // PERF V3: Single mega-query - 1 DB round-trip instead of 3
      const queryStart = Date.now();
      // FIX: Pre-resolve via projectMapping.json synonyms before DB lookup
      const resolvedName = await this.sharedManager.resolveProjectName(applicationName);
      const nameToUse = resolvedName || applicationName;
      const normalizedName = nameToUse.toLowerCase().trim();
      const escapedName = this.escapeSqlLike(normalizedName);

      // MEGA-QUERY: team lookup + metrics + vulns + sprints in ONE round-trip
      // Params: $1=normalizedName, $2=escapedName, $3=sonarqubeKeys[], $4=numSprints
      const megaQuery = `
        WITH
        -- CTE 1: Team lookup (replaces separate getTeamForApplication call)
        -- FIX: Also selects application_id to filter sprint metrics per-app (prevents 10x inflation)
        team AS (
          SELECT jira_team_name, application_id FROM (
            SELECT jira_team_name, application_id, 1 as priority, LENGTH(application_name) as name_len
            FROM actual_applications WHERE LOWER(application_name) = $1
            UNION ALL
            SELECT jira_team_name, application_id, 2 as priority, LENGTH(application_name) as name_len
            FROM actual_applications WHERE $2 LIKE '%' || LOWER(application_name) || '%'
            UNION ALL
            SELECT jira_team_name, application_id, 3 as priority, LENGTH(application_name) as name_len
            FROM actual_applications WHERE LOWER(application_name) LIKE '%' || $2 || '%'
          ) matches
          ORDER BY priority ASC, name_len ASC, jira_team_name ASC
          LIMIT 1
        ),

        -- CTE 2: Latest metrics per project key (SHARED by metrics + sprint coverage)
        -- FIX: Use ROW_NUMBER() PARTITION BY project_key instead of DISTINCT ON app_identifier
        -- This ensures only ONE row per (project_key, metric_type), even when multiple
        -- app_identifier snapshots exist (e.g., timestamp-based instance IDs for SFCC/ecommerce)
        -- Without this, ecommerce projects double-count metrics from duplicate snapshots
        latest_per_project AS (
          SELECT app_identifier, metric_type, metric_value, recorded_at
          FROM (
            SELECT
              app_identifier,
              metric_type,
              metric_value::numeric as metric_value,
              recorded_at,
              ROW_NUMBER() OVER (
                PARTITION BY SPLIT_PART(app_identifier, ':project:', 2), metric_type
                ORDER BY recorded_at DESC, metric_value DESC
              ) as rn
            FROM code_quality_metrics
            WHERE deleted_at IS NULL
              AND source = 'SONARQUBE'
              AND SPLIT_PART(app_identifier, ':project:', 2) = ANY($3::text[])
          ) deduped WHERE rn = 1
        ),

        -- CTE 3: ncloc per project (SHARED)
        project_ncloc AS (
          SELECT app_identifier, metric_value as ncloc
          FROM latest_per_project
          WHERE metric_type = 'ncloc'
        ),

        -- CTE 4: Weighted coverage (SHARED by metrics output + sprint data)
        weighted_cov AS (
          SELECT
            CASE
              WHEN COALESCE(SUM(pn.ncloc), 0) > 0
              THEN (SUM(lp.metric_value * COALESCE(pn.ncloc, 0)) / SUM(pn.ncloc))::numeric
              ELSE AVG(lp.metric_value)::numeric
            END as coverage,
            MAX(lp.recorded_at) as latest_recorded_at
          FROM latest_per_project lp
          LEFT JOIN project_ncloc pn ON lp.app_identifier = pn.app_identifier
          WHERE lp.metric_type = 'coverage'
        ),

        -- CTE 5: Non-coverage metrics aggregated
        other_metrics AS (
          SELECT
            metric_type,
            CASE
              WHEN metric_type IN ('bugs', 'code_smells', 'duplicated_lines', 'duplicated_blocks', 'ncloc', 'uncovered_lines', 'lines_to_cover', 'sqale_index')
                THEN SUM(metric_value)
              ELSE AVG(metric_value)
            END as aggregated_value,
            MAX(recorded_at) as latest_recorded_at
          FROM latest_per_project
          WHERE metric_type != 'coverage'
          GROUP BY metric_type
        ),

        -- CTE 6: All metrics combined
        all_metrics AS (
          SELECT 'coverage' as metric_type, coverage as aggregated_value, latest_recorded_at
          FROM weighted_cov
          UNION ALL
          SELECT * FROM other_metrics
        ),

        -- CTE 7: Vulnerability counts from latest sprint
        -- FIX: Filter by application_id to prevent cross-app inflation within same team
        vulns AS (
          SELECT
            COALESCE(SUM(CASE WHEN LOWER(m.severity) IN ('blocker', 'critical') THEN (COALESCE(m.existing_sonarqube_vulnerabilities, 0) + COALESCE(m.new_code_sonarqube_vulnerabilities_found, 0) - COALESCE(m.code_sonarqube_vulnerabilities_fixed, 0)) END), 0) as critical_count,
            COALESCE(SUM(CASE WHEN LOWER(m.severity) = 'high' THEN (COALESCE(m.existing_sonarqube_vulnerabilities, 0) + COALESCE(m.new_code_sonarqube_vulnerabilities_found, 0) - COALESCE(m.code_sonarqube_vulnerabilities_fixed, 0)) END), 0) as high_count
          FROM sprint_sonarqube_metrics m
          INNER JOIN (
            SELECT sprint_name FROM sprints
            WHERE jira_team_name = (SELECT jira_team_name FROM team)
              AND end_date IS NOT NULL
            ORDER BY end_date DESC LIMIT 1
          ) s ON m.sprint_name = s.sprint_name
          WHERE m.jira_team_name = (SELECT jira_team_name FROM team)
            AND m.application_id = (SELECT application_id FROM team)
        ),

        -- CTE 8: Last N sprints
        last_sprints AS (
          SELECT sprint_name, end_date as sprint_end_date
          FROM sprints
          WHERE jira_team_name = (SELECT jira_team_name FROM team)
            AND end_date IS NOT NULL
          ORDER BY end_date DESC
          LIMIT $4
        ),

        -- CTE 9: Sprint vulnerability data (reuses weighted_cov instead of recalculating)
        -- FIX: Filter by application_id to prevent cross-app inflation within same team
        sprint_data AS (
          SELECT
            ls.sprint_name,
            ls.sprint_end_date,
            (SELECT coverage FROM weighted_cov) as coverage,
            -- Open at sprint end: existing + new - fixed
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) = 'blocker' THEN (COALESCE(ssm.existing_sonarqube_vulnerabilities, 0) + COALESCE(ssm.new_code_sonarqube_vulnerabilities_found, 0) - COALESCE(ssm.code_sonarqube_vulnerabilities_fixed, 0)) END), 0) as blocker_vulnerabilities,
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) = 'critical' THEN (COALESCE(ssm.existing_sonarqube_vulnerabilities, 0) + COALESCE(ssm.new_code_sonarqube_vulnerabilities_found, 0) - COALESCE(ssm.code_sonarqube_vulnerabilities_fixed, 0)) END), 0) as critical_vulnerabilities,
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) = 'high' THEN (COALESCE(ssm.existing_sonarqube_vulnerabilities, 0) + COALESCE(ssm.new_code_sonarqube_vulnerabilities_found, 0) - COALESCE(ssm.code_sonarqube_vulnerabilities_fixed, 0)) END), 0) as high_vulnerabilities,
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) IN ('other', 'medium', 'low', 'info') THEN (COALESCE(ssm.existing_sonarqube_vulnerabilities, 0) + COALESCE(ssm.new_code_sonarqube_vulnerabilities_found, 0) - COALESCE(ssm.code_sonarqube_vulnerabilities_fixed, 0)) END), 0) as others_vulnerabilities,
            -- Aging: blocker+critical
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) IN ('blocker','critical') THEN ssm.open_vulnerabilities_0_60_days END), 0) as blocker_critical_0_60,
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) IN ('blocker','critical') THEN ssm.open_vulnerabilities_60_90_days END), 0) as blocker_critical_60_90,
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) IN ('blocker','critical') THEN ssm.open_vulnerabilities_90_plus_days END), 0) as blocker_critical_90_plus,
            -- Aging: high
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) = 'high' THEN ssm.open_vulnerabilities_0_60_days END), 0) as high_0_60,
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) = 'high' THEN ssm.open_vulnerabilities_60_90_days END), 0) as high_60_90,
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) = 'high' THEN ssm.open_vulnerabilities_90_plus_days END), 0) as high_90_plus,
            -- Aging: others
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) IN ('other','medium','low','info') THEN ssm.open_vulnerabilities_0_60_days END), 0) as others_0_60,
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) IN ('other','medium','low','info') THEN ssm.open_vulnerabilities_60_90_days END), 0) as others_60_90,
            COALESCE(SUM(CASE WHEN LOWER(ssm.severity) IN ('other','medium','low','info') THEN ssm.open_vulnerabilities_90_plus_days END), 0) as others_90_plus
          FROM last_sprints ls
          LEFT JOIN sprint_sonarqube_metrics ssm
            ON ssm.jira_team_name = (SELECT jira_team_name FROM team)
            AND ssm.sprint_name = ls.sprint_name
            AND ssm.application_id = (SELECT application_id FROM team)
          GROUP BY ls.sprint_name, ls.sprint_end_date
          ORDER BY ls.sprint_end_date ASC
        )

        -- Return everything in ONE row as JSON columns
        SELECT
          (SELECT jira_team_name FROM team) as team_name,
          (SELECT json_agg(row_to_json(m)) FROM all_metrics m) as metrics,
          (SELECT row_to_json(v) FROM vulns v) as vulns,
          (SELECT json_agg(row_to_json(s)) FROM sprint_data s) as sprint_data
      `;

      const result = await this.sharedManager.query(megaQuery, [normalizedName, escapedName, sonarqubeKeys, numSprints]);
      const queryTime = Date.now() - queryStart;
      console.log(`[CodeQualityMetricsClient] ⚡ Single mega-query completed in ${queryTime}ms (1 DB call via SharedPoolManager)`);

      const row = (result.rows[0] as any) || {};
      const teamName = row.team_name;
      const metricsRows: any[] = row.metrics || [];
      const vulnsData = row.vulns || { critical_count: 0, high_count: 0 };
      const sprintRows: any[] = row.sprint_data || [];

      console.log(`[CodeQualityMetricsClient] Team lookup: ${teamName || 'not found'}`);

      // Process metrics result
      const finalMetricsMap: Record<string, { value: number; recorded_at: Date }> = {};
      let lastAnalysis: Date | null = null;
      for (const mRow of metricsRows) {
        const value = parseFloat(mRow.aggregated_value) || 0;
        const recordedAt = mRow.latest_recorded_at ? new Date(mRow.latest_recorded_at) : null;
        finalMetricsMap[mRow.metric_type] = { value, recorded_at: recordedAt as Date };
        if (recordedAt && (!lastAnalysis || recordedAt > lastAnalysis)) {
          lastAnalysis = recordedAt;
        }
      }

      const ratingToGrade = (rating: number | undefined): string => {
        if (rating === undefined || rating === null) return '0';
        const grades: Record<number, string> = { 1: 'A', 2: 'B', 3: 'C', 4: 'D', 5: 'E' };
        return grades[Math.round(rating)] || '0';
      };

      const criticalDefects = parseInt(vulnsData.critical_count) || 0;
      const highDefects = parseInt(vulnsData.high_count) || 0;

      // Calculate overall quality rating using getWorstGrade
      const numericToStatus2 = (rating: number | undefined): string => {
        if (rating === undefined || rating === null) return 'NA';
        const rounded = Math.round(rating);
        if (rounded === 1) return 'Green';
        if (rounded <= 3) return 'Yellow';
        return 'Red';
      };
      const statusToLetter2: Record<string, string> = {
        'Green': 'A', 'Yellow': 'B', 'Red': 'C', 'Unknown': 'NA', 'NA': 'NA'
      };
      const reliabilityStatus2 = numericToStatus2(finalMetricsMap['reliability_rating']?.value);
      const maintainabilityStatus2 = numericToStatus2(finalMetricsMap['sqale_rating']?.value);
      const coverageValue2 = finalMetricsMap['coverage']?.value;
      let coverageStatus2 = 'NA';
      if (coverageValue2 != null) {
        if (coverageValue2 >= 85) coverageStatus2 = 'Green';
        else if (coverageValue2 >= 50) coverageStatus2 = 'Yellow';
        else coverageStatus2 = 'Red';
      }
      const overallStatus2 = getWorstGrade([maintainabilityStatus2, coverageStatus2, reliabilityStatus2]);
      const overallRating2 = statusToLetter2[overallStatus2] || '0';

      // Process sprint result
      const sprintMetrics: CodeQualitySprintRow[] = sprintRows.map((sRow: any) => {
        const blocker = parseInt(sRow.blocker_vulnerabilities) || 0;
        const critical = parseInt(sRow.critical_vulnerabilities) || 0;
        return {
          sprint_name: sRow.sprint_name,
          sprint_end_date: sRow.sprint_end_date,
          coverage: sRow.coverage ? parseFloat(sRow.coverage) : null,
          blocker_vulnerabilities: blocker,
          critical_vulnerabilities: critical,
          high_vulnerabilities: parseInt(sRow.high_vulnerabilities) || 0,
          others_vulnerabilities: parseInt(sRow.others_vulnerabilities) || 0,
          blocker_critical_vulnerabilities: blocker + critical,
          blocker_critical_0_60: parseInt(sRow.blocker_critical_0_60) || 0,
          blocker_critical_60_90: parseInt(sRow.blocker_critical_60_90) || 0,
          blocker_critical_90_plus: parseInt(sRow.blocker_critical_90_plus) || 0,
          high_0_60: parseInt(sRow.high_0_60) || 0,
          high_60_90: parseInt(sRow.high_60_90) || 0,
          high_90_plus: parseInt(sRow.high_90_plus) || 0,
          others_0_60: parseInt(sRow.others_0_60) || 0,
          others_60_90: parseInt(sRow.others_60_90) || 0,
          others_90_plus: parseInt(sRow.others_90_plus) || 0,
        };
      });

      const elapsed = Date.now() - startTime;
      console.log(`[CodeQualityMetricsClient] getAllQualityDataOptimized completed in ${elapsed}ms (1 DB call via SharedPoolManager)`);

      return {
        metrics: {
          overall_quality_rating: overallRating2,
          critical_vulnerabilities: criticalDefects,
          high_vulnerabilities: highDefects,
          code_coverage: finalMetricsMap['coverage']?.value != null
            ? `${finalMetricsMap['coverage'].value.toFixed(1)}%`
            : 'NA',
          last_analysis: lastAnalysis
            ? (lastAnalysis.toISOString().split('T')[0] ?? 'recent')
            : 'recent',
          code_smells: finalMetricsMap['code_smells']?.value ?? 'NA',
          duplicated_lines_density: finalMetricsMap['duplicated_lines_density']?.value != null
            ? `${finalMetricsMap['duplicated_lines_density'].value.toFixed(1)}%`
            : '0.0%',
          bugs: finalMetricsMap['bugs']?.value ?? 'NA',
          ncloc: finalMetricsMap['ncloc']?.value ?? 'NA',
          reliability_rating: ratingToGrade(finalMetricsMap['reliability_rating']?.value),
          maintainability_rating: ratingToGrade(finalMetricsMap['sqale_rating']?.value),
          technical_debt: finalMetricsMap['sqale_index']?.value != null
            ? (() => {
                const hours = finalMetricsMap['sqale_index'].value / 60;
                return hours >= 24 ? `${(hours / 8).toFixed(1)}d` : `${Math.round(hours)}h`;
              })()
            : '0h',
          duplicated_lines: finalMetricsMap['duplicated_lines']?.value ?? 'NA',
          duplicated_blocks: finalMetricsMap['duplicated_blocks']?.value ?? 'NA',
          w_reliability_rating: finalMetricsMap['reliability_rating']?.value ?? 'NA',
          w_maintainability_rating: finalMetricsMap['sqale_rating']?.value ?? 'NA',
          w_sqale_rating: finalMetricsMap['sqale_rating']?.value ?? 'NA',
        },
        sprintMetrics: { sprintMetrics },
      };
    } catch (err: any) {
      console.error('[CodeQualityMetricsClient] Error in getAllQualityDataOptimized:', err.message);
      return {
        metrics: { error: err.message } as any,
        sprintMetrics: { sprintMetrics: [], error: err.message },
      };
    }
  }

  /**
   * Get per-sprint average coverage for the chart.
   * For each sprint, averages ALL daily coverage records within the sprint's date range.
   * Returns null coverage for sprints with no data in that period.
   *
   * This is a SEPARATE query from the mega-query — does NOT affect card data.
   */
  async getPerSprintCoverage(
    applicationName: string,
    numSprints: number = 6
  ): Promise<{ sprint_name: string; coverage: number | null }[]> {
    try {
      const teamName = await this.getTeamForApplication(applicationName);
      if (!teamName) return [];

      const sonarqubeKeys = await this.getSonarqubeProjectKeys(applicationName);
      if (!sonarqubeKeys || sonarqubeKeys.length === 0) return [];

      // For each sprint, compute ncloc-weighted coverage using each project's
      // latest value AS OF that sprint's end date.  This shows real trend changes
      // while the latest sprint stays consistent with the card snapshot.
      // Performance: ~0.4-0.8s even for 98-key apps (SFDC).
      const query = `
        WITH last_sprints AS (
          SELECT sprint_name, end_date
          FROM sprints
          WHERE jira_team_name = $1
            AND end_date IS NOT NULL
          ORDER BY end_date DESC
          LIMIT $2
        ),
        all_cov AS (
          SELECT SPLIT_PART(app_identifier, ':project:', 2) AS project_key,
                 metric_value AS coverage, recorded_at
          FROM code_quality_metrics
          WHERE deleted_at IS NULL AND source = 'SONARQUBE' AND metric_type = 'coverage'
            AND SPLIT_PART(app_identifier, ':project:', 2) = ANY($3::text[])
        ),
        all_ncloc AS (
          SELECT SPLIT_PART(app_identifier, ':project:', 2) AS project_key,
                 metric_value AS ncloc, recorded_at
          FROM code_quality_metrics
          WHERE deleted_at IS NULL AND source = 'SONARQUBE' AND metric_type = 'ncloc'
            AND SPLIT_PART(app_identifier, ':project:', 2) = ANY($3::text[])
        ),
        sprint_cov AS (
          SELECT DISTINCT ON (ls.sprint_name, c.project_key)
            ls.sprint_name, ls.end_date, c.project_key, c.coverage
          FROM last_sprints ls
          JOIN all_cov c ON c.recorded_at <= ls.end_date
          ORDER BY ls.sprint_name, c.project_key, c.recorded_at DESC, c.coverage DESC
        ),
        sprint_ncloc AS (
          SELECT DISTINCT ON (ls.sprint_name, n.project_key)
            ls.sprint_name, ls.end_date, n.project_key, n.ncloc
          FROM last_sprints ls
          JOIN all_ncloc n ON n.recorded_at <= ls.end_date
          ORDER BY ls.sprint_name, n.project_key, n.recorded_at DESC, n.ncloc DESC
        )
        SELECT sc.sprint_name,
          CASE WHEN COALESCE(SUM(sn.ncloc), 0) > 0
            THEN ROUND((SUM(sc.coverage * COALESCE(sn.ncloc, 0)) / SUM(sn.ncloc))::numeric, 1)
            ELSE ROUND(AVG(sc.coverage)::numeric, 1)
          END AS coverage
        FROM sprint_cov sc
        LEFT JOIN sprint_ncloc sn ON sn.sprint_name = sc.sprint_name AND sn.project_key = sc.project_key
        GROUP BY sc.sprint_name, sc.end_date
        ORDER BY sc.end_date ASC
      `;

      const result = await this.sharedManager.query(query, [teamName, numSprints, sonarqubeKeys]);
      console.log(`[CodeQualityMetricsClient] getPerSprintCoverage: ${result.rows.length} sprints for ${applicationName}`);

      return result.rows.map((row: any) => ({
        sprint_name: row.sprint_name,
        coverage: row.coverage != null ? parseFloat(row.coverage) : null,
      }));
    } catch (err: any) {
      console.error("[CodeQualityMetricsClient] Error in getPerSprintCoverage:", err.message);
      return [];
    }
  }

  /**
   * Get per-sprint weighted averages for reliability, maintainability, coverage, and duplication.
   * Uses the same pattern as getPerSprintCoverage but fetches 4 metric types in one pass.
   * Used for trending indicators on operational cards and the grade chart tab.
   */
  async getPerSprintRatings(
    applicationName: string,
    numSprints: number = 6
  ): Promise<{
    sprint_name: string;
    reliability_rating: number | null;
    maintainability_rating: number | null;
    coverage: number | null;
    duplicated_lines_density: number | null;
  }[]> {
    try {
      const teamName = await this.getTeamForApplication(applicationName);
      if (!teamName) return [];

      const sonarqubeKeys = await this.getSonarqubeProjectKeys(applicationName);
      if (!sonarqubeKeys || sonarqubeKeys.length === 0) return [];

      // For each sprint, compute ncloc-weighted ratings using each project's
      // latest value AS OF that sprint's end date.  Shows real trend changes
      // while latest sprint stays consistent with the card snapshot.
      // Uses ROW_NUMBER to fetch all 5 metrics in one pass (~0.8-1.8s).
      const query = `
        WITH last_sprints AS (
          SELECT sprint_name, end_date
          FROM sprints
          WHERE jira_team_name = $1
            AND end_date IS NOT NULL
          ORDER BY end_date DESC
          LIMIT $2
        ),
        all_data AS (
          SELECT SPLIT_PART(app_identifier, ':project:', 2) AS project_key,
                 metric_type, metric_value, recorded_at
          FROM code_quality_metrics
          WHERE deleted_at IS NULL AND source = 'SONARQUBE'
            AND metric_type IN ('reliability_rating', 'sqale_rating', 'coverage', 'duplicated_lines_density', 'ncloc')
            AND SPLIT_PART(app_identifier, ':project:', 2) = ANY($3::text[])
        ),
        ranked AS (
          SELECT ls.sprint_name, ls.end_date,
                 d.project_key, d.metric_type, d.metric_value,
                 ROW_NUMBER() OVER (
                   PARTITION BY ls.sprint_name, d.project_key, d.metric_type
                   ORDER BY d.recorded_at DESC, d.metric_value DESC
                 ) as rn
          FROM last_sprints ls
          JOIN all_data d ON d.recorded_at <= ls.end_date
        ),
        latest AS (
          SELECT sprint_name, end_date, project_key, metric_type, metric_value
          FROM ranked WHERE rn = 1
        )
        SELECT n.sprint_name,
          CASE WHEN COALESCE(SUM(n.metric_value), 0) > 0
            THEN ROUND((SUM(r.metric_value * COALESCE(n.metric_value, 0)) / SUM(n.metric_value))::numeric, 2)
            ELSE ROUND(AVG(r.metric_value)::numeric, 2)
          END AS reliability_rating,
          CASE WHEN COALESCE(SUM(n.metric_value), 0) > 0
            THEN ROUND((SUM(m.metric_value * COALESCE(n.metric_value, 0)) / SUM(n.metric_value))::numeric, 2)
            ELSE ROUND(AVG(m.metric_value)::numeric, 2)
          END AS maintainability_rating,
          CASE WHEN COALESCE(SUM(n.metric_value), 0) > 0
            THEN ROUND((SUM(c.metric_value * COALESCE(n.metric_value, 0)) / SUM(n.metric_value))::numeric, 1)
            ELSE ROUND(AVG(c.metric_value)::numeric, 1)
          END AS coverage,
          CASE WHEN COALESCE(SUM(n.metric_value), 0) > 0
            THEN ROUND((SUM(dp.metric_value * COALESCE(n.metric_value, 0)) / SUM(n.metric_value))::numeric, 1)
            ELSE ROUND(AVG(dp.metric_value)::numeric, 1)
          END AS duplicated_lines_density
        FROM latest n
        LEFT JOIN latest r ON r.sprint_name = n.sprint_name AND r.project_key = n.project_key AND r.metric_type = 'reliability_rating'
        LEFT JOIN latest m ON m.sprint_name = n.sprint_name AND m.project_key = n.project_key AND m.metric_type = 'sqale_rating'
        LEFT JOIN latest c ON c.sprint_name = n.sprint_name AND c.project_key = n.project_key AND c.metric_type = 'coverage'
        LEFT JOIN latest dp ON dp.sprint_name = n.sprint_name AND dp.project_key = n.project_key AND dp.metric_type = 'duplicated_lines_density'
        WHERE n.metric_type = 'ncloc'
        GROUP BY n.sprint_name, n.end_date
        ORDER BY n.end_date ASC
      `;

      const result = await this.sharedManager.query(query, [teamName, numSprints, sonarqubeKeys]);
      console.log(`[CodeQualityMetricsClient] getPerSprintRatings: ${result.rows.length} sprints for ${applicationName}`);

      return result.rows.map((row: any) => ({
        sprint_name: row.sprint_name,
        reliability_rating: row.reliability_rating != null ? parseFloat(row.reliability_rating) : null,
        maintainability_rating: row.maintainability_rating != null ? parseFloat(row.maintainability_rating) : null,
        coverage: row.coverage != null ? parseFloat(row.coverage) : null,
        duplicated_lines_density: row.duplicated_lines_density != null ? parseFloat(row.duplicated_lines_density) : null,
      }));
    } catch (err: any) {
      console.error("[CodeQualityMetricsClient] Error in getPerSprintRatings:", err.message);
      return [];
    }
  }

  /**
   * Get Snyk library vulnerability metrics per sprint.
   * Queries sprint_snyk_metrics table for the last N sprints.
   * Returns blocker, critical, high, others counts per sprint.
   */
  async getSnykSprintMetrics(
    applicationName: string,
    numSprints: number = 6
  ): Promise<{
    sprint_name: string;
    blocker: number;
    critical: number;
    high: number;
    others: number;
    blocker_critical_0_60: number;
    blocker_critical_60_90: number;
    blocker_critical_90_plus: number;
    high_0_60: number;
    high_60_90: number;
    high_90_plus: number;
    others_0_60: number;
    others_60_90: number;
    others_90_plus: number;
  }[]> {
    try {
      const teamAndApp = await this.getTeamAndAppId(applicationName);
      if (!teamAndApp) return [];

      const { jira_team_name: teamName, application_id: appId } = teamAndApp;

      // FIX: Filter sprint_snyk_metrics by BOTH jira_team_name AND application_id
      // Previously only filtered by jira_team_name, which summed ALL apps in the team
      // (e.g., Payment Portal + Fatpipe both in team "GG" → 10x inflation)
      const query = `
        WITH last_sprints AS (
          SELECT sprint_name, end_date as sprint_end_date
          FROM sprints
          WHERE jira_team_name = $1
            AND end_date IS NOT NULL
          ORDER BY end_date DESC
          LIMIT $2
        )
        SELECT
          ls.sprint_name,
          -- Open at sprint end: existing + new - fixed
          COALESCE(SUM(CASE WHEN LOWER(ssm.severity) = 'blocker' THEN (COALESCE(ssm.existing_snyk_vulnerabilities, 0) + COALESCE(ssm.new_dependency_snyk_vulnerabilities_found, 0) - COALESCE(ssm.dependency_snyk_vulnerabilities_fixed, 0)) END), 0) as blocker,
          COALESCE(SUM(CASE WHEN LOWER(ssm.severity) = 'critical' THEN (COALESCE(ssm.existing_snyk_vulnerabilities, 0) + COALESCE(ssm.new_dependency_snyk_vulnerabilities_found, 0) - COALESCE(ssm.dependency_snyk_vulnerabilities_fixed, 0)) END), 0) as critical,
          COALESCE(SUM(CASE WHEN LOWER(ssm.severity) = 'high' THEN (COALESCE(ssm.existing_snyk_vulnerabilities, 0) + COALESCE(ssm.new_dependency_snyk_vulnerabilities_found, 0) - COALESCE(ssm.dependency_snyk_vulnerabilities_fixed, 0)) END), 0) as high,
          COALESCE(SUM(CASE WHEN LOWER(ssm.severity) IN ('other', 'medium', 'low', 'info') THEN (COALESCE(ssm.existing_snyk_vulnerabilities, 0) + COALESCE(ssm.new_dependency_snyk_vulnerabilities_found, 0) - COALESCE(ssm.dependency_snyk_vulnerabilities_fixed, 0)) END), 0) as others,
          -- Aging: blocker+critical
          COALESCE(SUM(CASE WHEN LOWER(ssm.severity) IN ('blocker','critical') THEN ssm.open_vulnerabilities_0_60_days END), 0) as blocker_critical_0_60,
          COALESCE(SUM(CASE WHEN LOWER(ssm.severity) IN ('blocker','critical') THEN ssm.open_vulnerabilities_60_90_days END), 0) as blocker_critical_60_90,
          COALESCE(SUM(CASE WHEN LOWER(ssm.severity) IN ('blocker','critical') THEN ssm.open_vulnerabilities_90_plus_days END), 0) as blocker_critical_90_plus,
          -- Aging: high
          COALESCE(SUM(CASE WHEN LOWER(ssm.severity) = 'high' THEN ssm.open_vulnerabilities_0_60_days END), 0) as high_0_60,
          COALESCE(SUM(CASE WHEN LOWER(ssm.severity) = 'high' THEN ssm.open_vulnerabilities_60_90_days END), 0) as high_60_90,
          COALESCE(SUM(CASE WHEN LOWER(ssm.severity) = 'high' THEN ssm.open_vulnerabilities_90_plus_days END), 0) as high_90_plus,
          -- Aging: others
          COALESCE(SUM(CASE WHEN LOWER(ssm.severity) IN ('other','medium','low','info') THEN ssm.open_vulnerabilities_0_60_days END), 0) as others_0_60,
          COALESCE(SUM(CASE WHEN LOWER(ssm.severity) IN ('other','medium','low','info') THEN ssm.open_vulnerabilities_60_90_days END), 0) as others_60_90,
          COALESCE(SUM(CASE WHEN LOWER(ssm.severity) IN ('other','medium','low','info') THEN ssm.open_vulnerabilities_90_plus_days END), 0) as others_90_plus
        FROM last_sprints ls
        LEFT JOIN sprint_snyk_metrics ssm
          ON ssm.jira_team_name = $1
          AND ssm.sprint_name = ls.sprint_name
          AND ssm.application_id = $3
        GROUP BY ls.sprint_name, ls.sprint_end_date
        ORDER BY ls.sprint_end_date ASC
      `;

      const result = await this.sharedManager.query(query, [teamName, numSprints, appId]);
      console.log(`[CodeQualityMetricsClient] getSnykSprintMetrics: ${result.rows.length} sprints for ${applicationName} (appId=${appId})`);

      return result.rows.map((row: any) => ({
        sprint_name: row.sprint_name,
        blocker: parseInt(row.blocker) || 0,
        critical: parseInt(row.critical) || 0,
        high: parseInt(row.high) || 0,
        others: parseInt(row.others) || 0,
        blocker_critical_0_60: parseInt(row.blocker_critical_0_60) || 0,
        blocker_critical_60_90: parseInt(row.blocker_critical_60_90) || 0,
        blocker_critical_90_plus: parseInt(row.blocker_critical_90_plus) || 0,
        high_0_60: parseInt(row.high_0_60) || 0,
        high_60_90: parseInt(row.high_60_90) || 0,
        high_90_plus: parseInt(row.high_90_plus) || 0,
        others_0_60: parseInt(row.others_0_60) || 0,
        others_60_90: parseInt(row.others_60_90) || 0,
        others_90_plus: parseInt(row.others_90_plus) || 0,
      }));
    } catch (err: any) {
      console.error("[CodeQualityMetricsClient] Error in getSnykSprintMetrics:", err.message);
      return [];
    }
  }

  /**
   * Close the database connection — delegates to SharedPoolManager
   * SharedPoolManager handles its own lifecycle, so this is a no-op for this client.
   * Call SharedPoolManager.closeAll() on app shutdown instead.
   */
  async close(): Promise<void> {
    console.log("[CodeQualityMetricsClient] close() called — SharedPoolManager manages pool lifecycle");
    // No-op: SharedPoolManager singleton manages its own pool.
    // Call getSharedPoolManager().closeAll() on app shutdown.
  }
}
