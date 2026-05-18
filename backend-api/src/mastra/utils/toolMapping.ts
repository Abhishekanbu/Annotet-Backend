/**
 * Tool Mapping Utilities for Pattern-Based Bypass Optimization
 *
 * Enables skipping LLM calls (classifier + tool selection) when regex patterns
 * can reliably determine the correct tool.
 *
 * Architecture:
 * - REUSES existing caching layer functions (NO new classifiers)
 * - Uses extractMetadataFromQuestion() from semantic-similarity.ts
 * - Uses detectMetricCategory() from intentKeywords.ts
 *
 * Target: 50% of queries bypassed, latency reduced from 4-8s to <2s
 *
 * Pattern bypass is always enabled (no feature flag needed)
 */

import { extractMetadataFromQuestion, extractProjectNamesFromText } from './semantic-similarity';
import { detectMetricCategory, detectCacheDomain } from './intentKeywords';

// ============================================================================
// TYPES
// ============================================================================

/**
 * Pre-built tool parameters for bypass execution
 * Each MCP tool has different required parameters - schemas verified from schema.py
 */
export interface ToolCallParams {
  toolName: string;
  params: Record<string, unknown>;
}

export interface BypassDecision {
  canBypass: boolean;
  reason: string;
  category?: string;
  projects?: string[];
  tools?: string[];
  time_period?: string;
  domain?: string;
  toolParams?: ToolCallParams;  // Pre-built tool parameters for direct execution
}

export interface BypassMetrics {
  bypass_count: number;
  llm_count: number;
  bypass_latency_total_ms: number;
  llm_latency_total_ms: number;
  last_reset: number;
}

// ============================================================================
// CATEGORY → TOOL MAPPING
// ============================================================================

/**
 * Categories that support pattern-based bypass
 * These have 1:1 mapping to a single MCP tool with simple schemas.
 *
 * jira_data / servicenow_data use "virtual" tool names prefixed with
 * "directdb_" – they never reach the MCP layer; steps.ts intercepts them
 * and routes directly to the local Postgres clients.
 */
export const BYPASSABLE_CATEGORIES = [
  'performance',        // Datadog SQL Agent - schema: query, project_id
  'functional',         // Jira SQL Agent - schema: query, project_id, mode
  'quality',            // SonarQube SQL Agent - schema: query, project_id, mode
  'snyk',               // Snyk SQL Agent - schema: query, project_id
  'sprintdata',         // Jira Sprint SQL Agent - schema: query, project_id, mode="sprint"
  'jira_data',          // Direct Postgres — jira_issues / jira_projects / jira_users / jira_teams
  'servicenow_data',    // Direct Postgres — incidents / change_requests / cmdb_items / snow_users
  'dynatrace',          // Dynatrace logs and metrics - schema: service_name, log_level/metric_name, limit
  'datadog',            // DataDog logs - schema: service_name, log_level, environment, error_type, limit
  'silverfort_data',    // Silverfort alerts and auth logs - schema: table_type, severity, status, auth_status, etc.
  'itam_data',          // ITAM assets and CIs - schema: table_type, asset_type, status, environment, etc.
  'jira_tickets',       // Jira tickets - schema: project_key, status, priority, assignee, etc.
] as const;

export type BypassableCategory = typeof BYPASSABLE_CATEGORIES[number];

/**
 * Map category to MCP tool name.
 * Only single-tool categories are bypassable.
 * NOTE: Tool names have 'demo_' prefix from MCP server.
 *
 * jira_data / servicenow_data use "directdb_" virtual tool names —
 * they are intercepted in steps.ts before the MCP layer is reached.
 */
const CATEGORY_TO_TOOL: Record<BypassableCategory, string> = {
  performance:      'demo_datadog_query_datadog_natural_language',
  functional:       'demo_jira_jira_query_natural_language',
  quality:          'demo_sonar_query_sonarqube_natural_language',
  snyk:             'demo_snyk_query_snyk_natural_language',
  sprintdata:       'demo_jira_jira_query_natural_language',
  jira_data:        'directdb_jira_data',
  servicenow_data:  'directdb_servicenow_data',
  dynatrace:        'demo_dynatrace_query_dynatrace_logs',
  datadog:          'demo_datadog_query_datadog_data',
  silverfort_data:  'demo_silverfort_data_query_silverfort_data',
  itam_data:        'demo_itam_query_itam_data',
  jira_tickets:     'demo_jira_tickets_query_jira_tickets',
};

/**
 * Map category to intent string (what would be returned by LLM)
 * Used to inject into bypass result
 */
