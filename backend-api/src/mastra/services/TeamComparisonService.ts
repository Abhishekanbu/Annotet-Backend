/**
 * TeamComparisonService - Compare multiple teams' sprint performance
 *
 * Provides functionality to:
 * - Get top N performing teams
 * - Compare 2-3 teams side by side
 * - Generate comparison visualizations
 */

import { PostgresBaseClient } from "../databases/PostgresBaseClient";
import * as fs from "fs";
import * as path from "path";

// =============================================================================
// PROJECT MAPPING CACHE - for friendly name lookup fallback
// =============================================================================

interface ProjectMappingCache {
  mapping: Record<string, any>;
  jiraToFriendly: Map<string, string>;  // jira_team_name -> friendly name
  synonymToFriendly: Map<string, string>;  // synonym -> friendly name
  lastModTime: number;
}

let projectMappingCache: ProjectMappingCache | null = null;

// =============================================================================
// DIRECT TEAM NAME MAPPING - Bypass actual_applications for known teams
// Maps user-friendly names directly to jira_team_name in sprint_velocity_metrics
// Use this for teams where actual_applications mapping is incorrect/missing
// =============================================================================
const DIRECT_TEAM_NAME_MAP: Record<string, string> = {
  // ECMS team - directly maps to ECMS in sprint_velocity_metrics
  'ecms': 'ECMS',
  // Reading Clubs Online US - jira_team_name is DWUS
  'rco us': 'DWUS',
  'reading clubs online us': 'DWUS',
  // Reading Clubs Online CA - jira_team_name is RCOCA
  'rco ca': 'RCOCA',
  'reading clubs online ca': 'RCOCA',
  'rcoca': 'RCOCA',
  // Supply Chain - jira_team_name is SCHAIN
  'supply chain': 'SCHAIN',
  // CMDM - jira_team_name is CDI
  'cmdm': 'CDI',
  'schl cmdm': 'CDI',
  'customer mdm': 'CDI',
};

/**
 * Check if a team name has a direct mapping (bypasses actual_applications)
 * @param teamName - The user-provided team name
 * @returns The direct jira_team_name if found, null otherwise
 */
function getDirectTeamMapping(teamName: string): string | null {
  const normalized = teamName.toLowerCase().trim();
  return DIRECT_TEAM_NAME_MAP[normalized] || null;
}

/**
 * Convert a string to Title Case (capitalize first letter of each word)
 * Handles acronyms and common abbreviations intelligently
 */
export function toTitleCase(str: string): string {
  if (!str) return str;

  // Common acronyms that should stay uppercase
  const acronyms = new Set([
    // General tech acronyms
    'API', 'UI', 'UX', 'CRM', 'ERP', 'AWS', 'SQL', 'SDK', 'CI', 'CD', 'QA', 'MDM', 'IAM', 'SFTP', 'MQ',
    // Team/project specific acronyms
    'POS', 'RCO', 'ASO', 'TCB', 'CMDM', 'WMI', 'OTC', 'OTM', 'SFDC', 'EBS', 'NWRI',
    'ECMS', 'PMDM', 'DSE', 'DX', 'EA', 'SLE', 'BY', 'HF', 'MEN', 'RR', 'EPIC',
    'SCHAIN', 'WMS', 'AEM', 'SFCC', 'DWUS', 'RCOCA', 'HR', 'CPTK', 'ICS'
  ]);

  // Known compound names that should be expanded
  const expansions: Record<string, string> = {
    'DSEAUTO': 'DSE Automation',
    'DSEPE': 'DSE Performance Engineering',
    'FATPIPE': 'Fatpipe',
    'AEMCORP': 'AEM Corp',
    'MQSERIES': 'MQ Series',
    'MYDEMO': 'MyDemo',
    'MQSERIESMESSAGEBROKERICS': 'MQ Series',
    'DEMOBOOKFAIRSCPTK': 'Demo Bookfairs CPTK',
    'BFCCRM': 'BFCCRM',
  };

  // Check if entire string (normalized) is a known expansion
  const upperStr = str.toUpperCase().replace(/[\s_\-\/]+/g, '');
  if (expansions[upperStr]) {
    return expansions[upperStr];
  }

  return str
    .split(/[\s_\-\/]+/)  // Split on spaces, underscores, hyphens, slashes
    .map(word => {
      const upper = word.toUpperCase();
      // Keep acronyms uppercase
      if (acronyms.has(upper)) {
        return upper;
      }
      // Short words (2-3 chars) that look like acronyms should be uppercase
      if (word.length <= 3 && /^[a-zA-Z]+$/.test(word)) {
        return upper;
      }
      // Title case regular words
      return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    })
    .join(' ');
}

/**
 * Load project mapping and build lookup maps for friendly names
 */
