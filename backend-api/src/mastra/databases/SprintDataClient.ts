/**
 * SprintDataClient - Direct DB queries for Sprint/Jira metrics
 *
 * Fetches sprint velocity metrics, team info, and work distribution
 * from sprint_velocity_metrics, jira_teams, and actual_applications tables.
 */

import { PostgresBaseClient } from "./PostgresBaseClient";

// Interface for velocity trend data (last 6 sprints)
export interface VelocityTrendRow {
  sprint_name: string;
  final_commitment: number;
  completed_work: number;
  velocity_change_pct: number;
  completed_pct: number;
  start_date?: string;  // from public.sprints (YYYY-MM-DD) — may be absent for old sprints
  end_date?: string;    // from public.sprints (YYYY-MM-DD) — may be absent for old sprints
}

// Interface for work categorization
export interface WorkCategoryRow {
  category_code: string;
  category_description: string;
  story_count: number;
  total_points: number;
  resolved_points: number;
}

// Interface for team info
export interface TeamInfo {
  team_name: string;
  team_description: string;
  application_name: string;
}

// Interface for team ranking
export interface TeamRanking {
  rank: number;
  total_teams: number;
  avg_velocity: number;
  velocity_vs_last_sprint: number;
}

// Main sprint data result interface
export interface SprintDataResult {
  teamInfo: TeamInfo | null;
  currentSprint: {
    sprint_name: string;
    final_commitment: number;
    completed_work: number;
    completed_pct: number;
    velocity_change_pct: number;
  } | null;
  velocityTrend: VelocityTrendRow[];
  workCategories: WorkCategoryRow[];           // Current sprint categories
  allSprintsCategories: WorkCategoryRow[];     // Aggregated across ALL sprints
  categoriesBySprint: Map<string, WorkCategoryRow[]>; // Per-sprint breakdown
  ranking: TeamRanking | null;
  error?: string;
}

export class SprintDataClient extends PostgresBaseClient {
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
   * Get Jira team name for a given application
   * Tries multiple matching strategies for better fuzzy matching
   */
  private async getTeamForApplication(applicationName: string): Promise<TeamInfo | null> {
    await this.ensureConnection();
    const client = await this.pool.connect();

    try {
      // Normalize application name for matching
      const normalizedName = applicationName.toLowerCase().trim();

      // Strategy 1: Exact match
      const exactQuery = `
        SELECT
          aa.application_name,
          aa.jira_team_name as team_name,
          aa.jira_team_name as team_description
        FROM actual_applications aa
        LEFT JOIN jira_teams jt ON aa.jira_team_name = jt.team_name
        WHERE LOWER(aa.application_name) = $1
        LIMIT 1
      `;

      const exactResult = await client.query(exactQuery, [normalizedName]);

      if (exactResult.rows.length > 0) {
        const row = exactResult.rows[0];
        return {
          team_name: row.team_name,
          team_description: row.team_description || "Unknown Team",
          application_name: row.application_name,
        };
      }

      // Strategy 2: Partial match (LIKE)
      const partialQuery = `
        SELECT
          aa.application_name,
          aa.jira_team_name as team_name,
          aa.jira_team_name as team_description
        FROM actual_applications aa
        LEFT JOIN jira_teams jt ON aa.jira_team_name = jt.team_name
        WHERE LOWER(aa.application_name) LIKE $1
        LIMIT 1
      `;
      const partialResult = await client.query(partialQuery, [`%${normalizedName}%`]);

      if (partialResult.rows.length > 0) {
        const row = partialResult.rows[0];
        return {
          team_name: row.team_name,
          team_description: row.team_description || "Unknown Team",
          application_name: row.application_name,
        };
      }

      // Strategy 3: Try removing common prefixes like "schl " and retry
      const withoutPrefix = normalizedName.replace(/^(schl\s+|demo\s+)/i, '');
      if (withoutPrefix !== normalizedName) {
        const prefixRemovedQuery = `
          SELECT
            aa.application_name,
            aa.jira_team_name as team_name,
            aa.jira_team_name as team_description
          FROM actual_applications aa
          LEFT JOIN jira_teams jt ON aa.jira_team_name = jt.team_name
          WHERE LOWER(aa.application_name) LIKE $1 OR LOWER(aa.application_name) = $2
          LIMIT 1
        `;
        const prefixResult = await client.query(prefixRemovedQuery, [`%${withoutPrefix}%`, withoutPrefix]);

        if (prefixResult.rows.length > 0) {
          const row = prefixResult.rows[0];
          return {
            team_name: row.team_name,
            team_description: row.team_description || "Unknown Team",
            application_name: row.application_name,
          };
        }
      }

      return null;
    } finally {
      client.release();
    }
  }