const CATEGORY_TO_INTENT: Record<BypassableCategory, string> = {
  performance:     'performance',
  functional:      'functional, bug, defect, jira',
  quality:         'code quality, sonar',
  snyk:            'snyk, dependency vulnerability',
  sprintdata:      'sprint, velocity, agile, sprint data',
  jira_data:       'jira issues, jira projects, jira users, jira teams, jira comments',
  servicenow_data: 'servicenow incidents, change requests, cmdb, snow users',
  dynatrace:       'dynatrace, logs, metrics, infrastructure monitoring',
  datadog:         'datadog, logs, apm, monitoring, observability',
  silverfort_data: 'silverfort alerts, silverfort auth logs, authentication, failed login, mfa, risk score',
  itam_data:       'itam, assets, laptops, switches, configuration items, ci, infrastructure',
  jira_tickets:    'jira tickets, open tickets, high priority, ticket status, sprint tickets',
};

/**
 * Get MCP tool(s) for a category
 * @param category - Metric category from detectMetricCategory()
 * @returns Array of tool names (single element for bypassable categories)
 */
export function getToolsForCategory(category: string): string[] {
  if (isBypassableCategory(category)) {
    return [CATEGORY_TO_TOOL[category as BypassableCategory]];
  }
  return [];
}

/**
 * Get intent string for a category
 * @param category - Metric category
 * @returns Intent string to inject into bypass result
 */
export function getIntentForCategory(category: string): string {
  if (isBypassableCategory(category)) {
    return CATEGORY_TO_INTENT[category as BypassableCategory];
  }
  return category;
}

/**
 * Check if category is bypassable (1:1 tool mapping)
 */
export function isBypassableCategory(category: string): category is BypassableCategory {
  return BYPASSABLE_CATEGORIES.includes(category as BypassableCategory);
}

/**
 * Detect SonarQube mode based on query keywords
 * Rules from schema.py:337-365
 *
 * Mode determines which columns are returned:
 * - default (14 cols): ALL metrics - for general/comparison queries
 * - issues (7 cols): bugs, code_smells, ncloc, sqale_index, etc.
 * - ratings (10 cols): 3 ratings, coverage, duplication
 * - vulnerabilities (12 cols): severity counts
 */
export function detectSonarMode(query: string): 'issues' | 'vulnerabilities' | 'ratings' | 'default' {
  const q = query.toLowerCase();

  // Issues mode: bugs, code smells, technical debt
  // Note: \b only at start to allow word continuations (e.g., "bugs" matches "bug")
  if (/\b(bug|bugs|code\s*smell|code\s*smells|technical\s*debt|blocker|smells?)\b/i.test(q)) {
    return 'issues';
  }

  // Ratings mode: quality ratings, grades, coverage
  if (/\b(ratings?|grades?|security\s*grade|quality\s*gate|coverage|duplicat)/i.test(q)) {
    return 'ratings';
  }

  // Vulnerabilities mode: security vulnerabilities
  // Note: Use "vulnerabilit" prefix to match both "vulnerability" and "vulnerabilities"
  if (/\b(vulnerabilit|security\s*issue|security\s*vulnerabilit|hotspot|critical\s*issue)/i.test(q)) {
    return 'vulnerabilities';
  }

  // Default mode: "code quality", general questions, comparisons
  // Returns all 14 columns - best for general/comparison queries
  return 'default';
}

/**
 * Detect Jira mode based on query keywords
 * Schema: NaturalLanguageJiraQueryInput (schema.py:371-471)
 *
 * Mode determines data returned:
 * - jira (14 cols): bug counts by severity, environment, aging
 * - sprint (10 cols): velocity, story points, team performance
 */
export function detectJiraMode(query: string): 'jira' | 'sprint' {
  const q = query.toLowerCase();

  // Sprint mode: explicit sprint/agile keywords
  if (/\b(sprint|velocity|story\s*points?|burndown|burn\s*down|agile|scrum|iteration|carried\s*over|sprint\s*data)\b/i.test(q)) {
    return 'sprint';
  }
  // "backlog" in sprint context (not bug/defect context) = sprint
  if (/\bbacklog\b/i.test(q) && !/\b(bugs?|defects?|issues?|tickets?)\b/i.test(q)) {
    return 'sprint';
  }

  // Default: jira mode for bugs/defects
  return 'jira';
}

/**
 * Detect Qualys vulnerability tool mode based on query keywords
 * Modes from qualys_deepdive.md:
 * - snapshot (DEFAULT): severity breakdown, open/fixed counts, SLA compliance
 * - instances: per-server risk scoring, top offenders
 * - trends: time series, remediation progress, forecast
 */
