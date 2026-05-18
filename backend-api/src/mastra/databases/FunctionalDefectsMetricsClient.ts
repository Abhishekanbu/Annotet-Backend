/**
 * FunctionalDefectsMetricsClient - Extended DB queries for Functional Defects Analysis
 *
 * Extends JiraDefectsClient with additional queries needed for LLM-based insights:
 * - Sprint-over-sprint trends
 * - QA vs Prod distribution
 * - Defect velocity (discovery vs resolution rate)
 * - Severity distribution over time
 * - Aging defects (carried over across sprints)
 */

import { PostgresBaseClient } from "./PostgresBaseClient";
import {
  JiraDefectsClient,
  type SprintDefectRow,
  type SprintDefectStackedRow,
  type SprintDefectQAProdRow,
  type DefectTrendResult,
} from "./JiraDefectsClient";
import { allSettledWithConcurrency } from "../utils/concurrency";

// =============================================================================
// TYPE DEFINITIONS
// =============================================================================

// Defect velocity data per sprint (separated by QA and Prod)
export interface DefectVelocityData {
  sprint_name: string;
  // QA metrics
  qa_new_defects_found: number;
  qa_defects_fixed: number;
  qa_net_change: number;
  qa_velocity_ratio: number; // QA fixed / QA new found - >1 means reducing QA backlog
  // Prod metrics
  prod_new_defects_found: number;
  prod_defects_fixed: number;
  prod_net_change: number;
  prod_velocity_ratio: number; // Prod fixed / Prod new found - >1 means reducing Prod backlog
  // Combined totals (for backward compatibility)
  total_new_defects_found: number;
  total_defects_fixed: number;
  total_net_change: number;
  total_velocity_ratio: number;
}

// Environment distribution (QA vs Prod)
export interface EnvironmentDistribution {
  qa_total: number;
  prod_total: number;
  qa_percent: number;
  prod_percent: number;
  qa_blocker_critical: number;
  prod_blocker_critical: number;
}

// Severity trend over sprints
export interface SeverityTrendData {
  sprint_name: string;
  blocker_critical_count: number;
  high_count: number;
  others_count: number;
  total: number;
}

// Defect aging analysis (carried over defects)
export interface DefectAgingData {
  carried_over_count: number;
  new_this_sprint_count: number;
  carry_over_percent: number;
  avg_sprint_age: number;
}

// Sprint comparison data
export interface SprintComparisonData {
  current_sprint: string;
  previous_sprint: string;
  current_total: number;
  previous_total: number;
  change_count: number;
  change_percent: number;
  trend_direction: "up" | "down" | "stable";
}

// Resolution rate data
export interface ResolutionRateData {
  total_fixed_last_3_sprints: number;
  total_new_last_3_sprints: number;
  avg_resolution_rate: number;
  current_sprint_resolution_rate: number;
}

// Defect backlog progression per sprint (for cross-sprint trend analysis)
export interface DefectBacklogProgressionRow {
  sprint_name: string;
  sprint_order: number;                    // 1 = oldest, N = newest
  opening_backlog: number;                 // Defects at sprint start (carried over)
  new_defects_found: number;               // New defects discovered this sprint
  defects_fixed: number;                   // Defects resolved this sprint
  closing_backlog: number;                 // Defects at sprint end
  net_change: number;                      // closing - opening (positive = backlog grew)
  backlog_change_pct: number;              // % change from previous sprint closing
  cumulative_new: number;                  // Running total of new defects found
  cumulative_fixed: number;                // Running total of defects fixed
  fix_rate_pct: number;                    // % of new defects fixed this sprint
}

// Cross-sprint defect analysis summary
export interface CrossSprintDefectAnalysis {
  progression: DefectBacklogProgressionRow[];
  total_sprints: number;
  // Backlog trend
  first_sprint_backlog: number;
  last_sprint_backlog: number;
  overall_backlog_change: number;
  overall_backlog_change_pct: number;
  backlog_trend: "reducing" | "growing" | "stable";
  // Fix capacity analysis
  total_new_all_sprints: number;
  total_fixed_all_sprints: number;
  overall_fix_rate_pct: number;
  avg_fix_rate_per_sprint: number;
  // Consecutive sprint patterns
  consecutive_growth_sprints: number;      // How many sprints in a row backlog grew
  consecutive_reduction_sprints: number;   // How many sprints in a row backlog reduced
  // Capacity allocation insight
  sprints_with_insufficient_capacity: number;  // Sprints where fixed < new
}

// Defect allocation per sprint from sprint_categorization table
export interface DefectAllocationRow {
  sprint_name: string;
  sprint_order: number;
  defect_points_allocated: number;         // Total points allocated for D-Defects category
  defect_points_completed: number;         // Resolved points for D-Defects
  defect_story_count: number;              // Number of defect stories
  total_sprint_points: number;             // Total points in sprint (all categories)
  defect_allocation_pct: number;           // % of sprint capacity allocated to defects
  defect_completion_pct: number;           // % of allocated defect points completed
}

// Defect allocation summary across all sprints
export interface DefectAllocationSummary {
  allocation_by_sprint: DefectAllocationRow[];
  total_sprints: number;
  // Allocation totals
  total_defect_points_allocated: number;
  total_defect_points_completed: number;
  total_sprint_points_all: number;
  // Averages
  avg_defect_allocation_pct: number;       // Avg % of sprint capacity for defects
  avg_defect_completion_pct: number;       // Avg % of defect points completed
  // Allocation effectiveness
  sprints_with_defect_allocation: number;  // How many sprints allocated defect work
  sprints_with_high_allocation: number;    // Sprints with >20% defect allocation
  sprints_with_low_completion: number;     // Sprints where <70% allocated defects completed
  // Correlation insight
  allocation_vs_resolution_gap: number;    // Difference between allocation % and completion %
}

// Category allocation for scenario analysis (all 5 categories)
// F=Features, E=Enhancements, M=Maintenance, D=Defects, S=Security
export interface CategoryAllocationRow {
  category_code: string;                   // F, E, M, D, S
  category_description: string;            // Feature, Enhancement, Maintenance, Defect, Security
  total_points: number;                    // Total points allocated
  resolved_points: number;                 // Points completed
  story_count: number;                     // Number of stories
  allocation_pct: number;                  // % of total capacity
  completion_pct: number;                  // % completed of allocated
}

// Sprint-level category breakdown for scenario analysis
export interface SprintCategoryBreakdown {
  sprint_name: string;
  sprint_order: number;
  total_sprint_points: number;
  categories: CategoryAllocationRow[];
}