  /**
   * Get velocity trend for a team (last 12 sprints)
   */
  private async getVelocityTrend(teamName: string, numSprints: number = 12): Promise<VelocityTrendRow[]> {
    await this.ensureConnection();
    const client = await this.pool.connect();

    try {
      const query = `
        SELECT
          sv.sprint_name,
          COALESCE(sv.final_commitment, 0)::numeric as final_commitment,
          COALESCE(sv.completed_work, 0)::numeric as completed_work,
          COALESCE(sv.velocity_change_pct, 0)::numeric as velocity_change_pct,
          COALESCE(sv.completed_pct, 0)::numeric as completed_pct,
          NULL::text AS start_date,
          s.end_date::text AS end_date
        FROM sprint_velocity_metrics sv
        LEFT JOIN public.sprints s
          ON sv.jira_team_name = s.jira_team_name AND sv.sprint_name = s.sprint_name
        WHERE sv.jira_team_name = $1
        ORDER BY sv.velocity_id DESC
        LIMIT $2
      `;

      const result = await client.query(query, [teamName, numSprints]);

      return result.rows.map((row) => ({
        sprint_name: row.sprint_name,
        final_commitment: parseFloat(row.final_commitment),
        completed_work: parseFloat(row.completed_work),
        velocity_change_pct: parseFloat(row.velocity_change_pct),
        completed_pct: parseFloat(row.completed_pct),
        start_date: row.start_date || undefined,
        end_date: row.end_date || undefined,
      }));
    } finally {
      client.release();
    }
  }

  /**
   * Get work categorization for a specific sprint
   */
  private async getWorkCategories(teamName: string, sprintName: string): Promise<WorkCategoryRow[]> {
    await this.ensureConnection();
    const client = await this.pool.connect();

    try {
      const query = `
        SELECT
          category_code,
          category_description,
          COALESCE(story_count, 0) as story_count,
          COALESCE(total_points, 0)::numeric as total_points,
          COALESCE(resolved_points, 0)::numeric as resolved_points
        FROM sprint_categorization
        WHERE jira_team_name = $1 AND sprint_name = $2
        ORDER BY total_points DESC
      `;

      const result = await client.query(query, [teamName, sprintName]);

      return result.rows.map((row) => ({
        category_code: row.category_code,
        category_description: row.category_description,
        story_count: parseInt(row.story_count),
        total_points: parseFloat(row.total_points),
        resolved_points: parseFloat(row.resolved_points),
      }));
    } finally {
      client.release();
    }
  }

  /**
   * Get aggregated work categorization across ALL sprints for a team
   * This provides a holistic view of work distribution patterns
   */
  private async getAllSprintsWorkCategories(teamName: string): Promise<WorkCategoryRow[]> {
    await this.ensureConnection();
    const client = await this.pool.connect();

    try {
      const query = `
        SELECT
          category_code,
          category_description,
          SUM(COALESCE(story_count, 0)) as story_count,
          SUM(COALESCE(total_points, 0))::numeric as total_points,
          SUM(COALESCE(resolved_points, 0))::numeric as resolved_points
        FROM sprint_categorization
        WHERE jira_team_name = $1
        GROUP BY category_code, category_description
        ORDER BY total_points DESC
      `;

      const result = await client.query(query, [teamName]);

      return result.rows.map((row) => ({
        category_code: row.category_code,
        category_description: row.category_description,
        story_count: parseInt(row.story_count),
        total_points: parseFloat(row.total_points),
        resolved_points: parseFloat(row.resolved_points),
      }));
    } finally {
      client.release();
    }
  }

  /**
   * Get work categories per sprint for trend analysis
   */
  private async getWorkCategoriesBySprint(teamName: string): Promise<Map<string, WorkCategoryRow[]>> {
    await this.ensureConnection();
    const client = await this.pool.connect();

    try {
      const query = `
        SELECT
          sprint_name,
          category_code,
          category_description,
          COALESCE(story_count, 0) as story_count,
          COALESCE(total_points, 0)::numeric as total_points,
          COALESCE(resolved_points, 0)::numeric as resolved_points
        FROM sprint_categorization
        WHERE jira_team_name = $1
        ORDER BY sprint_name, total_points DESC
      `;

      const result = await client.query(query, [teamName]);

      const sprintCategories = new Map<string, WorkCategoryRow[]>();

      for (const row of result.rows) {
        const sprintName = row.sprint_name;
        if (!sprintCategories.has(sprintName)) {
          sprintCategories.set(sprintName, []);
        }
        sprintCategories.get(sprintName)!.push({
          category_code: row.category_code,
          category_description: row.category_description,
          story_count: parseInt(row.story_count),
          total_points: parseFloat(row.total_points),
          resolved_points: parseFloat(row.resolved_points),
        });
      }

      return sprintCategories;
    } finally {
      client.release();
    }
  }