export function detectQualysVulnMode(query: string): 'snapshot' | 'instances' | 'trends' {
  const q = query.toLowerCase();

  // Instances mode: worst servers, top offenders, riskiest, risk score, patch first
  if (/\b(worst\s*server|top\s*offend|riskiest|risk\s*score|patch\s*first|most\s*vulnerable\s*instance|which\s*server)/i.test(q)) {
    return 'instances';
  }

  // Trends mode: trend, over time, discovered, patched, forecast, predict, cumulative, net open, growth
  if (/\b(trend|over\s*time|discover|patched|forecast|predict|cumulative|net\s*open|growth|getting\s*(better|worse)|remediation\s*progress)/i.test(q)) {
    return 'trends';
  }

  // Default: snapshot
  return 'snapshot';
}

/**
 * Detect Qualys infrastructure tool mode based on query keywords
 * Modes from qualys_deepdive.md:
 * - assets (DEFAULT): inventory by server type and location
 * - footprint: hosting distribution with percentages
 * - supportability: OS lifecycle / end-of-life analysis
 */
export function detectQualysInfraMode(query: string): 'assets' | 'footprint' | 'supportability' {
  const q = query.toLowerCase();

  // Footprint mode: footprint, hosting distribution, % of assets, cloud percentage, pie chart
  if (/\b(footprint|hosting\s*distribut|%\s*of\s*assets|percentage\s*of\s*assets|cloud\s*percentage|pie\s*chart|onprem\s*vs|aws\s*split)/i.test(q)) {
    return 'footprint';
  }

  // Supportability mode: end of life, eol, os support, supportability, unsupported, out of support
  if (/\b(end.of.life|eol|os\s*support|supportability|unsupported|out\s*of\s*support)\b/i.test(q)) {
    return 'supportability';
  }

  // Default: assets
  return 'assets';
}

/**
 * Extract Qualys filter parameters from query text
 * Extracts server_types, severities, hosting_locations, sources based on keyword matching
 * Values match the exact allowed values from qualys_deepdive.md
 */
export function extractQualysFilters(query: string): {
  server_types?: string[];
  severities?: string[];
  hosting_locations?: string[];
  sources?: string[];
  vulnerability_types?: string[];
  aging?: string;
} {
  const q = query.toLowerCase();
  const filters: {
    server_types?: string[];
    severities?: string[];
    hosting_locations?: string[];
    sources?: string[];
    vulnerability_types?: string[];
    aging?: string;
  } = {};

  // server_types extraction
  const serverTypeMap: Record<string, string> = {
    'windows server': 'Windows Server',
    'windows': 'Windows Server',
    'linux server': 'Linux Server',
    'linux': 'Linux Server',
    'aix': 'AIX Server',
    'esx server': 'ESX Server',
    'esx': 'ESX Server',
    'esxi': 'ESX Server',
    'vcenter': 'VMware vCenter Server Object',
    'vmware': 'VMware vCenter Server Object',
    'ms sql': 'Windows - MS SQL',
    'mssql': 'Windows - MS SQL',
    'router': 'IP Router',
    'switch': 'IP Switch',
    'firewall': 'IP Firewall',
    'network gear': 'Network Gear',
    'network': 'Network Gear',
    'application': 'Application',
    'hadoop': 'Hadoop',
    'appliance': 'Appliance',
    'wap': 'WAP',
  };
  const matchedServers: string[] = [];
  for (const [keyword, value] of Object.entries(serverTypeMap)) {
    if (q.includes(keyword)) matchedServers.push(value);
  }
  if (matchedServers.length > 0) filters.server_types = matchedServers;

  // severities extraction
  const severityMap: Record<string, string> = {
    'critical': 'Critical',
    'high': 'High',
    'medium': 'Medium',
    'low': 'Low',
  };
  const matchedSeverities: string[] = [];
  for (const [keyword, value] of Object.entries(severityMap)) {
    if (new RegExp(`\\b${keyword}\\b`, 'i').test(q)) matchedSeverities.push(value);
  }
  if (matchedSeverities.length > 0) filters.severities = matchedSeverities;

  // hosting_locations extraction
  const locationMap: Record<string, string> = {
    'on-prem': 'OnPrem',
    'onprem': 'OnPrem',
    'on prem': 'OnPrem',
    'on premise': 'OnPrem',
    'aws': 'AWS',
    'amazon': 'AWS',
    'oracle cloud': 'Oracle',
    'oracle': 'Oracle',
    'ashburn': 'Ashburn',
    'equinix': 'Ashburn',
    'invia': 'InVia',
    'in-via': 'InVia',
  };
  const matchedLocations: string[] = [];
  for (const [keyword, value] of Object.entries(locationMap)) {
    if (q.includes(keyword)) {
      if (!matchedLocations.includes(value)) matchedLocations.push(value);
    }
  }
  if (matchedLocations.length > 0) filters.hosting_locations = matchedLocations;

  // sources extraction
  const sourceMap: Record<string, string> = {
    'vmdr': 'QUALYS_VMDR',
    'qualys_vmdr': 'QUALYS_VMDR',
    'was': 'QUALYS_WAS',
    'web app scan': 'QUALYS_WAS',
    'qualys_was': 'QUALYS_WAS',
    'wiz': 'WIZ',
  };
  const matchedSources: string[] = [];
  for (const [keyword, value] of Object.entries(sourceMap)) {
    if (q.includes(keyword)) {
      if (!matchedSources.includes(value)) matchedSources.push(value);
    }
  }
  if (matchedSources.length > 0) filters.sources = matchedSources;

  // vulnerability_types extraction (snapshot only)
  // Check non-os FIRST since "non-os" contains "os" substring
  if (/\b(non[-\s]?os|app\s*vuln|package\s*cve|library\s*vuln)/i.test(q)) {
    filters.vulnerability_types = ['non-os'];
  } else if (/\b(os\s*patch|os\s*vuln|os\s*type|os\s*level|os\s*only|os\s*breakdown|os\s*categor|os\s*vulnerabilit|operating\s*system)\b/i.test(q)
    || /\bfor\s+os\b/i.test(q)) {
    filters.vulnerability_types = ['os'];
  }

  // aging extraction (snapshot only)
  // "last 90 days" = within 90 days (recent), NOT "older than 90" — check first
  if (/\b(last\s*90\s*days?|within\s*90\s*days?|past\s*90\s*days?|in\s*(the\s*)?last\s*90)\b/i.test(q)
    && !/\b(over|older|beyond|exceed|greater|more\s*than)\b/i.test(q)) {
    filters.aging = '0-60';
  } else if (/\b(over\s*90|90\s*\+|older\s*than\s*90|>\s*90|beyond\s*90|exceed\s*90)\b/i.test(q)) {
    filters.aging = '90+';
  } else if (/\b(60[-–]\s*90|between\s*60\s*and\s*90|last\s*60[-–]\s*90)\b/i.test(q)) {
    filters.aging = '60-90';
  } else if (/\b(under\s*60|less\s*than\s*60|0[-–]\s*60|last\s*60\s*days?|within\s*60|past\s*60\s*days?)\b/i.test(q)) {
    filters.aging = '0-60';
  }

  return filters;
}