function loadProjectMappingForFriendlyNames(): ProjectMappingCache {
  const mappingPath = path.join(__dirname, "../../data/projectMapping.json");

  try {
    const stats = fs.statSync(mappingPath);

    // Return cached if file unchanged
    if (projectMappingCache && stats.mtimeMs <= projectMappingCache.lastModTime) {
      return projectMappingCache;
    }

    const content = fs.readFileSync(mappingPath, "utf-8");
    const mapping = JSON.parse(content);

    // Build lookup maps
    const jiraToFriendly = new Map<string, string>();
    const synonymToFriendly = new Map<string, string>();

    for (const [friendlyName, entry] of Object.entries(mapping)) {
      const e = entry as any;

      // Map jira project keys to friendly name
      if (e.jira) {
        // Handle comma-separated jira keys (e.g., "SFDC,BFCCRM")
        const jiraKeys = e.jira.split(",").map((k: string) => k.trim().toLowerCase());
        for (const key of jiraKeys) {
          if (key) jiraToFriendly.set(key, friendlyName);
        }
      }

      // Map synonyms to friendly name
      if (Array.isArray(e.synonyms)) {
        for (const syn of e.synonyms) {
          synonymToFriendly.set(syn.toLowerCase(), friendlyName);
        }
      }

      // Also add the canonical name itself as a synonym
      synonymToFriendly.set(friendlyName.toLowerCase(), friendlyName);
    }

    projectMappingCache = {
      mapping,
      jiraToFriendly,
      synonymToFriendly,
      lastModTime: stats.mtimeMs,
    };

    console.log(`[TeamComparisonService] Loaded projectMapping with ${jiraToFriendly.size} jira mappings and ${synonymToFriendly.size} synonyms`);
    return projectMappingCache;
  } catch (error) {
    console.warn("[TeamComparisonService] Could not load projectMapping.json for friendly names:", error);
    // Return empty cache
    return {
      mapping: {},
      jiraToFriendly: new Map(),
      synonymToFriendly: new Map(),
      lastModTime: 0,
    };
  }
}

/**
 * Get friendly application name for a jira team name
 * Uses projectMapping.json as a fallback source
 * Avoids conflicts where multiple jira teams map to the same friendly name
 */
function getFriendlyName(jiraTeamName: string, dbApplicationName: string | null): string {
  // If database already has a different friendly name, use it
  if (dbApplicationName && dbApplicationName.toLowerCase() !== jiraTeamName.toLowerCase()) {
    console.log(`[getFriendlyName] Using DB name for ${jiraTeamName}: ${dbApplicationName}`);
    return toTitleCase(dbApplicationName);
  }

  // Try to find friendly name from projectMapping
  const cache = loadProjectMappingForFriendlyNames();
  const normalized = jiraTeamName.toLowerCase().trim();

  // Try jira key lookup first
  if (cache.jiraToFriendly.has(normalized)) {
    const friendly = cache.jiraToFriendly.get(normalized)!;
    const friendlyLower = friendly.toLowerCase();

    // Check for conflict: if the friendly name is ALSO a jira key for a DIFFERENT team,
    // don't use it (would create duplicates). E.g., BFCCRM maps to "sfdc", but "SFDC" is also a team.
    if (cache.jiraToFriendly.has(friendlyLower) && friendlyLower !== normalized) {
      console.log(`[getFriendlyName] Skipping '${friendly}' for ${jiraTeamName} - conflicts with another team's jira key`);
      return toTitleCase(jiraTeamName);
    }

    console.log(`[getFriendlyName] Found jira key mapping for ${jiraTeamName}: ${friendly}`);
    return toTitleCase(friendly);
  }

  // Try synonym lookup
  if (cache.synonymToFriendly.has(normalized)) {
    const friendly = cache.synonymToFriendly.get(normalized)!;
    const friendlyLower = friendly.toLowerCase();

    // Same conflict check for synonym lookup
    if (cache.jiraToFriendly.has(friendlyLower) && friendlyLower !== normalized) {
      console.log(`[getFriendlyName] Skipping '${friendly}' for ${jiraTeamName} - conflicts with another team's jira key`);
      return toTitleCase(jiraTeamName);
    }

    console.log(`[getFriendlyName] Found synonym mapping for ${jiraTeamName}: ${friendly}`);
    return toTitleCase(friendly);
  }

  // Fallback to what we have
  console.log(`[getFriendlyName] No mapping found for ${jiraTeamName}, using: ${dbApplicationName || jiraTeamName}`);
  return toTitleCase(dbApplicationName || jiraTeamName);
}

// =============================================================================
// TYPE DEFINITIONS
// =============================================================================

export interface TeamComparisonData {
  team_name: string;
  team_description: string;
  application_name: string;
  // Velocity metrics
  avg_velocity: number;
  velocity_std_dev: number;
  velocity_variance_pct: number;
  consistency_score: number;
  // Sprint data
  sprint_count: number;
  sprints: SprintData[];
  // Work distribution
  work_distribution: WorkDistribution;
  // Radar chart metrics
  radar_metrics: RadarMetrics;
  // Team type indicator
  is_kanban: boolean;  // true if team has no commitments (Kanban), false if Sprint-based
}

export interface SprintData {
  sprint_name: string;
  final_commitment: number;
  completed_work: number;
  completed_pct: number;
}

export interface WorkDistribution {
  feature_pct: number;
  enhancement_pct: number;
  maintenance_pct: number;
  defect_pct: number;
  security_pct: number;
  balance_score: number;
}

export interface RadarMetrics {
  consistency: number;
  velocity: number;
  accuracy: number;
  feature_focus: number;
  balance: number;
}

export interface TeamComparisonResult {
  teams: TeamComparisonData[];
  insights: ComparisonInsight[];
  summary: ComparisonSummary;
  generated_at: string;
}

export interface ComparisonInsight {
  type: 'positive' | 'warning' | 'neutral';
  title: string;
  description: string;
  team_highlight?: string;
}

export interface ComparisonSummary {
  most_consistent: string;
  least_consistent: string;
  highest_velocity: string;
  most_balanced: string;
  highest_feature_focus: string;
}

// =============================================================================
// SERVICE IMPLEMENTATION
// =============================================================================

export class TeamComparisonService extends PostgresBaseClient {
  private static instance: TeamComparisonService | null = null;