// Full category allocation summary for scenario analysis
export interface FullCategoryAllocationSummary {
  // Aggregated across all sprints
  categories_aggregated: CategoryAllocationRow[];
  // Per-sprint breakdown
  categories_by_sprint: SprintCategoryBreakdown[];
  total_sprints: number;
  total_points_all: number;
  // For scenario analysis - identify which category to shift FROM
  highest_allocation_category: string;     // Category with most allocation (likely features)
  highest_allocation_pct: number;
  lowest_allocation_category: string;      // Category with least allocation (might need more)
  lowest_allocation_pct: number;
  // Current defect allocation for comparison
  defect_allocation_pct: number;
  defect_completion_pct: number;
}

// Combined extended insights for LLM
export interface ExtendedDefectInsights {
  velocity: DefectVelocityData[];
  environmentDistribution: EnvironmentDistribution;
  severityTrend: SeverityTrendData[];
  aging: DefectAgingData;
  sprintComparison: SprintComparisonData;
  resolutionRate: ResolutionRateData;
  crossSprintAnalysis: CrossSprintDefectAnalysis;  // Cross-sprint backlog analysis
  defectAllocation: DefectAllocationSummary;       // Defect allocation from sprint_categorization
  fullCategoryAllocation: FullCategoryAllocationSummary;  // All 5 categories for scenario analysis
}

// Complete metrics result for LLM analysis
export interface FunctionalDefectsMetricsResult {
  // Core metrics from JiraDefectsClient
  sprints: SprintDefectRow[];
  currentDefects: DefectTrendResult["currentDefects"];
  stackedData: SprintDefectStackedRow[];
  qaProdData: SprintDefectQAProdRow[];

  // Extended insights for LLM analysis
  extendedInsights: ExtendedDefectInsights;

  // Application context
  applicationName: string;
  sprintCount: number;

  // Error handling
  error?: string;
}

// =============================================================================
// CLIENT IMPLEMENTATION
// =============================================================================

export class FunctionalDefectsMetricsClient extends PostgresBaseClient {
  private jiraClient: JiraDefectsClient;
  private static instance: FunctionalDefectsMetricsClient | null = null;