/**
 * Categories that are org-wide (no project_id required).
 * Queries like "show open incidents" or "list jira projects" don't reference
 * a specific application, so we skip the project-extraction check.
 */
const PROJECT_OPTIONAL_CATEGORIES: readonly string[] = ['jira_data', 'servicenow_data'];

/**
 * Build tool-specific parameters based on category
 * Each MCP tool has different required parameters - schemas verified from schema.py
 *
 * EXACT SCHEMAS FROM MCP SERVER (schema.py):
 *
 * Datadog (NaturalLanguageDatadogQueryInput):
 *   - query: str (REQUIRED)
 *   - project_id: Optional[str] = None
 *   - fromEpochTime: Optional[int] = None (auto: 90 days ago)
 *   - toEpochTime: Optional[int] = None (auto: now)
 *
 * Snyk (NaturalLanguageSnykQueryInput):
 *   - query: str (REQUIRED)
 *   - project_id: Optional[str] = None
 *
 * SonarQube (SonarNaturalLanguageInput):
 *   - query: str (REQUIRED)
 *   - project_id: Optional[str] = None
 *   - mode: Literal["issues","vulnerabilities","ratings","default"] = "default"
 *
 * Jira (NaturalLanguageJiraQueryInput):
 *   - query: str (REQUIRED)
 *   - project_id: Optional[str] = None
 *   - mode: Literal["jira", "sprint"] = "jira"
 */