  /**
   * Get team ranking compared to all teams based on avg completion percentage
   *
   * NOTE: Ranking by completion % (not raw velocity) because:
   * 1. Fair comparison - measures delivery reliability, not team size
   * 2. A team completing 95% of 20 pts ranks higher than 60% of 100 pts
   * 3. Encourages realistic sprint planning and accurate estimation
   * 4. Size-agnostic - small and large teams compete on equal footing
   */
  private async getTeamRanking(teamName: string, currentVelocity: number): Promise<TeamRanking | null> {
    await this.ensureConnection();
    const client = await this.pool.connect();

    try {
      // Get all teams' average completion percentage for comparison
      const query = `
        WITH team_completion AS (
          SELECT
            jira_team_name,
            AVG(completed_pct) as avg_completion_pct,
            AVG(completed_work) as avg_velocity
          FROM sprint_velocity_metrics
          WHERE final_commitment > 0
          GROUP BY jira_team_name
        ),
        ranked_teams AS (
          SELECT
            jira_team_name,
            avg_completion_pct,
            avg_velocity,
            RANK() OVER (ORDER BY avg_completion_pct DESC) as rank,
            COUNT(*) OVER () as total_teams
          FROM team_completion
        )
        SELECT rank, total_teams, avg_velocity, avg_completion_pct
        FROM ranked_teams
        WHERE jira_team_name = $1
      `;

      const result = await client.query(query, [teamName]);

      if (result.rows.length === 0) {
        return null;
      }

      const row = result.rows[0];
      return {
        rank: parseInt(row.rank),
        total_teams: parseInt(row.total_teams),
        avg_velocity: parseFloat(row.avg_velocity),
        velocity_vs_last_sprint: currentVelocity,
      };
    } finally {
      client.release();
    }
  }

  /**
   * Get complete sprint data for an application
   */
  async getSprintData(applicationName: string): Promise<SprintDataResult> {
    try {
      console.log(`[SprintDataClient] Fetching sprint data for: ${applicationName}`);

      // Step 1: Get team info for this application
      const teamInfo = await this.getTeamForApplication(applicationName);

      if (!teamInfo) {
        console.warn(`[SprintDataClient] No team mapping found for: ${applicationName}`);
        return {
          teamInfo: null,
          currentSprint: null,
          velocityTrend: [],
          workCategories: [],
          allSprintsCategories: [],
          categoriesBySprint: new Map(),
          ranking: null,
          error: `No Jira team mapping found for application: ${applicationName}`,
        };
      }

      console.log(`[SprintDataClient] Found team: ${teamInfo.team_name} (${teamInfo.team_description})`);

      // Step 2: Get velocity trend (last 6 sprints)
      const velocityTrend = await this.getVelocityTrend(teamInfo.team_name, 6);

      if (velocityTrend.length === 0) {
        console.warn(`[SprintDataClient] No velocity data found for team: ${teamInfo.team_name}`);
        return {
          teamInfo,
          currentSprint: null,
          velocityTrend: [],
          workCategories: [],
          allSprintsCategories: [],
          categoriesBySprint: new Map(),
          ranking: null,
          error: `No sprint velocity data found for team: ${teamInfo.team_name}`,
        };
      }

      // Current sprint is the most recent one (first in the sorted results)
      const currentSprintData = velocityTrend[0];
      const currentSprint = currentSprintData
        ? {
            sprint_name: currentSprintData.sprint_name,
            final_commitment: currentSprintData.final_commitment,
            completed_work: currentSprintData.completed_work,
            completed_pct: currentSprintData.completed_pct,
            velocity_change_pct: currentSprintData.velocity_change_pct,
          }
        : null;

      // Step 3: Get work categories for current sprint
      const workCategories = currentSprint
        ? await this.getWorkCategories(teamInfo.team_name, currentSprint.sprint_name)
        : [];

      // Step 4: Get ALL sprints aggregated categories (for holistic view)
      const allSprintsCategories = await this.getAllSprintsWorkCategories(teamInfo.team_name);

      // Step 5: Get per-sprint category breakdown (for trend analysis)
      const categoriesBySprint = await this.getWorkCategoriesBySprint(teamInfo.team_name);

      // Step 6: Get team ranking
      const currentVelocity = currentSprint?.completed_work ?? 0;
      const ranking = await this.getTeamRanking(teamInfo.team_name, currentVelocity);

      console.log(
        `[SprintDataClient] Sprint data retrieved: ${velocityTrend.length} sprints, ${workCategories.length} current categories, ${allSprintsCategories.length} total category types, rank: ${ranking?.rank || 'NA'}/${ranking?.total_teams || 'NA'}`
      );

      return {
        teamInfo,
        currentSprint,
        velocityTrend: velocityTrend.reverse(), // Reverse to show oldest to newest (for graph)
        workCategories,
        allSprintsCategories,
        categoriesBySprint,
        ranking,
      };
    } catch (err: any) {
      console.error("[SprintDataClient] Error fetching sprint data:", err.message);
      return {
        teamInfo: null,
        currentSprint: null,
        velocityTrend: [],
        workCategories: [],
        allSprintsCategories: [],
        categoriesBySprint: new Map(),
        ranking: null,
        error: err.message,
      };
    }
  }

  /**
   * Close the database connection pool
   * ✅ FIX CRITICAL-2: Add cleanup method for graceful shutdown
   */
  async close(): Promise<void> {
    console.log("[SprintDataClient] Closing connection pool...");
    await this.pool.end();
    console.log("[SprintDataClient] Connection pool closed");
  }
}