  constructor() {
    super({
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT),
      user: process.env.DATA_DB_USER || process.env.DB_USER,
      password: process.env.DATA_DB_PASSWORD || process.env.DB_PASSWORD,
      database: process.env.DB_NAME,
    });
  }

  static getInstance(): TeamComparisonService {
    if (!TeamComparisonService.instance) {
      TeamComparisonService.instance = new TeamComparisonService();
    }
    return TeamComparisonService.instance;
  }

  /**
   * Get top N teams by consistency score
   * Uses only the last 6 sprints per team for consistency calculation
   */
  async getTopTeams(limit: number = 3): Promise<TeamComparisonData[]> {
    await this.ensureConnection();
    const client = await this.pool.connect();

    try {
      console.log(`[TeamComparisonService] Fetching top ${limit} teams (last 6 sprints)...`);

      // Get teams with their velocity metrics calculated from LAST 6 SPRINTS only
      // Order by sprint end_date from sprints table to ensure consistent ordering across all teams
      const query = `
        WITH last_6_sprint_names AS (
          -- Get the 6 most recent unique sprint names globally
          SELECT sprint_name, MAX(end_date) as max_end_date, ROW_NUMBER() OVER (ORDER BY MAX(end_date) DESC) as recency_rank
          FROM sprints
          WHERE end_date IS NOT NULL
          GROUP BY sprint_name
          ORDER BY max_end_date DESC
          LIMIT 6
        ),
        -- Get raw sprint data for teams
        raw_team_data AS (
          SELECT
            svm.jira_team_name,
            svm.sprint_name,
            svm.completed_work,
            svm.completed_pct,
            svm.final_commitment,
            l6.recency_rank
          FROM sprint_velocity_metrics svm
          INNER JOIN last_6_sprint_names l6 ON svm.sprint_name = l6.sprint_name
        ),
        -- Only include teams with recent activity (at least one sprint in last 4 with work done)
        active_teams AS (
          SELECT DISTINCT jira_team_name
          FROM raw_team_data
          WHERE recency_rank <= 4
            AND (final_commitment > 0 OR completed_work > 0)
        ),
        -- Cross join active teams with all 6 sprints, then left join with actual data
        -- This ensures every team has exactly 6 sprint entries
        team_sprint_data AS (
          SELECT
            at.jira_team_name,
            l6.sprint_name,
            COALESCE(rtd.completed_work, 0) as completed_work,
            COALESCE(rtd.completed_pct, 0) as completed_pct,
            COALESCE(rtd.final_commitment, 0) as final_commitment,
            l6.recency_rank
          FROM active_teams at
          CROSS JOIN last_6_sprint_names l6
          LEFT JOIN raw_team_data rtd ON at.jira_team_name = rtd.jira_team_name AND l6.sprint_name = rtd.sprint_name
        ),
        team_metrics AS (
          SELECT
            tsd.jira_team_name,
            6 as sprint_count,  -- Always 6 sprints
            AVG(tsd.completed_work) as avg_velocity,
            STDDEV(tsd.completed_work) as velocity_std_dev,
            AVG(tsd.completed_pct) as avg_completed_pct,
            -- Track if this is a Kanban team (all final_commitment = 0)
            CASE WHEN SUM(tsd.final_commitment) = 0 THEN true ELSE false END as is_kanban
          FROM team_sprint_data tsd
          GROUP BY tsd.jira_team_name
        ),
        team_scores AS (
          SELECT
            tm.*,
            -- Consistency score: 100 - (coefficient of variation * 100)
            -- Lower variance = higher score
            CASE
              WHEN tm.avg_velocity > 0 THEN
                GREATEST(0, 100 - (COALESCE(tm.velocity_std_dev, 0) / tm.avg_velocity * 100))
              ELSE 50
            END as consistency_score
          FROM team_metrics tm
        ),
        app_names AS (
          SELECT DISTINCT ON (LOWER(jira_team_name)) jira_team_name, application_name, LOWER(jira_team_name) as lower_team_name
          FROM actual_applications
          ORDER BY LOWER(jira_team_name), application_name
        ),
        -- Get all jira_team_names to check for conflicts
        all_jira_teams AS (
          SELECT DISTINCT LOWER(jira_team_name) as lower_name FROM sprint_velocity_metrics WHERE final_commitment > 0 OR completed_work > 0
        )
        SELECT DISTINCT
          ts.*,
          -- Only use app name if it doesn't conflict with another team's jira_team_name
          CASE
            WHEN LOWER(an.application_name) IN (SELECT lower_name FROM all_jira_teams)
                 AND LOWER(an.application_name) != LOWER(ts.jira_team_name)
            THEN ts.jira_team_name
            ELSE COALESCE(an.application_name, ts.jira_team_name)
          END as application_name,
          COALESCE(jt.team_description, 'Engineering Team') as team_description
        FROM team_scores ts
        LEFT JOIN app_names an ON LOWER(ts.jira_team_name) = an.lower_team_name
        LEFT JOIN jira_teams jt ON LOWER(ts.jira_team_name) = LOWER(jt.team_name)
        ORDER BY ts.consistency_score DESC
        LIMIT $1
      `;

      const result = await client.query(query, [limit]);

      const teams: TeamComparisonData[] = [];

      for (const row of result.rows) {
        const teamData = await this.getTeamDetails(row.jira_team_name, row);
        if (teamData) {
          teams.push(teamData);
        }
      }

      console.log(`[TeamComparisonService] Found ${teams.length} top teams`);
      return teams;

    } finally {
      client.release();
    }
  }

  /**
   * Get ALL teams with sprint data (no limit) - used for dashboard views
   * Uses only the last 6 sprints per team for consistency calculation
   * Includes both Sprint teams and Kanban teams with velocity data
   */
  async getAllTeams(): Promise<TeamComparisonData[]> {
    await this.ensureConnection();
    const client = await this.pool.connect();

    try {
      console.log(`[TeamComparisonService] Fetching ALL teams (last 6 sprints)...`);

      // Get teams with velocity metrics calculated from LAST 6 SPRINTS only
      // Order by sprint end_date from sprints table to ensure consistent ordering across all teams
      const query = `
        WITH last_6_sprint_names AS (
          -- Get the 6 most recent unique sprint names globally
          SELECT sprint_name, MAX(end_date) as max_end_date, ROW_NUMBER() OVER (ORDER BY MAX(end_date) DESC) as recency_rank
          FROM sprints
          WHERE end_date IS NOT NULL
          GROUP BY sprint_name
          ORDER BY max_end_date DESC
          LIMIT 6
        ),
        -- Get raw sprint data for teams
        raw_team_data AS (
          SELECT
            svm.jira_team_name,
            svm.sprint_name,
            svm.completed_work,
            svm.completed_pct,
            svm.final_commitment,
            l6.recency_rank
          FROM sprint_velocity_metrics svm
          INNER JOIN last_6_sprint_names l6 ON svm.sprint_name = l6.sprint_name
        ),
        -- Only include teams with recent activity (at least one sprint in last 4 with work done)
        active_teams AS (
          SELECT DISTINCT jira_team_name
          FROM raw_team_data
          WHERE recency_rank <= 4
            AND (final_commitment > 0 OR completed_work > 0)
        ),
        -- Cross join active teams with all 6 sprints, then left join with actual data
        -- This ensures every team has exactly 6 sprint entries
        team_sprint_data AS (
          SELECT
            at.jira_team_name,
            l6.sprint_name,
            COALESCE(rtd.completed_work, 0) as completed_work,
            COALESCE(rtd.completed_pct, 0) as completed_pct,
            COALESCE(rtd.final_commitment, 0) as final_commitment,
            l6.recency_rank
          FROM active_teams at
          CROSS JOIN last_6_sprint_names l6
          LEFT JOIN raw_team_data rtd ON at.jira_team_name = rtd.jira_team_name AND l6.sprint_name = rtd.sprint_name
        ),
        team_metrics AS (
          SELECT
            tsd.jira_team_name,
            6 as sprint_count,  -- Always 6 sprints
            AVG(tsd.completed_work) as avg_velocity,
            STDDEV(tsd.completed_work) as velocity_std_dev,
            AVG(tsd.completed_pct) as avg_completed_pct,
            -- Track if this is a Kanban team (all final_commitment = 0)
            CASE WHEN SUM(tsd.final_commitment) = 0 THEN true ELSE false END as is_kanban
          FROM team_sprint_data tsd
          GROUP BY tsd.jira_team_name
        ),
        team_scores AS (
          SELECT
            tm.*,
            CASE
              WHEN tm.avg_velocity > 0 THEN
                GREATEST(0, 100 - (COALESCE(tm.velocity_std_dev, 0) / tm.avg_velocity * 100))
              ELSE 50
            END as consistency_score
          FROM team_metrics tm
        ),
        app_names AS (
          SELECT DISTINCT ON (LOWER(jira_team_name)) jira_team_name, application_name, LOWER(jira_team_name) as lower_team_name
          FROM actual_applications
          ORDER BY LOWER(jira_team_name), application_name
        ),
        -- Get all jira_team_names to check for conflicts
        all_jira_teams AS (
          SELECT DISTINCT LOWER(jira_team_name) as lower_name FROM sprint_velocity_metrics WHERE final_commitment > 0 OR completed_work > 0
        )
        SELECT DISTINCT
          ts.jira_team_name,
          ts.sprint_count,
          ts.avg_velocity,
          ts.velocity_std_dev,
          ts.avg_completed_pct,
          ts.consistency_score,
          -- Only use app name if it doesn't conflict with another team's jira_team_name
          CASE
            WHEN LOWER(an.application_name) IN (SELECT lower_name FROM all_jira_teams)
                 AND LOWER(an.application_name) != LOWER(ts.jira_team_name)
            THEN ts.jira_team_name
            ELSE COALESCE(an.application_name, ts.jira_team_name)
          END as application_name,
          COALESCE(jt.team_description, 'Engineering Team') as team_description
        FROM team_scores ts
        LEFT JOIN app_names an ON LOWER(ts.jira_team_name) = an.lower_team_name
        LEFT JOIN jira_teams jt ON LOWER(ts.jira_team_name) = LOWER(jt.team_name)
        ORDER BY ts.consistency_score DESC, ts.jira_team_name ASC
      `;

      const result = await client.query(query);

      const teams: TeamComparisonData[] = [];
      const workDistSummary: { direct: string[]; fallback: string[]; failed: string[] } = { direct: [], fallback: [], failed: [] };

      for (const row of result.rows) {
        const teamData = await this.getTeamDetails(row.jira_team_name, row, workDistSummary);
        if (teamData) {
          teams.push(teamData);
        }
      }

      // Consolidated summary log — visible even with terminal truncation
      console.log(`\n[TeamComparisonService] ===== WORK DISTRIBUTION SUMMARY =====`);
      console.log(`[TeamComparisonService] Total teams: ${teams.length}`);
      console.log(`[TeamComparisonService] Direct match (${workDistSummary.direct.length}): ${workDistSummary.direct.join(', ') || 'none'}`);
      console.log(`[TeamComparisonService] Fallback match (${workDistSummary.fallback.length}): ${workDistSummary.fallback.join(', ') || 'none'}`);
      console.log(`[TeamComparisonService] NO DATA / default 20% (${workDistSummary.failed.length}): ${workDistSummary.failed.join(', ') || 'none'}`);
      console.log(`[TeamComparisonService] =====================================\n`);

      console.log(`[TeamComparisonService] Found ${teams.length} sprint-based teams`);
      return teams;

    } finally {
      client.release();
    }
  }

  /**
   * Compare specific teams by name
   */
  async compareTeams(teamNames: string[]): Promise<TeamComparisonResult> {
    console.log(`[TeamComparisonService] Comparing teams: ${teamNames.join(', ')}`);

    const teams: TeamComparisonData[] = [];
    const teamsNotFound: string[] = [];

    for (const teamName of teamNames) {
      const teamData = await this.getTeamDataByName(teamName);
      if (teamData) {
        // Preserve user's original name as display name instead of DB-resolved name
        // e.g., user typed "bookfairs ca" → show "Bookfairs CA", not "AEM Corp"
        // Short words (≤3 chars) like "ca", "us", "rco" → uppercase (likely acronyms)
        // Longer words → title case
        teamData.application_name = teamName
          .split(/\s+/)
          .map(w => w.length <= 3 ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
          .join(' ');
        teams.push(teamData);
        console.log(`[TeamComparisonService] Found team: ${teamData.team_name} (display: ${teamData.application_name})`);
      } else {
        teamsNotFound.push(teamName);
        console.warn(`[TeamComparisonService] Team not found: ${teamName}`);
      }
    }

    if (teams.length === 0) {
      throw new Error(`No teams found matching: ${teamNames.join(', ')}. Please check that the team names exist in sprint_velocity_metrics table.`);
    }

    const insights = this.generateInsights(teams);
    const summary = this.generateSummary(teams);

    // Add warning about teams not found
    if (teamsNotFound.length > 0) {
      insights.unshift({
        type: 'warning',
        title: 'Teams Not Found',
        description: `The following teams were not found: ${teamsNotFound.join(', ')}. Only showing data for teams with sprint velocity data.`,
      });
    }

    return {
      teams,
      insights,
      summary,
      generated_at: new Date().toISOString(),
    };
  }

  /**
   * Build comparison result from already-fetched team data (avoids re-querying)
   * Use this when you already have TeamComparisonData[] from getAllTeams() or getTopTeams()
   */
  buildComparisonResult(teams: TeamComparisonData[]): TeamComparisonResult {
    console.log(`[TeamComparisonService] Building comparison result for ${teams.length} teams`);

    if (teams.length === 0) {
      throw new Error('No teams provided for comparison.');
    }

    const insights = this.generateInsights(teams);
    const summary = this.generateSummary(teams);

    return {
      teams,
      insights,
      summary,
      generated_at: new Date().toISOString(),
    };
  }

  /**
   * Get detailed team data by name (with fuzzy matching)
   * Supports both application_name and jira_team_name lookups
   */
  private async getTeamDataByName(teamName: string): Promise<TeamComparisonData | null> {
    await this.ensureConnection();
    const client = await this.pool.connect();

    try {
      const normalizedName = teamName.toLowerCase().trim();

      // FIRST: Check for direct team mapping (bypasses actual_applications)
      // This handles teams like ECMS that exist directly in sprint_velocity_metrics
      const directMapping = getDirectTeamMapping(teamName);
      if (directMapping) {
        console.log(`[TeamComparisonService] Using direct mapping: "${teamName}" -> "${directMapping}"`);
        // Query directly using the mapped jira_team_name
        const directQuery = `
          WITH team_metrics AS (
            SELECT
              svm.jira_team_name,
              COUNT(DISTINCT svm.sprint_name) as sprint_count,
              AVG(svm.completed_work) as avg_velocity,
              STDDEV(svm.completed_work) as velocity_std_dev,
              AVG(svm.completed_pct) as avg_completed_pct
            FROM sprint_velocity_metrics svm
            WHERE (svm.final_commitment > 0 OR svm.completed_work > 0)
              AND UPPER(svm.jira_team_name) = $1
            GROUP BY svm.jira_team_name
          )
          SELECT
            tm.*,
            tm.jira_team_name as application_name,
            'Engineering Team' as team_description,
            CASE
              WHEN tm.avg_velocity > 0 THEN
                GREATEST(0, 100 - (COALESCE(tm.velocity_std_dev, 0) / tm.avg_velocity * 100))
              ELSE 50
            END as consistency_score
          FROM team_metrics tm
          LIMIT 1
        `;
        const directResult = await client.query(directQuery, [directMapping]);
        if (directResult.rows.length > 0) {
          return await this.getTeamDetails(directResult.rows[0].jira_team_name, directResult.rows[0]);
        }
        console.warn(`[TeamComparisonService] Direct mapping found but no data for: ${directMapping}`);
      }

      // FALLBACK: Try to find jira_team_name from actual_applications using application_name
      // Then fall back to searching sprint_velocity_metrics directly by jira_team_name
      const query = `
        WITH resolved_team AS (
          -- First try to find team via actual_applications.application_name
          SELECT jira_team_name
          FROM actual_applications
          WHERE LOWER(application_name) LIKE $1
             OR LOWER(application_name) = $2
             OR LOWER(jira_team_name) LIKE $1
             OR LOWER(jira_team_name) = $2
          LIMIT 1
        ),
        team_metrics AS (
          SELECT
            svm.jira_team_name,
            COUNT(DISTINCT svm.sprint_name) as sprint_count,
            AVG(svm.completed_work) as avg_velocity,
            STDDEV(svm.completed_work) as velocity_std_dev,
            AVG(svm.completed_pct) as avg_completed_pct
          FROM sprint_velocity_metrics svm
          WHERE (svm.final_commitment > 0 OR svm.completed_work > 0)
            AND (
              svm.jira_team_name = (SELECT jira_team_name FROM resolved_team)
              OR (NOT EXISTS (SELECT 1 FROM resolved_team) AND (
                LOWER(svm.jira_team_name) LIKE $1
                OR LOWER(svm.jira_team_name) = $2
              ))
            )
          GROUP BY svm.jira_team_name
        ),
        app_names AS (
          SELECT DISTINCT ON (LOWER(jira_team_name)) jira_team_name, application_name, LOWER(jira_team_name) as lower_team_name
          FROM actual_applications
          ORDER BY LOWER(jira_team_name), application_name
        ),
        all_jira_teams AS (
          SELECT DISTINCT LOWER(jira_team_name) as lower_name FROM sprint_velocity_metrics WHERE final_commitment > 0 OR completed_work > 0
        )
        SELECT
          tm.*,
          -- Only use app name if it doesn't conflict with another team's jira_team_name
          CASE
            WHEN LOWER(an.application_name) IN (SELECT lower_name FROM all_jira_teams)
                 AND LOWER(an.application_name) != LOWER(tm.jira_team_name)
            THEN tm.jira_team_name
            ELSE COALESCE(an.application_name, tm.jira_team_name)
          END as application_name,
          COALESCE(jt.team_description, 'Engineering Team') as team_description,
          CASE
            WHEN tm.avg_velocity > 0 THEN
              GREATEST(0, 100 - (COALESCE(tm.velocity_std_dev, 0) / tm.avg_velocity * 100))
            ELSE 50
          END as consistency_score
        FROM team_metrics tm
        LEFT JOIN app_names an ON LOWER(tm.jira_team_name) = an.lower_team_name
        LEFT JOIN jira_teams jt ON LOWER(tm.jira_team_name) = LOWER(jt.team_name)
        LIMIT 1
      `;

      const result = await client.query(query, [`%${normalizedName}%`, normalizedName]);

      if (result.rows.length === 0) {
        console.warn(`[TeamComparisonService] No team found for: ${teamName}`);
        return null;
      }

      return await this.getTeamDetails(result.rows[0].jira_team_name, result.rows[0]);

    } finally {
      client.release();
    }
  }

  /**
   * Get full team details including sprints and work distribution
   */
  private async getTeamDetails(teamName: string, baseMetrics: any, workDistSummary?: { direct: string[]; fallback: string[]; failed: string[] }): Promise<TeamComparisonData | null> {
    await this.ensureConnection();
    const client = await this.pool.connect();

    try {
      // Get sprint data - MUST use the same global last 6 sprints filter
      // Get sprint data - always return all 6 sprints, fill with 0 where no data
      const sprintQuery = `
        WITH last_6_sprint_names AS (
          -- Get the 6 most recent unique sprint names globally
          SELECT sprint_name, MAX(end_date) as max_end_date
          FROM sprints
          WHERE end_date IS NOT NULL
          GROUP BY sprint_name
          ORDER BY max_end_date DESC
          LIMIT 6
        )
        SELECT
          l6.sprint_name,
          COALESCE(svm.final_commitment, 0)::numeric as final_commitment,
          COALESCE(svm.completed_work, 0)::numeric as completed_work,
          COALESCE(svm.completed_pct, 0)::numeric as completed_pct,
          l6.max_end_date
        FROM last_6_sprint_names l6
        LEFT JOIN sprint_velocity_metrics svm ON svm.sprint_name = l6.sprint_name AND svm.jira_team_name = $1
        ORDER BY l6.max_end_date ASC
      `;

      const sprintResult = await client.query(sprintQuery, [teamName]);
      const sprints: SprintData[] = sprintResult.rows.map(row => ({
        sprint_name: row.sprint_name,
        final_commitment: parseFloat(row.final_commitment),
        completed_work: parseFloat(row.completed_work),
        completed_pct: parseFloat(row.completed_pct),
      })); // Already ordered oldest to newest

      // Get work distribution — try direct match first, then fallback via actual_applications mapping
      const workDistQuery = `
        SELECT
          category_code,
          category_description,
          SUM(COALESCE(total_points, 0))::numeric as total_points,
          SUM(COALESCE(resolved_points, 0))::numeric as resolved_points,
          SUM(COALESCE(story_count, 0))::numeric as story_count
        FROM sprint_categorization
        WHERE LOWER(jira_team_name) = LOWER($1)
        GROUP BY category_code, category_description
      `;

      let workResult = await client.query(workDistQuery, [teamName]);

      // Fallback: If no match via sprint_velocity_metrics team name, try resolving through actual_applications
      // sprint_categorization may use actual_applications.jira_team_name which can differ from sprint_velocity_metrics.jira_team_name
      if (workResult.rows.length === 0) {
        console.warn(`[TeamComparisonService] ⚠️ No work distribution for "${teamName}" via direct match, trying actual_applications fallback...`);
        const fallbackQuery = `
          SELECT
            sc.category_code,
            sc.category_description,
            SUM(COALESCE(sc.total_points, 0))::numeric as total_points,
            SUM(COALESCE(sc.resolved_points, 0))::numeric as resolved_points,
            SUM(COALESCE(sc.story_count, 0))::numeric as story_count
          FROM sprint_categorization sc
          WHERE LOWER(sc.jira_team_name) IN (
            SELECT DISTINCT LOWER(aa.jira_team_name)
            FROM actual_applications aa
            WHERE LOWER(aa.application_name) = LOWER($1)
               OR LOWER(aa.jira_team_name) LIKE $2
          )
          GROUP BY sc.category_code, sc.category_description
        `;
        workResult = await client.query(fallbackQuery, [teamName, `%${teamName.toLowerCase()}%`]);
        if (workResult.rows.length > 0) {
          console.log(`[TeamComparisonService] ✅ Found work distribution via actual_applications fallback for "${teamName}" (${workResult.rows.length} categories)`);
          workDistSummary?.fallback.push(teamName);
        } else {
          // Debug: show what's available in sprint_categorization for this team
          const debugQuery = `SELECT DISTINCT jira_team_name FROM sprint_categorization WHERE LOWER(jira_team_name) LIKE $1 LIMIT 5`;
          const debugResult = await client.query(debugQuery, [`%${teamName.toLowerCase().split(' ')[0]}%`]);
          console.warn(`[TeamComparisonService] ❌ No work distribution found for "${teamName}" even with fallback.${debugResult.rows.length > 0 ? ` Possible matches in sprint_categorization: ${debugResult.rows.map((r: any) => r.jira_team_name).join(', ')}` : ' No similar names in sprint_categorization.'}`);
          workDistSummary?.failed.push(teamName);
        }
      } else {
        workDistSummary?.direct.push(teamName);
      }
      const workDist = this.calculateWorkDistribution(workResult.rows, teamName);

      // Calculate radar metrics
      const radarMetrics = this.calculateRadarMetrics(baseMetrics, workDist);

      const avgVelocity = parseFloat(baseMetrics.avg_velocity) || 0;
      const stdDev = parseFloat(baseMetrics.velocity_std_dev) || 0;
      const variancePct = avgVelocity > 0 ? (stdDev / avgVelocity) * 100 : 0;

      // Use getFriendlyName to look up friendly name from projectMapping if DB doesn't have it
      const friendlyName = getFriendlyName(teamName, baseMetrics.application_name);

      // Determine if team is Kanban (no commitments - all final_commitment = 0)
      const isKanban = sprints.every(s => s.final_commitment === 0);

      return {
        team_name: teamName,
        team_description: baseMetrics.team_description || 'Engineering Team',
        application_name: friendlyName,
        avg_velocity: avgVelocity,
        velocity_std_dev: stdDev,
        velocity_variance_pct: variancePct,
        consistency_score: parseFloat(baseMetrics.consistency_score) || 50,
        sprint_count: parseInt(baseMetrics.sprint_count) || sprints.length,
        sprints,
        work_distribution: workDist,
        radar_metrics: radarMetrics,
        is_kanban: isKanban,
      };

    } finally {
      client.release();
    }
  }

  /**
   * Calculate work distribution percentages
   */
  private calculateWorkDistribution(rows: any[], teamNameForDebug?: string): WorkDistribution {
    let featurePoints = 0;
    let enhancementPoints = 0;
    let maintenancePoints = 0;
    let defectPoints = 0;
    let securityPoints = 0;
    let total = 0;

    // Fallback priority: total_points → resolved_points → story_count
    const totalPointsSum = rows.reduce((sum, r) => sum + (parseFloat(r.total_points) || 0), 0);
    const resolvedPointsSum = rows.reduce((sum, r) => sum + (parseFloat(r.resolved_points) || 0), 0);
    const storyCountSum = rows.reduce((sum, r) => sum + (parseFloat(r.story_count) || 0), 0);

    let weightField: 'total_points' | 'resolved_points' | 'story_count' = 'total_points';
    if (totalPointsSum === 0 && resolvedPointsSum > 0) {
      weightField = 'resolved_points';
    } else if (totalPointsSum === 0 && resolvedPointsSum === 0 && storyCountSum > 0) {
      weightField = 'story_count';
    }

    if (weightField !== 'total_points' && teamNameForDebug) {
      console.log(`[TeamComparisonService] ℹ️ "${teamNameForDebug}": total_points=0, using ${weightField} (${weightField === 'resolved_points' ? resolvedPointsSum : storyCountSum}) instead`);
    }

    for (const row of rows) {
      const points = parseFloat(row[weightField]) || 0;
      const code = (row.category_code || '').toUpperCase();
      const desc = (row.category_description || '').toLowerCase();

      total += points;

      // Match by code or description
      // DB codes: F=Feature/Functionality, E=Enhancements, U=Upgrade/Maintenance, D=Defect Fix, Q=Quality/Security/Vulnerability
      if (code === 'F' || desc.includes('feature') || desc.includes('functionality') || desc.includes('story') || desc.includes('new')) {
        featurePoints += points;
      } else if (code === 'E' || desc.includes('enhancement') || desc.includes('improve')) {
        enhancementPoints += points;
      } else if (code === 'U' || code === 'M' || desc.includes('upgrade') || desc.includes('maintenance') || desc.includes('task') || desc.includes('tech debt')) {
        maintenancePoints += points;
      } else if (code === 'D' || desc.includes('defect') || desc.includes('bug') || desc.includes('fix')) {
        defectPoints += points;
      } else if (code === 'S' || code === 'Q' || desc.includes('security') || desc.includes('quality') || desc.includes('vulnerability')) {
        securityPoints += points;
      } else {
        // Unknown category - distribute to maintenance as catch-all
        maintenancePoints += points;
      }
    }

    if (total === 0) {
      if (teamNameForDebug) {
        console.warn(`[TeamComparisonService] ⚠️ "${teamNameForDebug}": total=0 (rows=${rows.length}, totalPoints=${totalPointsSum}, resolvedPoints=${resolvedPointsSum}, storyCount=${storyCountSum}) → using default 20% distribution. Raw: ${JSON.stringify(rows.slice(0, 3))}`);
      }
      return {
        feature_pct: 20,
        enhancement_pct: 20,
        maintenance_pct: 20,
        defect_pct: 20,
        security_pct: 20,
        balance_score: 50,
      };
    }

    const feature_pct = (featurePoints / total) * 100;
    const enhancement_pct = (enhancementPoints / total) * 100;
    const maintenance_pct = (maintenancePoints / total) * 100;
    const defect_pct = (defectPoints / total) * 100;
    const security_pct = (securityPoints / total) * 100;

    // Balance score: How evenly distributed is the work? (higher = more balanced)
    const values = [feature_pct, enhancement_pct, maintenance_pct, defect_pct, security_pct];
    const avgPct = 20; // Ideal even distribution
    const variance = values.reduce((sum, v) => sum + Math.pow(v - avgPct, 2), 0) / values.length;
    const balance_score = Math.max(0, 100 - variance);

    return {
      feature_pct: Math.round(feature_pct),
      enhancement_pct: Math.round(enhancement_pct),
      maintenance_pct: Math.round(maintenance_pct),
      defect_pct: Math.round(defect_pct),
      security_pct: Math.round(security_pct),
      balance_score: Math.round(balance_score),
    };
  }

  /**
   * Calculate radar chart metrics
   */
  private calculateRadarMetrics(baseMetrics: any, workDist: WorkDistribution): RadarMetrics {
    const consistency = parseFloat(baseMetrics.consistency_score) || 50;
    const avgCompletedPct = parseFloat(baseMetrics.avg_completed_pct) || 50;

    // Normalize velocity to 0-100 scale (assuming max velocity of ~300)
    const avgVelocity = parseFloat(baseMetrics.avg_velocity) || 0;
    const velocityNormalized = Math.min(100, (avgVelocity / 250) * 100);

    return {
      consistency: Math.round(consistency),
      velocity: Math.round(velocityNormalized),
      accuracy: Math.round(avgCompletedPct),
      feature_focus: Math.round(workDist.feature_pct + workDist.enhancement_pct),
      balance: Math.round(workDist.balance_score),
    };
  }

  /**
   * Generate insights from team comparison
   */
  private generateInsights(teams: TeamComparisonData[]): ComparisonInsight[] {
    const insights: ComparisonInsight[] = [];

    if (teams.length < 2) return insights;

    // Sort by consistency
    const byConsistency = [...teams].sort((a, b) => b.consistency_score - a.consistency_score);
    const leader = byConsistency[0]!;
    const laggard = byConsistency[byConsistency.length - 1]!;

    // Key finding insight
    const consistencyGap = leader.consistency_score - laggard.consistency_score;
    const leaderDisplayName = leader.application_name || leader.team_name;
    const laggardDisplayName = laggard.application_name || laggard.team_name;
    insights.push({
      type: 'positive',
      title: 'Key Finding',
      description: `${leaderDisplayName} leads with ${leader.consistency_score.toFixed(1)} consistency score (±${leader.velocity_variance_pct.toFixed(1)}% variance). ${laggardDisplayName} shows ${consistencyGap > 30 ? 'significant' : 'moderate'} volatility (±${laggard.velocity_variance_pct.toFixed(1)}%) with a ${consistencyGap.toFixed(1)}-point gap from the top performer.`,
      team_highlight: leaderDisplayName,
    });

    // Work distribution insight
    const mostBalanced = [...teams].sort((a, b) => b.work_distribution.balance_score - a.work_distribution.balance_score)[0]!;
    const mostBalancedDisplayName = mostBalanced.application_name || mostBalanced.team_name;
    insights.push({
      type: 'neutral',
      title: 'Work Distribution',
      description: `${mostBalancedDisplayName} has the most balanced work distribution (${mostBalanced.work_distribution.balance_score}% balance score) across feature, enhancement, maintenance, and defect work.`,
      team_highlight: mostBalancedDisplayName,
    });

    return insights;
  }

  /**
   * Generate summary from team comparison
   */
  private generateSummary(teams: TeamComparisonData[]): ComparisonSummary {
    const byConsistency = [...teams].sort((a, b) => b.consistency_score - a.consistency_score);
    const byVelocity = [...teams].sort((a, b) => b.avg_velocity - a.avg_velocity);
    const byBalance = [...teams].sort((a, b) => b.work_distribution.balance_score - a.work_distribution.balance_score);
    const byFeatureFocus = [...teams].sort((a, b) =>
      (b.work_distribution.feature_pct + b.work_distribution.enhancement_pct) -
      (a.work_distribution.feature_pct + a.work_distribution.enhancement_pct)
    );

    return {
      most_consistent: byConsistency[0]?.application_name || byConsistency[0]?.team_name || 'N/A',
      least_consistent: byConsistency[byConsistency.length - 1]?.application_name || byConsistency[byConsistency.length - 1]?.team_name || 'N/A',
      highest_velocity: byVelocity[0]?.application_name || byVelocity[0]?.team_name || 'N/A',
      most_balanced: byBalance[0]?.application_name || byBalance[0]?.team_name || 'N/A',
      highest_feature_focus: byFeatureFocus[0]?.application_name || byFeatureFocus[0]?.team_name || 'N/A',
    };
  }

  /**
   * Close the database connection pool
   */
  async close(): Promise<void> {
    console.log("[TeamComparisonService] Closing connection pool...");
    await this.pool.end();
    TeamComparisonService.instance = null;
    console.log("[TeamComparisonService] Connection pool closed");
  }
}

// Export singleton getter
export const getTeamComparisonService = (): TeamComparisonService => {
  return TeamComparisonService.getInstance();
};