export function buildToolParams(
  category: BypassableCategory,
  projectName: string,
  query: string
): ToolCallParams {
  const toolName = CATEGORY_TO_TOOL[category];

  switch (category) {
    case 'performance':
      // Datadog: query (required) + project_id (optional)
      // Schema: NaturalLanguageDatadogQueryInput (schema.py:124-221)
      return {
        toolName,
        params: {
          query: query,           // REQUIRED - user's verbatim question
          project_id: projectName, // Optional - fuzzy matched on server
          // fromEpochTime/toEpochTime auto-default to 90 days
        }
      };

    case 'snyk':
      // Snyk: query (required) + project_id (optional)
      // Schema: NaturalLanguageSnykQueryInput (schema.py:227-281)
      return {
        toolName,
        params: {
          query: query,           // REQUIRED - user's verbatim question
          project_id: projectName, // Optional - fuzzy matched on server
        }
      };

    case 'quality':
      // SonarQube: query (required) + project_id (optional) + mode (optional but CRITICAL)
      // Schema: SonarNaturalLanguageInput (schema.py:287-368)
      const mode = detectSonarMode(query);
      return {
        toolName,
        params: {
          query: query,           // REQUIRED - user's verbatim question
          project_id: projectName, // Optional - fuzzy matched on server
          mode: mode,             // CRITICAL - determines data columns returned
        }
      };

    case 'functional': {
      // Jira SQL Agent: query (required) + project_id (optional) + mode (required)
      // Schema: NaturalLanguageJiraQueryInput (schema.py:371-471)
      const jiraMode = detectJiraMode(query);
      return {
        toolName,
        params: {
          query: query,             // REQUIRED - user's verbatim question
          project_id: projectName,  // OPTIONAL - fuzzy matched on server
          mode: jiraMode,           // REQUIRED - "jira" or "sprint" (lowercase!)
        }
      };
    }

    case 'sprintdata': {
      // Jira Sprint: Always mode="sprint"
      // Schema: NaturalLanguageJiraQueryInput (schema.py:371-471)
      return {
        toolName,
        params: {
          query: query,             // REQUIRED - user's verbatim question
          project_id: projectName,  // OPTIONAL - fuzzy matched on server
          mode: 'sprint',           // ALWAYS sprint mode (lowercase!)
        }
      };
    }

    case 'jira_data': {
      // Direct Postgres — no MCP call.  steps.ts intercepts this tool name.
      // Pass the verbatim query so the client can parse intent on its own.
      return {
        toolName,  // 'directdb_jira_data'
        params: {
          query: query,
          project_id: projectName,  // May be empty for org-wide queries
        }
      };
    }

    case 'servicenow_data': {
      // Direct Postgres — no MCP call.  steps.ts intercepts this tool name.
      return {
        toolName,  // 'directdb_servicenow_data'
        params: {
          query: query,
          project_id: projectName,  // May be empty for org-wide queries
        }
      };
    }

    default:
      // TypeScript exhaustive check
      const _exhaustiveCheck: never = category;
      throw new Error(`Unknown bypassable category: ${_exhaustiveCheck}`);
  }
}

// ============================================================================
// BLOCKING PATTERN DETECTION (Fall back to LLM)
// ============================================================================

/**
 * Detect multi-intent queries (need LLM for decomposition)
 * Examples: "bugs AND performance", "vulnerabilities also latency"
 */
export function hasMultiIntent(query: string): boolean {
  const lowerQuery = query.toLowerCase();

  // Multi-intent connectors followed by intent keywords
  const multiIntentPatterns = [
    // "also/plus/as well as" + intent keyword = strong multi-intent signal
    // NOTE: "and" removed — too many false positives within single intents
    // ("critical AND high vulns", "latency AND error rate" are single-intent)
    /\b(also|plus|as well as)\b.*\b(bug|perf|vuln|latency|coverage|sprint|incident)/i,
    // Intent keyword on BOTH sides of connector = definitive multi-intent
    /\b(bug|perf|vuln|latency|coverage|sprint|incident).*\b(and|also|plus|as well as)\b.*\b(bug|perf|vuln|latency|coverage|sprint|incident)/i,
  ];

  return multiIntentPatterns.some(pattern => pattern.test(lowerQuery));
}

/**
 * Detect comparison keywords (need LLM for multi-project synthesis)
 * Examples: "compare CMDM vs SFDC", "difference between"
 */
export function hasComparisonKeywords(query: string): boolean {
  const comparisonPatterns = [
    /\b(compare|vs\.?|versus|difference|between)\b/i,
    /\b(ranking|leaderboard|top\s+\d+|best|worst)\s+(team|project|app)/i,
  ];

  return comparisonPatterns.some(pattern => pattern.test(query));
}

/**
 * Detect vague followup queries (need history context)
 * Examples: "what about", "and SFDC?", "same for"
 *
 * NOTE: Short queries WITH clear intent keywords (bug, performance, etc.) are NOT vague.
 * Only flag as vague if query lacks actionable context.
 */