  constructor() {
    super({
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT),
      user: process.env.DATA_DB_USER || process.env.DB_USER,
      password: process.env.DATA_DB_PASSWORD || process.env.DB_PASSWORD,
      database: process.env.DB_NAME,
    });
    this.jiraClient = new JiraDefectsClient();
  }

  /**
   * Get singleton instance
   */
  static getInstance(): FunctionalDefectsMetricsClient {
    if (!FunctionalDefectsMetricsClient.instance) {
      console.log("[FunctionalDefectsMetricsClient] Initializing singleton instance...");
      FunctionalDefectsMetricsClient.instance = new FunctionalDefectsMetricsClient();
    }
    return FunctionalDefectsMetricsClient.instance;
  }

  /**
   * Get defect velocity data (discovery vs resolution rate per sprint)
   * Separated by QA and Prod environments
   */
  async getDefectVelocity(applicationName: string, numSprints: number = 6): Promise<DefectVelocityData[]> {
    await this.ensureConnection();
    const client = await this.pool.connect();

    try {
      const normalizedName = applicationName.toLowerCase().trim();

      const query = `
        WITH app_info AS (
          SELECT application_id
          FROM actual_applications
          WHERE LOWER(application_name) = $1
          LIMIT 1
        ),
        sprint_velocity AS (
          SELECT
            sjd.sprint_name,
            -- QA metrics
            SUM(COALESCE(sjd.new_qa_defects_found, 0))::int as qa_new_found,
            SUM(COALESCE(sjd.qa_defects_fixed, 0))::int as qa_fixed,
            -- Prod metrics
            SUM(COALESCE(sjd.new_prod_defects, 0))::int as prod_new_found,
            SUM(COALESCE(sjd.prod_defects_fixed, 0))::int as prod_fixed
          FROM sprint_jira_defects sjd
          INNER JOIN app_info ai ON sjd.application_id = ai.application_id
          GROUP BY sjd.sprint_name
          ORDER BY sjd.sprint_name DESC
          LIMIT $2
        )
        SELECT * FROM sprint_velocity ORDER BY sprint_name ASC
      `;

      const result = await client.query(query, [normalizedName, numSprints]);

      return result.rows.map((row) => {
        // QA metrics
        const qaNewFound = parseInt(row.qa_new_found) || 0;
        const qaFixed = parseInt(row.qa_fixed) || 0;
        const qaNetChange = qaNewFound - qaFixed;
        const qaVelocityRatio = qaNewFound > 0 ? Math.round((qaFixed / qaNewFound) * 100) / 100 : 0;

        // Prod metrics
        const prodNewFound = parseInt(row.prod_new_found) || 0;
        const prodFixed = parseInt(row.prod_fixed) || 0;
        const prodNetChange = prodNewFound - prodFixed;
        const prodVelocityRatio = prodNewFound > 0 ? Math.round((prodFixed / prodNewFound) * 100) / 100 : 0;

        // Combined totals
        const totalNewFound = qaNewFound + prodNewFound;
        const totalFixed = qaFixed + prodFixed;
        const totalNetChange = totalNewFound - totalFixed;
        const totalVelocityRatio = totalNewFound > 0 ? Math.round((totalFixed / totalNewFound) * 100) / 100 : 0;

        return {
          sprint_name: row.sprint_name,
          // QA metrics
          qa_new_defects_found: qaNewFound,
          qa_defects_fixed: qaFixed,
          qa_net_change: qaNetChange,
          qa_velocity_ratio: qaVelocityRatio,
          // Prod metrics
          prod_new_defects_found: prodNewFound,
          prod_defects_fixed: prodFixed,
          prod_net_change: prodNetChange,
          prod_velocity_ratio: prodVelocityRatio,
          // Combined totals
          total_new_defects_found: totalNewFound,
          total_defects_fixed: totalFixed,
          total_net_change: totalNetChange,
          total_velocity_ratio: totalVelocityRatio,
        };
      });
    } finally {
      client.release();
    }
  }

  /**
   * Get current environment distribution (QA vs Prod)
   */
  async getEnvironmentDistribution(applicationName: string): Promise<EnvironmentDistribution> {
    await this.ensureConnection();
    const client = await this.pool.connect();

    try {
      const normalizedName = applicationName.toLowerCase().trim();

      const query = `
        WITH app_info AS (
          SELECT application_id
          FROM actual_applications
          WHERE LOWER(application_name) = $1
          LIMIT 1
        ),
        latest_sprint AS (
          SELECT MAX(sprint_name) as sprint_name
          FROM sprint_jira_defects sjd
          INNER JOIN app_info ai ON sjd.application_id = ai.application_id
        ),
        current_defects AS (
          SELECT
            sjd.severity,
            GREATEST(0, COALESCE(sjd.existing_qa_defects, 0) + COALESCE(sjd.new_qa_defects_found, 0) - COALESCE(sjd.qa_defects_fixed, 0)) as qa_defects,
            GREATEST(0, COALESCE(sjd.existing_prod_defects, 0) + COALESCE(sjd.new_prod_defects, 0) - COALESCE(sjd.prod_defects_fixed, 0)) as prod_defects
          FROM sprint_jira_defects sjd
          INNER JOIN app_info ai ON sjd.application_id = ai.application_id
          INNER JOIN latest_sprint ls ON sjd.sprint_name = ls.sprint_name
        )
        SELECT
          SUM(qa_defects)::int as qa_total,
          SUM(prod_defects)::int as prod_total,
          SUM(CASE WHEN LOWER(severity) IN ('blocker', 'critical') THEN qa_defects ELSE 0 END)::int as qa_blocker_critical,
          SUM(CASE WHEN LOWER(severity) IN ('blocker', 'critical') THEN prod_defects ELSE 0 END)::int as prod_blocker_critical
        FROM current_defects
      `;

      const result = await client.query(query, [normalizedName]);

      if (result.rows.length === 0) {
        return {
          qa_total: 0,
          prod_total: 0,
          qa_percent: 0,
          prod_percent: 0,
          qa_blocker_critical: 0,
          prod_blocker_critical: 0,
        };
      }

      const row = result.rows[0];
      const qaTotal = parseInt(row.qa_total) || 0;
      const prodTotal = parseInt(row.prod_total) || 0;
      const total = qaTotal + prodTotal;

      return {
        qa_total: qaTotal,
        prod_total: prodTotal,
        qa_percent: total > 0 ? Math.round((qaTotal / total) * 100 * 10) / 10 : 0,
        prod_percent: total > 0 ? Math.round((prodTotal / total) * 100 * 10) / 10 : 0,
        qa_blocker_critical: parseInt(row.qa_blocker_critical) || 0,
        prod_blocker_critical: parseInt(row.prod_blocker_critical) || 0,
      };
    } finally {
      client.release();
    }
  }

  /**
   * Get severity trend over sprints
   */
  async getSeverityTrend(applicationName: string, numSprints: number = 6): Promise<SeverityTrendData[]> {
    await this.ensureConnection();
    const client = await this.pool.connect();

    try {
      const normalizedName = applicationName.toLowerCase().trim();

      const query = `
        WITH app_info AS (
          SELECT application_id
          FROM actual_applications
          WHERE LOWER(application_name) = $1
          LIMIT 1
        ),
        sprint_data AS (
          SELECT
            sjd.sprint_name,
            sjd.severity,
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
            SUM(CASE WHEN LOWER(severity) IN ('blocker', 'critical') THEN total_defects ELSE 0 END)::int as blocker_critical_count,
            SUM(CASE WHEN LOWER(severity) = 'high' THEN total_defects ELSE 0 END)::int as high_count,
            SUM(CASE WHEN LOWER(severity) IN ('medium', 'low', 'minor', 'other') THEN total_defects ELSE 0 END)::int as others_count,
            SUM(total_defects)::int as total
          FROM sprint_data
          GROUP BY sprint_name
          ORDER BY sprint_name DESC
          LIMIT $2
        )
        SELECT * FROM aggregated ORDER BY sprint_name ASC
      `;

      const result = await client.query(query, [normalizedName, numSprints]);

      return result.rows.map((row) => ({
        sprint_name: row.sprint_name,
        blocker_critical_count: parseInt(row.blocker_critical_count) || 0,
        high_count: parseInt(row.high_count) || 0,
        others_count: parseInt(row.others_count) || 0,
        total: parseInt(row.total) || 0,
      }));
    } finally {
      client.release();
    }
  }

  /**
   * Get defect aging data (carried over vs new)
   */
  async getDefectAging(applicationName: string): Promise<DefectAgingData> {
    await this.ensureConnection();
    const client = await this.pool.connect();

    try {
      const normalizedName = applicationName.toLowerCase().trim();

      const query = `
        WITH app_info AS (
          SELECT application_id
          FROM actual_applications
          WHERE LOWER(application_name) = $1
          LIMIT 1
        ),
        latest_sprint AS (
          SELECT MAX(sprint_name) as sprint_name
          FROM sprint_jira_defects sjd
          INNER JOIN app_info ai ON sjd.application_id = ai.application_id
        ),
        current_sprint_data AS (
          SELECT
            -- Carried over = existing defects at sprint start
            SUM(COALESCE(sjd.existing_qa_defects, 0) + COALESCE(sjd.existing_prod_defects, 0))::int as carried_over,
            -- New this sprint = new defects found
            SUM(COALESCE(sjd.new_qa_defects_found, 0) + COALESCE(sjd.new_prod_defects, 0))::int as new_this_sprint
          FROM sprint_jira_defects sjd
          INNER JOIN app_info ai ON sjd.application_id = ai.application_id
          INNER JOIN latest_sprint ls ON sjd.sprint_name = ls.sprint_name
        )
        SELECT
          carried_over,
          new_this_sprint,
          CASE WHEN (carried_over + new_this_sprint) > 0
            THEN ROUND((carried_over::numeric / (carried_over + new_this_sprint)) * 100, 1)
            ELSE 0
          END as carry_over_percent
        FROM current_sprint_data
      `;

      const result = await client.query(query, [normalizedName]);

      if (result.rows.length === 0) {
        return {
          carried_over_count: 0,
          new_this_sprint_count: 0,
          carry_over_percent: 0,
          avg_sprint_age: 0,
        };
      }

      const row = result.rows[0];
      return {
        carried_over_count: parseInt(row.carried_over) || 0,
        new_this_sprint_count: parseInt(row.new_this_sprint) || 0,
        carry_over_percent: parseFloat(row.carry_over_percent) || 0,
        avg_sprint_age: 0, // Would need additional tracking to calculate this
      };
    } finally {
      client.release();
    }
  }

  /**
   * Get sprint-over-sprint comparison
   */
  async getSprintComparison(applicationName: string): Promise<SprintComparisonData> {
    await this.ensureConnection();
    const client = await this.pool.connect();

    try {
      const normalizedName = applicationName.toLowerCase().trim();

      const query = `
        WITH app_info AS (
          SELECT application_id
          FROM actual_applications
          WHERE LOWER(application_name) = $1
          LIMIT 1
        ),
        sprint_totals AS (
          SELECT
            sjd.sprint_name,
            SUM(
              GREATEST(0,
                COALESCE(sjd.existing_qa_defects, 0) + COALESCE(sjd.new_qa_defects_found, 0) - COALESCE(sjd.qa_defects_fixed, 0) +
                COALESCE(sjd.existing_prod_defects, 0) + COALESCE(sjd.new_prod_defects, 0) - COALESCE(sjd.prod_defects_fixed, 0)
              )
            )::int as total
          FROM sprint_jira_defects sjd
          INNER JOIN app_info ai ON sjd.application_id = ai.application_id
          GROUP BY sjd.sprint_name
          ORDER BY sjd.sprint_name DESC
          LIMIT 2
        ),
        ordered AS (
          SELECT
            sprint_name,
            total,
            ROW_NUMBER() OVER (ORDER BY sprint_name DESC) as rn
          FROM sprint_totals
        )
        SELECT
          MAX(CASE WHEN rn = 1 THEN sprint_name END) as current_sprint,
          MAX(CASE WHEN rn = 2 THEN sprint_name END) as previous_sprint,
          MAX(CASE WHEN rn = 1 THEN total END)::int as current_total,
          MAX(CASE WHEN rn = 2 THEN total END)::int as previous_total
        FROM ordered
      `;

      const result = await client.query(query, [normalizedName]);

      if (result.rows.length === 0 || !result.rows[0].current_sprint) {
        return {
          current_sprint: "N/A",
          previous_sprint: "N/A",
          current_total: 0,
          previous_total: 0,
          change_count: 0,
          change_percent: 0,
          trend_direction: "stable",
        };
      }

      const row = result.rows[0];
      const currentTotal = parseInt(row.current_total) || 0;
      const previousTotal = parseInt(row.previous_total) || 0;
      const changeCount = currentTotal - previousTotal;
      const changePercent = previousTotal > 0 ? Math.round((changeCount / previousTotal) * 100 * 10) / 10 : 0;

      let trendDirection: "up" | "down" | "stable" = "stable";
      if (changeCount > 0) trendDirection = "up";
      else if (changeCount < 0) trendDirection = "down";

      return {
        current_sprint: row.current_sprint || "N/A",
        previous_sprint: row.previous_sprint || "N/A",
        current_total: currentTotal,
        previous_total: previousTotal,
        change_count: changeCount,
        change_percent: changePercent,
        trend_direction: trendDirection,
      };
    } finally {
      client.release();
    }
  }

  /**
   * Get resolution rate data
   */
  async getResolutionRate(applicationName: string): Promise<ResolutionRateData> {
    await this.ensureConnection();
    const client = await this.pool.connect();

    try {
      const normalizedName = applicationName.toLowerCase().trim();

      const query = `
        WITH app_info AS (
          SELECT application_id
          FROM actual_applications
          WHERE LOWER(application_name) = $1
          LIMIT 1
        ),
        last_sprints AS (
          SELECT DISTINCT sprint_name
          FROM sprint_jira_defects sjd
          INNER JOIN app_info ai ON sjd.application_id = ai.application_id
          ORDER BY sprint_name DESC
          LIMIT 3
        ),
        sprint_data AS (
          SELECT
            sjd.sprint_name,
            SUM(COALESCE(sjd.new_qa_defects_found, 0) + COALESCE(sjd.new_prod_defects, 0))::int as new_found,
            SUM(COALESCE(sjd.qa_defects_fixed, 0) + COALESCE(sjd.prod_defects_fixed, 0))::int as fixed
          FROM sprint_jira_defects sjd
          INNER JOIN app_info ai ON sjd.application_id = ai.application_id
          WHERE sjd.sprint_name IN (SELECT sprint_name FROM last_sprints)
          GROUP BY sjd.sprint_name
        ),
        current_sprint AS (
          SELECT fixed, new_found
          FROM sprint_data
          ORDER BY sprint_name DESC
          LIMIT 1
        )
        SELECT
          (SELECT SUM(fixed) FROM sprint_data)::int as total_fixed,
          (SELECT SUM(new_found) FROM sprint_data)::int as total_new,
          (SELECT fixed FROM current_sprint) as current_fixed,
          (SELECT new_found FROM current_sprint) as current_new
      `;

      const result = await client.query(query, [normalizedName]);

      if (result.rows.length === 0) {
        return {
          total_fixed_last_3_sprints: 0,
          total_new_last_3_sprints: 0,
          avg_resolution_rate: 0,
          current_sprint_resolution_rate: 0,
        };
      }

      const row = result.rows[0];
      const totalFixed = parseInt(row.total_fixed) || 0;
      const totalNew = parseInt(row.total_new) || 0;
      const currentFixed = parseInt(row.current_fixed) || 0;
      const currentNew = parseInt(row.current_new) || 0;

      return {
        total_fixed_last_3_sprints: totalFixed,
        total_new_last_3_sprints: totalNew,
        avg_resolution_rate: totalNew > 0 ? Math.round((totalFixed / totalNew) * 100) : 0,
        current_sprint_resolution_rate: currentNew > 0 ? Math.round((currentFixed / currentNew) * 100) : 0,
      };
    } finally {
      client.release();
    }
  }

  /**
   * Get cross-sprint defect backlog progression analysis
   * This shows how the defect backlog evolved across ALL sprints
   * Key for identifying patterns like: "defects not reducing significantly sprint over sprint"
   */
  async getCrossSprintDefectAnalysis(applicationName: string, numSprints: number = 6): Promise<CrossSprintDefectAnalysis> {
    await this.ensureConnection();
    const client = await this.pool.connect();

    try {
      const normalizedName = applicationName.toLowerCase().trim();

      // Query to get defect flow per sprint (opening backlog, new found, fixed, closing backlog)
      const query = `
        WITH app_info AS (
          SELECT application_id
          FROM actual_applications
          WHERE LOWER(application_name) = $1
          LIMIT 1
        ),
        sprint_flow AS (
          SELECT
            sjd.sprint_name,
            -- Opening backlog (existing defects at sprint start)
            SUM(COALESCE(sjd.existing_qa_defects, 0) + COALESCE(sjd.existing_prod_defects, 0))::int as opening_backlog,
            -- New defects found this sprint
            SUM(COALESCE(sjd.new_qa_defects_found, 0) + COALESCE(sjd.new_prod_defects, 0))::int as new_defects_found,
            -- Defects fixed this sprint
            SUM(COALESCE(sjd.qa_defects_fixed, 0) + COALESCE(sjd.prod_defects_fixed, 0))::int as defects_fixed
          FROM sprint_jira_defects sjd
          INNER JOIN app_info ai ON sjd.application_id = ai.application_id
          GROUP BY sjd.sprint_name
          ORDER BY sjd.sprint_name DESC
          LIMIT $2
        )
        SELECT
          sprint_name,
          opening_backlog,
          new_defects_found,
          defects_fixed,
          -- Closing backlog = opening + new - fixed
          GREATEST(0, opening_backlog + new_defects_found - defects_fixed) as closing_backlog
        FROM sprint_flow
        ORDER BY sprint_name ASC
      `;

      const result = await client.query(query, [normalizedName, numSprints]);

      if (result.rows.length === 0) {
        return this.getEmptyCrossSprintAnalysis();
      }

      // Process the data to build progression with cumulative totals
      const progression: DefectBacklogProgressionRow[] = [];
      let cumulativeNew = 0;
      let cumulativeFixed = 0;
      let previousClosing = 0;

      result.rows.forEach((row, index) => {
        const openingBacklog = parseInt(row.opening_backlog) || 0;
        const newDefectsFound = parseInt(row.new_defects_found) || 0;
        const defectsFixed = parseInt(row.defects_fixed) || 0;
        const closingBacklog = parseInt(row.closing_backlog) || 0;

        cumulativeNew += newDefectsFound;
        cumulativeFixed += defectsFixed;

        const netChange = closingBacklog - openingBacklog;
        const backlogChangePct = previousClosing > 0
          ? Math.round(((closingBacklog - previousClosing) / previousClosing) * 100 * 10) / 10
          : 0;
        // Resolution Rate = Defects Fixed / (Opening Backlog + New Defects Found) × 100
        // This shows what % of total addressable defects were resolved in the sprint
        const totalAddressableDefects = openingBacklog + newDefectsFound;
        const fixRatePct = totalAddressableDefects > 0
          ? Math.round((defectsFixed / totalAddressableDefects) * 100)
          : 0;

        progression.push({
          sprint_name: row.sprint_name,
          sprint_order: index + 1,
          opening_backlog: openingBacklog,
          new_defects_found: newDefectsFound,
          defects_fixed: defectsFixed,
          closing_backlog: closingBacklog,
          net_change: netChange,
          backlog_change_pct: backlogChangePct,
          cumulative_new: cumulativeNew,
          cumulative_fixed: cumulativeFixed,
          fix_rate_pct: fixRatePct,
        });

        previousClosing = closingBacklog;
      });

      // Calculate summary metrics
      const totalSprints = progression.length;
      const firstSprint = progression[0];
      const lastSprint = progression[progression.length - 1];

      const firstSprintBacklog = firstSprint?.closing_backlog || 0;
      const lastSprintBacklog = lastSprint?.closing_backlog || 0;
      const overallBacklogChange = lastSprintBacklog - firstSprintBacklog;
      const overallBacklogChangePct = firstSprintBacklog > 0
        ? Math.round((overallBacklogChange / firstSprintBacklog) * 100 * 10) / 10
        : 0;

      // Determine backlog trend
      let backlogTrend: "reducing" | "growing" | "stable" = "stable";
      if (overallBacklogChangePct < -10) backlogTrend = "reducing";
      else if (overallBacklogChangePct > 10) backlogTrend = "growing";

      // Calculate consecutive patterns (from most recent sprint going backward)
      let consecutiveGrowth = 0;
      let consecutiveReduction = 0;
      for (let i = progression.length - 1; i >= 0; i--) {
        const sprintData = progression[i];
        if (!sprintData) break;
        if (sprintData.net_change > 0) {
          if (consecutiveReduction === 0) consecutiveGrowth++;
          else break;
        } else if (sprintData.net_change < 0) {
          if (consecutiveGrowth === 0) consecutiveReduction++;
          else break;
        } else {
          break; // stable sprint breaks the streak
        }
      }

      // Count sprints with insufficient capacity (fixed < new)
      const sprintsWithInsufficientCapacity = progression.filter(p => p.defects_fixed < p.new_defects_found).length;

      // Overall resolution rate = Average of per-sprint resolution rates
      // Each sprint: Fixed / (Opening Backlog + New Defects Found)
      // This gives a meaningful average showing typical sprint resolution capacity
      const totalNewAllSprints = cumulativeNew;
      const totalFixedAllSprints = cumulativeFixed;
      const overallFixRatePct = progression.length > 0
        ? Math.round(progression.reduce((sum, p) => sum + p.fix_rate_pct, 0) / progression.length)
        : 0;

      return {
        progression,
        total_sprints: totalSprints,
        first_sprint_backlog: firstSprintBacklog,
        last_sprint_backlog: lastSprintBacklog,
        overall_backlog_change: overallBacklogChange,
        overall_backlog_change_pct: overallBacklogChangePct,
        backlog_trend: backlogTrend,
        total_new_all_sprints: totalNewAllSprints,
        total_fixed_all_sprints: totalFixedAllSprints,
        overall_fix_rate_pct: overallFixRatePct,
        avg_fix_rate_per_sprint: overallFixRatePct,  // Same as overall since we now use average of per-sprint rates
        consecutive_growth_sprints: consecutiveGrowth,
        consecutive_reduction_sprints: consecutiveReduction,
        sprints_with_insufficient_capacity: sprintsWithInsufficientCapacity,
      };
    } finally {
      client.release();
    }
  }

  /**
   * Get defect allocation capacity from sprint_categorization table
   * This shows how much capacity was allocated to defects vs total sprint capacity
   */
  async getDefectAllocation(applicationName: string, numSprints: number = 6): Promise<DefectAllocationSummary> {
    await this.ensureConnection();
    const client = await this.pool.connect();

    try {
      const normalizedName = applicationName.toLowerCase().trim();

      // Query to get defect allocation (D-Defects category) per sprint
      // Joins actual_applications to get jira_team_name from application_name
      const query = `
        WITH app_info AS (
          SELECT jira_team_name
          FROM actual_applications
          WHERE LOWER(application_name) = $1
          LIMIT 1
        ),
        sprint_allocation AS (
          SELECT
            sc.sprint_name,
            -- Defect category allocation (category_code 'D' or description contains 'Defect')
            SUM(CASE WHEN sc.category_code = 'D' OR LOWER(sc.category_description) LIKE '%defect%'
                THEN COALESCE(sc.total_points, 0) ELSE 0 END)::numeric as defect_points_allocated,
            SUM(CASE WHEN sc.category_code = 'D' OR LOWER(sc.category_description) LIKE '%defect%'
                THEN COALESCE(sc.resolved_points, 0) ELSE 0 END)::numeric as defect_points_completed,
            SUM(CASE WHEN sc.category_code = 'D' OR LOWER(sc.category_description) LIKE '%defect%'
                THEN COALESCE(sc.story_count, 0) ELSE 0 END)::int as defect_story_count,
            -- Total sprint capacity (all categories)
            SUM(COALESCE(sc.total_points, 0))::numeric as total_sprint_points
          FROM sprint_categorization sc
          INNER JOIN app_info ai ON sc.jira_team_name = ai.jira_team_name
          GROUP BY sc.sprint_name
          ORDER BY sc.sprint_name DESC
          LIMIT $2
        )
        SELECT * FROM sprint_allocation ORDER BY sprint_name ASC
      `;

      const result = await client.query(query, [normalizedName, numSprints]);

      if (result.rows.length === 0) {
        return this.getEmptyDefectAllocation();
      }

      // Process the data to build allocation by sprint
      const allocationBySprint: DefectAllocationRow[] = [];
      let totalDefectPointsAllocated = 0;
      let totalDefectPointsCompleted = 0;
      let totalSprintPointsAll = 0;

      result.rows.forEach((row, index) => {
        const defectPointsAllocated = parseFloat(row.defect_points_allocated) || 0;
        const defectPointsCompleted = parseFloat(row.defect_points_completed) || 0;
        const defectStoryCount = parseInt(row.defect_story_count) || 0;
        const totalSprintPoints = parseFloat(row.total_sprint_points) || 0;

        const defectAllocationPct = totalSprintPoints > 0
          ? Math.round((defectPointsAllocated / totalSprintPoints) * 100 * 10) / 10
          : 0;
        const defectCompletionPct = defectPointsAllocated > 0
          ? Math.round((defectPointsCompleted / defectPointsAllocated) * 100)
          : 0;

        totalDefectPointsAllocated += defectPointsAllocated;
        totalDefectPointsCompleted += defectPointsCompleted;
        totalSprintPointsAll += totalSprintPoints;

        allocationBySprint.push({
          sprint_name: row.sprint_name,
          sprint_order: index + 1,
          defect_points_allocated: defectPointsAllocated,
          defect_points_completed: defectPointsCompleted,
          defect_story_count: defectStoryCount,
          total_sprint_points: totalSprintPoints,
          defect_allocation_pct: defectAllocationPct,
          defect_completion_pct: defectCompletionPct,
        });
      });

      // Calculate summary metrics
      const totalSprints = allocationBySprint.length;
      const avgDefectAllocationPct = totalSprintPointsAll > 0
        ? Math.round((totalDefectPointsAllocated / totalSprintPointsAll) * 100 * 10) / 10
        : 0;
      const avgDefectCompletionPct = totalDefectPointsAllocated > 0
        ? Math.round((totalDefectPointsCompleted / totalDefectPointsAllocated) * 100)
        : 0;

      // Count sprints with defect allocation
      const sprintsWithDefectAllocation = allocationBySprint.filter(a => a.defect_points_allocated > 0).length;
      const sprintsWithHighAllocation = allocationBySprint.filter(a => a.defect_allocation_pct >= 20).length;
      const sprintsWithLowCompletion = allocationBySprint.filter(a =>
        a.defect_points_allocated > 0 && a.defect_completion_pct < 70
      ).length;

      // Calculate allocation vs resolution gap
      const allocationVsResolutionGap = avgDefectAllocationPct - avgDefectCompletionPct;

      return {
        allocation_by_sprint: allocationBySprint,
        total_sprints: totalSprints,
        total_defect_points_allocated: totalDefectPointsAllocated,
        total_defect_points_completed: totalDefectPointsCompleted,
        total_sprint_points_all: totalSprintPointsAll,
        avg_defect_allocation_pct: avgDefectAllocationPct,
        avg_defect_completion_pct: avgDefectCompletionPct,
        sprints_with_defect_allocation: sprintsWithDefectAllocation,
        sprints_with_high_allocation: sprintsWithHighAllocation,
        sprints_with_low_completion: sprintsWithLowCompletion,
        allocation_vs_resolution_gap: allocationVsResolutionGap,
      };
    } finally {
      client.release();
    }
  }

  /**
   * Return empty defect allocation structure
   */
  private getEmptyDefectAllocation(): DefectAllocationSummary {
    return {
      allocation_by_sprint: [],
      total_sprints: 0,
      total_defect_points_allocated: 0,
      total_defect_points_completed: 0,
      total_sprint_points_all: 0,
      avg_defect_allocation_pct: 0,
      avg_defect_completion_pct: 0,
      sprints_with_defect_allocation: 0,
      sprints_with_high_allocation: 0,
      sprints_with_low_completion: 0,
      allocation_vs_resolution_gap: 0,
    };
  }

  /**
   * Return empty cross-sprint analysis structure
   */
  private getEmptyCrossSprintAnalysis(): CrossSprintDefectAnalysis {
    return {
      progression: [],
      total_sprints: 0,
      first_sprint_backlog: 0,
      last_sprint_backlog: 0,
      overall_backlog_change: 0,
      overall_backlog_change_pct: 0,
      backlog_trend: "stable",
      total_new_all_sprints: 0,
      total_fixed_all_sprints: 0,
      overall_fix_rate_pct: 0,
      avg_fix_rate_per_sprint: 0,
      consecutive_growth_sprints: 0,
      consecutive_reduction_sprints: 0,
      sprints_with_insufficient_capacity: 0,
    };
  }

  /**
   * Return empty full category allocation structure
   */
  private getEmptyFullCategoryAllocation(): FullCategoryAllocationSummary {
    return {
      categories_aggregated: [],
      categories_by_sprint: [],
      total_sprints: 0,
      total_points_all: 0,
      highest_allocation_category: "N/A",
      highest_allocation_pct: 0,
      lowest_allocation_category: "N/A",
      lowest_allocation_pct: 0,
      defect_allocation_pct: 0,
      defect_completion_pct: 0,
    };
  }

  /**
   * Get full category allocation from sprint_categorization table
   * Returns all 5 categories: F=Features, E=Enhancements, M=Maintenance, D=Defects, S=Security
   * This is used for scenario analysis to determine where to shift capacity from
   */
  async getFullCategoryAllocation(applicationName: string, numSprints: number = 6): Promise<FullCategoryAllocationSummary> {
    await this.ensureConnection();
    const client = await this.pool.connect();

    try {
      const normalizedName = applicationName.toLowerCase().trim();

      // Query to get ALL category allocations per sprint
      const query = `
        WITH app_info AS (
          SELECT jira_team_name
          FROM actual_applications
          WHERE LOWER(application_name) = $1
          LIMIT 1
        ),
        sprint_categories AS (
          SELECT
            sc.sprint_name,
            sc.category_code,
            sc.category_description,
            COALESCE(sc.total_points, 0)::numeric as total_points,
            COALESCE(sc.resolved_points, 0)::numeric as resolved_points,
            COALESCE(sc.story_count, 0)::int as story_count
          FROM sprint_categorization sc
          INNER JOIN app_info ai ON sc.jira_team_name = ai.jira_team_name
          WHERE sc.sprint_name IN (
            SELECT DISTINCT sprint_name
            FROM sprint_categorization sc2
            INNER JOIN app_info ai2 ON sc2.jira_team_name = ai2.jira_team_name
            ORDER BY sprint_name DESC
            LIMIT $2
          )
        ),
        sprint_totals AS (
          SELECT sprint_name, SUM(total_points) as sprint_total
          FROM sprint_categories
          GROUP BY sprint_name
        )
        SELECT
          sc.sprint_name,
          sc.category_code,
          sc.category_description,
          sc.total_points,
          sc.resolved_points,
          sc.story_count,
          st.sprint_total
        FROM sprint_categories sc
        JOIN sprint_totals st ON sc.sprint_name = st.sprint_name
        ORDER BY sc.sprint_name ASC, sc.total_points DESC
      `;

      const result = await client.query(query, [normalizedName, numSprints]);

      if (result.rows.length === 0) {
        return this.getEmptyFullCategoryAllocation();
      }

      // Build per-sprint breakdown
      const sprintMap = new Map<string, SprintCategoryBreakdown>();
      let sprintOrder = 0;

      for (const row of result.rows) {
        const sprintName = row.sprint_name;
        if (!sprintMap.has(sprintName)) {
          sprintOrder++;
          sprintMap.set(sprintName, {
            sprint_name: sprintName,
            sprint_order: sprintOrder,
            total_sprint_points: parseFloat(row.sprint_total) || 0,
            categories: [],
          });
        }

        const sprint = sprintMap.get(sprintName)!;
        const totalPoints = parseFloat(row.total_points) || 0;
        const resolvedPoints = parseFloat(row.resolved_points) || 0;
        const allocationPct = sprint.total_sprint_points > 0
          ? Math.round((totalPoints / sprint.total_sprint_points) * 100 * 10) / 10
          : 0;
        const completionPct = totalPoints > 0
          ? Math.round((resolvedPoints / totalPoints) * 100)
          : 0;

        sprint.categories.push({
          category_code: row.category_code,
          category_description: row.category_description,
          total_points: totalPoints,
          resolved_points: resolvedPoints,
          story_count: parseInt(row.story_count) || 0,
          allocation_pct: allocationPct,
          completion_pct: completionPct,
        });
      }

      const categoriesBySprint = Array.from(sprintMap.values());

      // Calculate aggregated totals across all sprints
      const categoryTotals = new Map<string, {
        code: string;
        description: string;
        total: number;
        resolved: number;
        stories: number;
      }>();
      let totalPointsAll = 0;

      for (const sprint of categoriesBySprint) {
        for (const cat of sprint.categories) {
          const key = cat.category_code;
          if (!categoryTotals.has(key)) {
            categoryTotals.set(key, {
              code: cat.category_code,
              description: cat.category_description,
              total: 0,
              resolved: 0,
              stories: 0,
            });
          }
          const existing = categoryTotals.get(key)!;
          existing.total += cat.total_points;
          existing.resolved += cat.resolved_points;
          existing.stories += cat.story_count;
          totalPointsAll += cat.total_points;
        }
      }

      // Build aggregated categories array
      const categoriesAggregated: CategoryAllocationRow[] = [];
      for (const [, val] of categoryTotals) {
        const allocationPct = totalPointsAll > 0
          ? Math.round((val.total / totalPointsAll) * 100 * 10) / 10
          : 0;
        const completionPct = val.total > 0
          ? Math.round((val.resolved / val.total) * 100)
          : 0;

        categoriesAggregated.push({
          category_code: val.code,
          category_description: val.description,
          total_points: val.total,
          resolved_points: val.resolved,
          story_count: val.stories,
          allocation_pct: allocationPct,
          completion_pct: completionPct,
        });
      }

      // Sort by allocation percentage descending
      categoriesAggregated.sort((a, b) => b.allocation_pct - a.allocation_pct);

      // Find highest and lowest allocation categories (excluding defects for "shift from" analysis)
      const nonDefectCategories = categoriesAggregated.filter(c =>
        c.category_code !== 'D' && !c.category_description.toLowerCase().includes('defect')
      );
      const defectCategory = categoriesAggregated.find(c =>
        c.category_code === 'D' || c.category_description.toLowerCase().includes('defect')
      );

      const highestCategory = nonDefectCategories.length > 0 ? nonDefectCategories[0] : categoriesAggregated[0];
      const lowestCategory = nonDefectCategories.length > 0
        ? nonDefectCategories[nonDefectCategories.length - 1]
        : categoriesAggregated[categoriesAggregated.length - 1];

      return {
        categories_aggregated: categoriesAggregated,
        categories_by_sprint: categoriesBySprint,
        total_sprints: categoriesBySprint.length,
        total_points_all: totalPointsAll,
        highest_allocation_category: highestCategory?.category_description || "N/A",
        highest_allocation_pct: highestCategory?.allocation_pct || 0,
        lowest_allocation_category: lowestCategory?.category_description || "N/A",
        lowest_allocation_pct: lowestCategory?.allocation_pct || 0,
        defect_allocation_pct: defectCategory?.allocation_pct || 0,
        defect_completion_pct: defectCategory?.completion_pct || 0,
      };
    } finally {
      client.release();
    }
  }

  /**
   * Get complete extended insights for LLM analysis
   * OPTIMIZED: Limits concurrent queries to prevent DB pool exhaustion
   */
  async getExtendedInsights(applicationName: string, numSprints: number = 6): Promise<ExtendedDefectInsights> {
    console.log(`[FunctionalDefectsMetricsClient] Fetching extended insights for: ${applicationName} (concurrency limited)`);

    const results = await allSettledWithConcurrency<any>([
      () => this.getDefectVelocity(applicationName, numSprints),
      () => this.getEnvironmentDistribution(applicationName),
      () => this.getSeverityTrend(applicationName, numSprints),
      () => this.getDefectAging(applicationName),
      () => this.getSprintComparison(applicationName),
      () => this.getResolutionRate(applicationName),
      () => this.getCrossSprintDefectAnalysis(applicationName, numSprints),
      () => this.getDefectAllocation(applicationName, numSprints),
      () => this.getFullCategoryAllocation(applicationName, numSprints),
    ], { concurrency: 3, operationName: 'extended-insights' });

    // Extract results with fallback to empty/default values
    const velocity = results[0]?.status === 'fulfilled' ? results[0].value : { qa_velocity: [], prod_velocity: [] };
    const environmentDistribution = results[1]?.status === 'fulfilled' ? results[1].value : { qa: [], prod: [] };
    const severityTrend = results[2]?.status === 'fulfilled' ? results[2].value : [];
    const aging = results[3]?.status === 'fulfilled' ? results[3].value : [];
    const sprintComparison = results[4]?.status === 'fulfilled' ? results[4].value : [];
    const resolutionRate = results[5]?.status === 'fulfilled' ? results[5].value : [];
    const crossSprintAnalysis = results[6]?.status === 'fulfilled' ? results[6].value : [];
    const defectAllocation = results[7]?.status === 'fulfilled' ? results[7].value : [];
    const fullCategoryAllocation = results[8]?.status === 'fulfilled' ? results[8].value : this.getEmptyFullCategoryAllocation();

    return {
      velocity,
      environmentDistribution,
      severityTrend,
      aging,
      sprintComparison,
      resolutionRate,
      crossSprintAnalysis,
      defectAllocation,
      fullCategoryAllocation,
    };
  }

  /**
   * Get complete functional defects metrics for LLM analysis
   * OPTIMIZED: Top-level concurrency limiting (4 operations)
   */
  async getFunctionalDefectsMetrics(applicationName: string, numSprints: number = 6): Promise<FunctionalDefectsMetricsResult> {
    console.log(`[FunctionalDefectsMetricsClient] Fetching complete metrics for: ${applicationName} (concurrency limited)`);
    const startTime = Date.now();

    try {
      // Fetch core metrics from JiraDefectsClient and extended insights with concurrency limit
      const results = await allSettledWithConcurrency<any>([
        () => this.jiraClient.getDefectData(applicationName, numSprints),
        () => this.jiraClient.getDefectTrendStacked(applicationName, numSprints),
        () => this.jiraClient.getDefectTrendQAProd(applicationName, numSprints),
        () => this.getExtendedInsights(applicationName, numSprints),
      ], { concurrency: 3, operationName: 'functional-defects-metrics' });

      // Extract results with fallback to empty values
      const defectData = results[0]?.status === 'fulfilled' ? results[0].value : { defectsByApplicationByType: [], sprintsList: [], currentOpenDefectCountBySeverity: [] };
      const stackedData = results[1]?.status === 'fulfilled' ? results[1].value : { defectsByApplicationSprintDateBySeverityType: [] };
      const qaProdData = results[2]?.status === 'fulfilled' ? results[2].value : { defectsByApplicationSprintDateByQAProdBySeverityType: [] };
      const extendedInsights = results[3]?.status === 'fulfilled' ? results[3].value : {
        velocity: { qa_velocity: [], prod_velocity: [] },
        environmentDistribution: { qa: [], prod: [] },
        severityTrend: [],
        aging: [],
        sprintComparison: [],
        resolutionRate: [],
        crossSprintAnalysis: [],
        defectAllocation: [],
        fullCategoryAllocation: this.getEmptyFullCategoryAllocation(),
      };

      const totalTime = Date.now() - startTime;
      console.log(`[FunctionalDefectsMetricsClient] Complete metrics fetched in ${totalTime}ms`);

      return {
        sprints: defectData.sprints,
        currentDefects: defectData.currentDefects,
        stackedData,
        qaProdData,
        extendedInsights,
        applicationName,
        sprintCount: numSprints,
        error: defectData.error,
      };
    } catch (err: any) {
      console.error("[FunctionalDefectsMetricsClient] Error fetching metrics:", err.message);
      return {
        sprints: [],
        currentDefects: null,
        stackedData: [],
        qaProdData: [],
        extendedInsights: {
          velocity: [],
          environmentDistribution: {
            qa_total: 0,
            prod_total: 0,
            qa_percent: 0,
            prod_percent: 0,
            qa_blocker_critical: 0,
            prod_blocker_critical: 0,
          },
          severityTrend: [],
          aging: {
            carried_over_count: 0,
            new_this_sprint_count: 0,
            carry_over_percent: 0,
            avg_sprint_age: 0,
          },
          sprintComparison: {
            current_sprint: "N/A",
            previous_sprint: "N/A",
            current_total: 0,
            previous_total: 0,
            change_count: 0,
            change_percent: 0,
            trend_direction: "stable",
          },
          resolutionRate: {
            total_fixed_last_3_sprints: 0,
            total_new_last_3_sprints: 0,
            avg_resolution_rate: 0,
            current_sprint_resolution_rate: 0,
          },
          crossSprintAnalysis: this.getEmptyCrossSprintAnalysis(),
          defectAllocation: this.getEmptyDefectAllocation(),
          fullCategoryAllocation: this.getEmptyFullCategoryAllocation(),
        },
        applicationName,
        sprintCount: numSprints,
        error: err.message,
      };
    }
  }

  /**
   * Close the database connection pool
   * ✅ FIX CRITICAL-2: Add cleanup method for graceful shutdown
   */
  async close(): Promise<void> {
    console.log("[FunctionalDefectsMetricsClient] Closing connection pool and JiraDefectsClient...");
    await this.pool.end();
    if (this.jiraClient) {
      await this.jiraClient.disconnect();
    }
    FunctionalDefectsMetricsClient.instance = null;
    console.log("[FunctionalDefectsMetricsClient] Connection pools closed");
  }
}

// Export singleton getter
export const getFunctionalDefectsMetricsClient = (): FunctionalDefectsMetricsClient => {
  return FunctionalDefectsMetricsClient.getInstance();
};