export function isVagueFollowup(query: string): boolean {
  const trimmed = query.trim();
  const lowerTrimmed = trimmed.toLowerCase();

  // Very short queries without clear intent keywords are likely followups
  // But if they contain metric keywords, they're valid (e.g., "bugs for CMDM" = 13 chars)
  const hasIntentKeyword = /\b(bug|bugs|perf|latency|vulnerab|vuln|vulns|snyk|sonar|qualys|datadog|jira|quality|defect|issue|coverage|sprint|incident|outage|uptime|p95|p99|cve|patch|server|asset|footprint|remediation)/i.test(lowerTrimmed);

  // If query has intent keyword, allow shorter queries (down to 10 chars)
  // Otherwise, require at least 20 chars for context
  const minLength = hasIntentKeyword ? 10 : 20;
  if (trimmed.length < minLength) return true;

  const vaguePatterns = [
    /^(what|how)\s+about\b/i,
    /^and\s+\w+\s*\??$/i,           // "and CMDM?"
    /^(same|similar)\s+(for|with)\b/i,
    /^for\s+\w+\s*\??$/i,           // "for SFDC?"
    /^(show|get)\s+(me\s+)?the\s+same\b/i,
    /^(it|they)\b/i,                // True pronoun references always need context
    /^(this|that)\s*\??$/i,         // "this?" or "that?" are vague, but "this month's..." is not
  ];

  return vaguePatterns.some(pattern => pattern.test(trimmed));
}

/**
 * Detect complex analytical questions (need LLM reasoning)
 * Examples: "how does X compare", "why is", "when should"
 *
 * @param query - User query text
 * @param category - Optional category for context-aware checks (currently unused,
 *   kept for future category-specific bypass exemptions).
 */
export function isComplexQuestion(query: string, category?: string): boolean {
  const complexPatterns: RegExp[] = [
    /^why\b/i,                                    // All "why" questions need LLM reasoning
    /^how\s+(does|should|would|could)\b/i,         // "how does/should/would/could" are analytical (but "how is X?" and "how many" are factual lookups)
    /\bexplain\b/i,
    /\banalyze\b/i,
  ];

  // "trend" keywords indicate analytical questions requiring LLM reasoning
  complexPatterns.push(/\b(trend|trending|over time|historically)\b/i);

  return complexPatterns.some(pattern => pattern.test(query));
}

// ============================================================================
// MAIN BYPASS DECISION FUNCTION
// ============================================================================

/**
 * Determine if a query can bypass LLM classification and tool selection
 *
 * REUSES existing caching layer functions:
 * - extractMetadataFromQuestion() for project extraction
 * - detectMetricCategory() for category detection
 *
 * @param query - User query text
 * @param enabled - Feature flag (default: true)
 * @param projectMappingPath - Optional path to projectMapping.json
 * @returns BypassDecision with canBypass flag and metadata
 */
export async function canBypassWithPattern(
  query: string,
  enabled: boolean = true,
  projectMappingPath?: string
): Promise<BypassDecision> {
  const startTime = Date.now();
  const queryPreview = query.length > 60 ? `${query.substring(0, 60)}...` : query;

  // Feature flag check
  if (!enabled) {
    console.log(`=> [BYPASS] Disabled by feature flag | Query: "${queryPreview}"`);
    return { canBypass: false, reason: 'feature_disabled' };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // BLOCKING CHECKS: Fall back to LLM for complex queries
  // ═══════════════════════════════════════════════════════════════════════════

  // Empty or whitespace-only query check
  const trimmedQuery = query?.trim();
  if (!trimmedQuery || trimmedQuery.length === 0) {
    console.log(`=> [BYPASS] Blocked: empty_query`);
    return { canBypass: false, reason: 'empty_query' };
  }

  // Very short queries after trimming (likely incomplete)
  if (trimmedQuery.length < 5) {
    console.log(`=> [BYPASS] Blocked: query_too_short (${trimmedQuery.length} chars)`);
    return { canBypass: false, reason: 'query_too_short' };
  }

  // Check for vague followups (need history context)
  if (isVagueFollowup(query)) {
    console.log(`=> [BYPASS] Blocked: vague_followup | Query: "${queryPreview}"`);
    return { canBypass: false, reason: 'vague_followup' };
  }

  // Check for multi-intent (need LLM decomposition)
  if (hasMultiIntent(query)) {
    console.log(`=> [BYPASS] Blocked: multi_intent | Query: "${queryPreview}"`);
    return { canBypass: false, reason: 'multi_intent' };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // REUSE #1: Category detection (SAME as caching layer)
  // ═══════════════════════════════════════════════════════════════════════════
  const category = detectMetricCategory(query);

  // Check for comparisons (need multi-project synthesis)
  if (hasComparisonKeywords(query)) {
    if (!PROJECT_OPTIONAL_CATEGORIES.includes(category || '')) {
      console.log(`=> [BYPASS] Blocked: comparison | Query: "${queryPreview}"`);
      return { canBypass: false, reason: 'comparison' };
    }
    console.log(`=> [BYPASS] Comparison allowed for project-optional category: ${category} | Query: "${queryPreview}"`);
  }
  console.log(`=> [BYPASS] Category detected: ${category || 'NONE'} | Query: "${queryPreview}"`);

  // Check for complex analytical questions
  if (isComplexQuestion(query, category || undefined)) {
    console.log(`=> [BYPASS] Blocked: complex_question | Query: "${queryPreview}"`);
    return { canBypass: false, reason: 'complex_question' };
  }

  if (!category) {
    console.log(`=> [BYPASS] Blocked: no_category_detected | Query: "${queryPreview}"`);
    return { canBypass: false, reason: 'no_category_detected' };
  }

  if (!isBypassableCategory(category)) {
    console.log(`=> [BYPASS] Blocked: complex_category (${category}) | Query: "${queryPreview}"`);
    return { canBypass: false, reason: 'complex_category', category };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // REUSE #2: Project extraction (SAME as caching layer)
  // ═══════════════════════════════════════════════════════════════════════════
  const isProjectOptional = PROJECT_OPTIONAL_CATEGORIES.includes(category);

  let projects: string[] = [];
  let time_period: string = '';

  if (!isProjectOptional) {
    // Project-required categories: extract and validate project
    const metadata = await extractMetadataFromQuestion(query, projectMappingPath);
    projects = metadata.projects;
    time_period = metadata.time_period;
    console.log(`=> [BYPASS] Projects extracted: [${projects.join(', ') || 'NONE'}] | Time: ${time_period} | Query: "${queryPreview}"`);

    // Require exactly ONE project (multi-project needs synthesis)
    if (projects.length === 0) {
      console.log(`=> [BYPASS] FAILED: no_project_detected | Category: ${category} | Query: "${queryPreview}"`);
      return { canBypass: false, reason: 'no_project_detected', category };
    }

    if (projects.length > 1) {
      console.log(`=> [BYPASS] Blocked: multi_project (${projects.length}) | Category: ${category} | Query: "${queryPreview}"`);
      return { canBypass: false, reason: 'multi_project', category, projects };
    }
  } else {
    // Project-optional categories: skip project extraction
    console.log(`=> [BYPASS] Project-optional category: ${category} | Skipping project extraction | Query: "${queryPreview}"`);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // REUSE #3: Domain detection (for consistency with cache validation)
  // ═══════════════════════════════════════════════════════════════════════════
  const domain = detectCacheDomain(query) || undefined;

  // ═══════════════════════════════════════════════════════════════════════════
  // SUCCESS: Query can be bypassed - Build tool-specific parameters
  // ═══════════════════════════════════════════════════════════════════════════
  const projectName = projects.length > 0 ? projects[0]! : '';
  const toolParams = buildToolParams(
    category as BypassableCategory,
    projectName,
    query
  );
  const elapsed = Date.now() - startTime;

  // Log with mode for SonarQube queries
  const modeInfo = (toolParams.params as Record<string, unknown>).mode
    ? ` | Mode: ${(toolParams.params as Record<string, unknown>).mode}`
    : '';
  console.log(`=> [BYPASS] ✅ SUCCESS | Category: ${category} | Project: ${projectName} | Tool: ${toolParams.toolName}${modeInfo} | Time: ${elapsed}ms`);

  return {
    canBypass: true,
    reason: 'pattern_matched',
    category,
    projects,
    tools: [toolParams.toolName],
    time_period,
    domain,
    toolParams,
  };
}

/**
 * Synchronous version for quick checks (uses local project extraction)
 * Falls back to async version for full functionality
 *
 * NOTE: The sync version uses local project extraction without fuzzy matching,
 * so it may miss some project names that require fuzzy matching to resolve.
 */
export function canBypassWithPatternSync(
  query: string,
  enabled: boolean = true
): BypassDecision {
  // Feature flag check
  if (!enabled) {
    return { canBypass: false, reason: 'feature_disabled' };
  }

  // Empty/short query check
  const trimmedQuery = query?.trim();
  if (!trimmedQuery || trimmedQuery.length === 0) {
    return { canBypass: false, reason: 'empty_query' };
  }
  if (trimmedQuery.length < 5) {
    return { canBypass: false, reason: 'query_too_short' };
  }

  // Blocking checks (same as async version)
  if (isVagueFollowup(query)) {
    return { canBypass: false, reason: 'vague_followup' };
  }
  if (hasMultiIntent(query)) {
    return { canBypass: false, reason: 'multi_intent' };
  }
  // Category detection
  const category = detectMetricCategory(query);

  // Check for comparisons
  if (hasComparisonKeywords(query)) {
    if (!PROJECT_OPTIONAL_CATEGORIES.includes(category || '')) {
      return { canBypass: false, reason: 'comparison' };
    }
  }

  // Complex question check
  if (isComplexQuestion(query, category || undefined)) {
    return { canBypass: false, reason: 'complex_question' };
  }

  if (!category || !isBypassableCategory(category)) {
    return { canBypass: false, reason: 'no_bypassable_category', category: category || undefined };
  }

  // Project extraction: skip for project-optional categories
  const isProjectOptional = PROJECT_OPTIONAL_CATEGORIES.includes(category);
  let projects: string[] = [];

  if (!isProjectOptional) {
    // Local project extraction (without fuzzy matching)
    projects = extractProjectNamesFromText(query);
    if (projects.length !== 1) {
      return {
        canBypass: false,
        reason: projects.length === 0 ? 'no_project_detected' : 'multi_project',
        category,
        projects: projects.length > 0 ? projects : undefined,
      };
    }
  }

  // Build tool-specific parameters (same as async version)
  const projectName = projects.length > 0 ? projects[0]! : '';
  const toolParams = buildToolParams(
    category as BypassableCategory,
    projectName,
    query
  );

  // Success
  return {
    canBypass: true,
    reason: 'pattern_matched',
    category,
    projects,
    tools: [toolParams.toolName],
    domain: detectCacheDomain(query) || undefined,
    toolParams,
  };
}

// ============================================================================
// METRICS TRACKING
// ============================================================================

// In-memory metrics (reset on server restart)
let bypassMetrics: BypassMetrics = {
  bypass_count: 0,
  llm_count: 0,
  bypass_latency_total_ms: 0,
  llm_latency_total_ms: 0,
  last_reset: Date.now(),
};

/**
 * Record a bypass/LLM decision for metrics
 * @param bypassed - Whether bypass was used
 * @param latencyMs - Latency of the operation
 * @param category - Category detected (for logging)
 */
export function recordBypassMetric(
  bypassed: boolean,
  latencyMs: number,
  category?: string
): void {
  if (bypassed) {
    bypassMetrics.bypass_count++;
    bypassMetrics.bypass_latency_total_ms += latencyMs;
  } else {
    bypassMetrics.llm_count++;
    bypassMetrics.llm_latency_total_ms += latencyMs;
  }

  // Log for observability
  const total = bypassMetrics.bypass_count + bypassMetrics.llm_count;
  const bypassRate = total > 0 ? (bypassMetrics.bypass_count / total * 100).toFixed(1) : '0';
  console.log(
    `[ToolMapping] ${bypassed ? 'BYPASS' : 'LLM'} | ` +
    `Category: ${category || 'N/A'} | ` +
    `Latency: ${latencyMs}ms | ` +
    `Bypass Rate: ${bypassRate}% (${bypassMetrics.bypass_count}/${total})`
  );
}

/**
 * Get current bypass metrics
 */
export function getBypassMetrics(): BypassMetrics & {
  bypass_rate_percent: number;
  avg_bypass_latency_ms: number;
  avg_llm_latency_ms: number;
} {
  const total = bypassMetrics.bypass_count + bypassMetrics.llm_count;
  return {
    ...bypassMetrics,
    bypass_rate_percent: total > 0 ? (bypassMetrics.bypass_count / total) * 100 : 0,
    avg_bypass_latency_ms: bypassMetrics.bypass_count > 0
      ? bypassMetrics.bypass_latency_total_ms / bypassMetrics.bypass_count
      : 0,
    avg_llm_latency_ms: bypassMetrics.llm_count > 0
      ? bypassMetrics.llm_latency_total_ms / bypassMetrics.llm_count
      : 0,
  };
}

/**
 * Reset bypass metrics
 */
export function resetBypassMetrics(): void {
  bypassMetrics = {
    bypass_count: 0,
    llm_count: 0,
    bypass_latency_total_ms: 0,
    llm_latency_total_ms: 0,
    last_reset: Date.now(),
  };
}

// ============================================================================
// EXPORTS FOR TESTING
// ============================================================================

export const _testing = {
  CATEGORY_TO_TOOL,
  CATEGORY_TO_INTENT,
  hasMultiIntent,
  hasComparisonKeywords,
  isVagueFollowup,
  isComplexQuestion,
  detectSonarMode,
  detectJiraMode,
  detectQualysVulnMode,
  detectQualysInfraMode,
  extractQualysFilters,
  buildToolParams,
  bypassMetrics: () => bypassMetrics,
};
