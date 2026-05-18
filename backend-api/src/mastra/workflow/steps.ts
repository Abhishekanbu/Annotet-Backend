import {
  WorkflowInputSchema,
  UserQuestClassSchema,
  APIResponseModelSchema,
  ServerResponseModelSchema,
  ToolResponseFromAgentSchema,
  ApplicationStatusResponseSchema,
  CardModeFollowupResponseSchema,
  UserQuestClassOutputSchema,
  TableDataSchema,
  LatencyBreakdownPerStepSchema,
  WorkflowResponseSchema,
  IntentAndQuestionTypeSchema,
  UserQuestionTypeEnum,
  CombinedClassifierOutputSchema,
} from "../schema";
import {
  getQuesClassifierAgent,
  getQnAAgent,
  getQueryDecomposerAgent,
  getModelForAgent,
  getGreetingsAgent,
} from "../agents/agents";
import { Agent } from "@mastra/core/agent";
import { z } from "zod/v4";
import { createWorkflow, createStep } from "@mastra/core/workflows";
import { MCPClient } from "@mastra/mcp";
// DB Clients for historical context injection (used in getHistoricalContextForTool)
// SINGLETON instances — reuse across calls to avoid creating new connection pools per request
// (each new XyzClient() creates a PostgresBaseClient pool; pool creation + handshake = 1-3s overhead)
import { DatadogPerformanceClient } from "../databases/DatadogPerformanceClient";
import { JiraDefectsClient } from "../databases/JiraDefectsClient";
import { CodeQualityMetricsClient } from "../databases/CodeQualityMetricsClient";
import { SnykVulnerabilityClient } from "../databases/SnykVulnerabilityClient";
import { VulnerabilityMetricsClient, type RemediationPlanContext } from "../databases/VulnerabilityMetricsClient";
import { SprintDataClient } from "../databases/SprintDataClient";
import { ServiceNowDirectClient } from "../databases/ServiceNowDirectClient";
import { JiraDataDirectClient } from "../databases/JiraDataDirectClient";

// Lazy singletons for historical context DB clients — pool created once, reused forever
let _datadogClient: DatadogPerformanceClient | null = null;
let _jiraClient: JiraDefectsClient | null = null;
let _codeQualityClient: CodeQualityMetricsClient | null = null;
let _snykClient: SnykVulnerabilityClient | null = null;
let _vulnClient: VulnerabilityMetricsClient | null = null;
let _sprintClient: SprintDataClient | null = null;
let _serviceNowDirectClient: ServiceNowDirectClient | null = null;
let _jiraDataDirectClient: JiraDataDirectClient | null = null;

function getDatadogClient() { return _datadogClient ??= new DatadogPerformanceClient(); }
function getJiraClient() { return _jiraClient ??= new JiraDefectsClient(); }
function getCodeQualityClient() { return _codeQualityClient ??= new CodeQualityMetricsClient(); }
function getSnykClient() { return _snykClient ??= new SnykVulnerabilityClient(); }
function getVulnClient() { return _vulnClient ??= new VulnerabilityMetricsClient(); }
function getSprintClient() { return _sprintClient ??= new SprintDataClient(); }
function getServiceNowDirectClient() { return _serviceNowDirectClient ??= new ServiceNowDirectClient(); }
function getJiraDataDirectClient() { return _jiraDataDirectClient ??= new JiraDataDirectClient(); }

import {
  PROMPT_DIRECT_QNA,
  PROMPT_INDIVIDUAL_RESPONSES,
  PROMPT_TOOL_CALLING,
  PROMPT_FINAL_INDIVIDUAL_RESPONSE,
  PROMPT_APP_ANALYSIS,
  PROMPT_INTENT_N_QUESTYPE,
  PROMPT_COMBINED_CLASSIFIER,
  PROMPT_COMPARISON_MODE_INSTRUCTION,
  PROMPT_COMPARISON_SQL_AGENT,
  TABLE_FORMATTING_CONTEXTUAL,
  TABLE_FORMATTING_COMPARISON,
  OUTPUT_STRUCTURE_STANDARD,
  // AI Persona & Guardrails exports
  OUT_OF_SCOPE_RESPONSE,
  getFormattedProjectList,
  getFormattedServiceList,
  // Domain-specific analytical guidance
  TOOL_DOMAIN_GUIDANCE,
  // Per-domain sample response routing (token-efficient injection)
  TOOL_SAMPLE_RESPONSE,
  SPRINT_TIMING_LABELS,
  REMEDIATION_PLAN_LABELS,
  TOOL_ANALYSIS_INSTRUCTIONS,
} from "./prompts";
import { checkForProjectNameMapping, toMarkdownTable } from "../helpers";
import type { SupportedModel, AgentRuntimeContextType } from "../api/apiSchema";
import { LatencyTracker } from "../latency";
import type { RuntimeContext } from "@mastra/core/runtime-context";
import { formatCardContextPrompt } from "../utils/cardFormatting";
import { transformToChartSchema } from "../utils/chart_adapter";
import { matchesSqlAgent, normalizeCompoundIntents } from "../utils/intentKeywords";
import { canBypassWithPattern, recordBypassMetric, hasComparisonKeywords, detectQualysVulnMode, detectQualysInfraMode, extractQualysFilters, type BypassDecision, type ToolCallParams } from "../utils/toolMapping";
import { getTeamComparisonService, type ComparisonInsight, type TeamComparisonData } from "../services/TeamComparisonService";
import { generateText } from "ai";

// Helper function to extract raw table data for Rasa compatibility
function extractRawTableData(tableData: z.infer<typeof TableDataSchema>) {
  return {
    headers: tableData.headers,
    rows: tableData.rows
  };
}

// Helper: Race a promise against a timeout (rejects if ms exceeded)
const withTimeout = <T>(promise: Promise<T>, ms: number, label: string): Promise<T> =>
  Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
    ),
  ]);

// =============================================================================
// TEAM COMPARISON HELPER: Detects sprint/team comparison queries
// =============================================================================
/**
 * Detects if a question is asking for sprint/team comparison data
 * @param question - The user's question
 * @returns Object with isTeamComparison flag, extracted team names, topN count, and isDashboard flag
 */
function detectTeamComparisonQuery(question: string): { isTeamComparison: boolean; teamNames: string[]; topN: number; isDashboard: boolean } {
  const questionLower = question.toLowerCase();

  // Keywords that EXPLICITLY indicate comparison intent (sufficient by themselves)
  const explicitComparisonKeywords = [
    'sprint comparison',
    'compare sprint',
    'team comparison',
    'compare teams',
    'velocity comparison',
  ];

  // Keywords that indicate dashboard/overview view
  const dashboardKeywords = [
    'sprint dashboard',
    'sprint overview',
    'all teams',
    'all sprint',
    'team dashboard',
    'sprint teams',
    'teams sprint',
  ];

  // Check for explicit comparison language
  const hasExplicitComparison = explicitComparisonKeywords.some(keyword => questionLower.includes(keyword));

  // Check if question is asking for dashboard/overview
  const isDashboard = dashboardKeywords.some(keyword => questionLower.includes(keyword));

  // Check for "top N" pattern (e.g., "top 5 sprint teams", "top 3 teams")
  const topNPattern = /top\s+(\d+)\s+(?:sprint\s+)?teams?/i;
  const topNMatch = questionLower.match(topNPattern);
  const topN = topNMatch && topNMatch[1] ? parseInt(topNMatch[1]) : 0;

  // Check for "X vs Y" pattern with sprint context (supports multi-word project names like "payment portal vs cmdm")
  const vsPattern = /(\w+(?:\s+(?!(?:vs\.?|versus)\b)\w+)*)\s+(?:vs\.?|versus)\s+(\w+(?:\s+\w+)*)/i;
  const vsMatch = questionLower.match(vsPattern);

  // Also check for "compare X and Y sprint" pattern (supports multi-word names)
  const comparePattern = /compare\s+(\w+(?:\s+(?!(?:and|with)\b)\w+)*)\s+(?:and|with)\s+(\w+(?:\s+\w+)*)/i;
  const compareMatch = questionLower.match(comparePattern);

  // Check for "X and Y sprint data" pattern (explicit multi-project sprint query, supports multi-word names)
  const andSprintPattern = /(\w+(?:\s+(?!and\b)\w+)*)\s+and\s+(\w+(?:\s+(?!(?:sprint|velocity|burndown)\b)\w+)*)\s+(?:sprint|velocity|burndown)/i;
  const sprintForAndPattern = /(?:sprint|velocity)\s+(?:data\s+)?(?:for\s+)?(\w+(?:\s+(?!and\b)\w+)*)\s+and\s+(\w+(?:\s+\w+)*)/i;
  const andSprintMatch = questionLower.match(andSprintPattern) || questionLower.match(sprintForAndPattern);

  let teamNames: string[] = [];

  if (vsMatch && vsMatch[1] && vsMatch[2] && questionLower.includes('sprint')) {
    teamNames = [vsMatch[1].trim(), vsMatch[2].trim()];
  } else if (compareMatch && compareMatch[1] && compareMatch[2] && questionLower.includes('sprint')) {
    teamNames = [compareMatch[1].trim(), compareMatch[2].trim()];
  } else if (andSprintMatch && andSprintMatch[1] && andSprintMatch[2]) {
    teamNames = [andSprintMatch[1].trim(), andSprintMatch[2].trim()];
  }

  // Query is a team comparison ONLY if there is explicit comparison intent:
  // 1. Has explicit comparison keywords (e.g., "compare sprint", "team comparison"), OR
  // 2. Is asking for dashboard/overview, OR
  // 3. Is asking for top N teams, OR
  // 4. Has 2+ team names extracted via vs/compare/and patterns
  // NOTE: "sprint data" or "sprint metrics" alone is NOT comparison!
  // "sprint data for ecms" = single project query, NOT comparison.
  const isTeamComparison = hasExplicitComparison || isDashboard || topN > 0 || teamNames.length >= 2;

  return { isTeamComparison, teamNames, topN, isDashboard };
}

/**
 * Generates a text response from team comparison insights for chat display
 * @param insights - Array of comparison insights from TeamComparisonService
 * @param teamNames - Names of teams being compared
 * @param summary - Comparison summary object
 * @returns Formatted markdown string for chat
 */
function generateTeamComparisonTextResponse(
  insights: ComparisonInsight[],
  teamNames: string[],
  summary: { most_consistent: string; highest_velocity: string; most_balanced: string }
): string {
  // Format header based on number of teams
  let headerText: string;
  if (teamNames.length <= 3) {
    headerText = teamNames.join(' and ');
  } else {
    headerText = `${teamNames.length} Teams`;
  }

  let response = `### Sprint Team Dashboard: ${headerText}\n\n`;

  // Add summary highlights
  response += `**Quick Summary:**\n`;
  response += `- **Most Consistent:** ${summary.most_consistent}\n`;
  response += `- **Highest Velocity:** ${summary.highest_velocity}\n`;
  response += `- **Most Balanced:** ${summary.most_balanced}\n\n`;

  // List teams if more than 3 (dashboard view)
  if (teamNames.length > 3) {
    response += `**Teams Included:** ${teamNames.slice(0, 10).join(', ')}${teamNames.length > 10 ? ` and ${teamNames.length - 10} more` : ''}\n\n`;
  }

  // Add insights
  if (insights.length > 0) {
    response += `**Key Insights:**\n\n`;

    for (const insight of insights) {
      const icon = insight.type === 'positive' ? '✅' : insight.type === 'warning' ? '⚠️' : 'ℹ️';
      response += `${icon} **${insight.title}**\n`;
      response += `${insight.description}\n\n`;
    }
  }

  response += `\n*View the visualization panel on the right for detailed charts and metrics.*`;

  return response;
}

// =============================================================================
// DOMAIN GUIDANCE ROUTING: Injects domain-specific analytical expertise
// =============================================================================
/**
 * Detects domain for tool responses and returns complementary analytical guidance
 * @param combinedToolData - Array of tool call results with tool names and data
 * @param userQuestion - Original user question for context
 * @returns Domain-specific guidance string or null if no match/error
 *
 * Architecture: Mother prompt (STRUCTURE) + Domain snippets (ANALYSIS) = Complete response
 * - Mother prompt: PROMPT_FINAL_INDIVIDUAL_RESPONSE (how to format output)
 * - Domain snippets: Performance thresholds, CVE context, quality ratings, etc.
 * - Complementary approach: Domain guidance ENHANCES base prompt, doesn't replace it
 */
function getComplementaryGuidance(
  combinedToolData: Array<{ toolName: string; toolData: any }>,
  userQuestion: string
): string | null {
  // Defensive: Handle empty or invalid input
  if (!combinedToolData || combinedToolData.length === 0) {
    return null;
  }

  const firstTool = combinedToolData[0];
  if (!firstTool || !firstTool.toolName) {
    return null;
  }

  // Normalize tool name (remove "demo_" prefix if present)
  const normalizedToolName = firstTool.toolName.replace(/^demo_/i, '');

  // Look up domain guidance from routing map
  const domainGuidance = TOOL_DOMAIN_GUIDANCE[normalizedToolName] ||
                         TOOL_DOMAIN_GUIDANCE[firstTool.toolName];

  if (!domainGuidance) {
    // No specific domain guidance for this tool - graceful degradation to base prompt
    console.log(`[getComplementaryGuidance] No domain guidance for tool: ${firstTool.toolName}`);
    return null;
  }

  console.log(`[getComplementaryGuidance] Matched domain guidance for tool: ${firstTool.toolName}`);
  return domainGuidance;
}

/**
 * getSampleResponse - Routes to the matching per-domain SAMPLE RESPONSE
 * Mirrors getComplementaryGuidance but returns a sample response instead of domain guidance.
 * Returns null for tools without a dedicated sample (operational, sprint) — template alone suffices.
 */
function getSampleResponse(
  combinedToolData: Array<{ toolName: string; toolData: any }>
): string | null {
  if (!combinedToolData || combinedToolData.length === 0) return null;
  const firstTool = combinedToolData[0];
  if (!firstTool || !firstTool.toolName) return null;
  const normalizedToolName = firstTool.toolName.replace(/^demo_/i, '');
  return TOOL_SAMPLE_RESPONSE[normalizedToolName] ||
         TOOL_SAMPLE_RESPONSE[firstTool.toolName] || null;
}

// ═══════════════════════════════════════════════════════════════════════════════
// HISTORICAL CONTEXT INJECTION - Direct DB Queries for Rich Insights
// ═══════════════════════════════════════════════════════════════════════════════
// Purpose: Inject historical trend data into LLM prompts to generate insights
//          comparable to the /v1/insights API (week-over-week changes, anomalies,
//          specific targets, impact levels)
// Architecture: Reuses same DB calls as get_all_metrics API for consistency
// Performance: 5s timeout, parallel execution, graceful degradation on failure
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Fetches historical context data based on tool type
 * @param toolName - Name of the MCP tool that was called
 * @param projectName - Project name (already resolved from workflow)
 * @returns Formatted historical context string or null if unavailable
 */
async function getHistoricalContextForTool(
  toolName: string,
  projectName: string,
  toolParams?: Record<string, unknown>
): Promise<string | null> {
  if (!toolName) return null;
  if (!projectName) {
    const lowerCheck = toolName.toLowerCase();
    if (!lowerCheck.includes('qualys')) {
      return null;
    }
    // Qualys is infrastructure-wide — no project name required, fall through
  }

  const lowerToolName = toolName.toLowerCase();
  const timeoutMs = 10000; // 10s timeout — DB direct queries, bypass on failure

  try {
    // PERFORMANCE (Datadog)
    if (lowerToolName.includes('datadog')) {
      console.log(`[HistoricalContext] Fetching Datadog trend data for ${projectName}...`);
      const datadogClient = getDatadogClient();

      const trendData = await Promise.race([
        datadogClient.getComprehensiveDailyTrend(projectName, 60),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Datadog query timeout')), timeoutMs)
        )
      ]);

      if (!trendData || (trendData as any).weeklyTrend?.length === 0) {
        console.log(`[HistoricalContext] No Datadog data available for ${projectName} (weeklyTrend empty or null)`);
        return null;
      }

      const historicalStr = formatDatadogHistoricalContext(trendData as any, projectName);
      const sprintBrief = await Promise.race([
        formatSprintContextBrief(projectName),
        new Promise<null>(resolve => setTimeout(() => resolve(null), 5000))
      ]);
      return historicalStr + (sprintBrief ? '\n\n' + sprintBrief : '');
    }

    // FUNCTIONAL (Jira)
    if (lowerToolName.includes('jira')) {
      console.log(`[HistoricalContext] Fetching Jira defect data for ${projectName}...`);
      const jiraClient = getJiraClient();

      const defectData = await Promise.race([
        jiraClient.getDefectData(projectName.toLowerCase(), 6),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Jira query timeout')), timeoutMs)
        )
      ]);

      if (!defectData || (defectData as any).sprints?.length === 0) {
        console.log(`[HistoricalContext] No Jira data available for ${projectName} (sprints empty or null)`);
        return null;
      }

      const historicalStr = formatJiraHistoricalContext(defectData as any, projectName);
      const sprintBrief = await Promise.race([
        formatSprintContextBrief(projectName),
        new Promise<null>(resolve => setTimeout(() => resolve(null), 5000))
      ]);
      return historicalStr + (sprintBrief ? '\n\n' + sprintBrief : '');
    }

    // CODE QUALITY (SonarQube)
    if (lowerToolName.includes('sonar')) {
      console.log(`[HistoricalContext] Fetching SonarQube metrics for ${projectName}...`);
      const codeQualityClient = getCodeQualityClient();

      const qualityDataPromise = Promise.all([
        codeQualityClient.getAllQualityDataOptimized(projectName, 6),  // 6 sprints for meaningful trend analysis
        codeQualityClient.getSnykSprintMetrics(projectName, 6),  // Snyk library vuln trends for holistic code quality context
        codeQualityClient.getPerSprintCoverage(projectName, 6),  // Per-sprint coverage trend (point-in-time snapshot per sprint)
      ]);

      const [qualityData, snykSprintMetrics, perSprintCoverage] = await Promise.race([
        qualityDataPromise,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('SonarQube query timeout')), timeoutMs)
        )
      ]) as any[];

      const historicalStr = formatCodeQualityHistoricalContext(qualityData, projectName, snykSprintMetrics, perSprintCoverage);
      const sprintBrief = await Promise.race([
        formatSprintContextBrief(projectName),
        new Promise<null>(resolve => setTimeout(() => resolve(null), 5000))
      ]);
      return historicalStr + (sprintBrief ? '\n\n' + sprintBrief : '');
    }

    // VULNERABILITY - DEPENDENCIES (Snyk)
    if (lowerToolName.includes('snyk')) {
      console.log(`[HistoricalContext] Fetching Snyk vulnerability data for ${projectName}...`);
      const snykClient = getSnykClient();

      const snykData = await Promise.race([
        snykClient.getComprehensiveVulnerabilityData(projectName),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Snyk query timeout')), timeoutMs)
        )
      ]);

      if (!snykData || !(snykData as any).issueCount?.total_count_dict) {
        console.log(`[HistoricalContext] No Snyk data available for ${projectName} (issueCount.total_count_dict missing)`);
        return null;
      }

      const historicalStr = formatSnykHistoricalContext(snykData as any, projectName);
      // No sprint brief for Snyk — vulnerability domain MUST NOT reference sprint points/velocity/allocation
      return historicalStr;
    }

    // VULNERABILITY - INFRASTRUCTURE (Qualys)
    // Note: Only match Qualys tools, not generic "vulnerability" (Snyk already handled above)
    if (lowerToolName.includes('qualys')) {
      // Extract filter params from bypass toolParams for scoped DB queries
      // For comparison queries with multiple filter values, use "all" for aggregate context
      const serverTypes = toolParams?.server_types as string[] | undefined;
      const platform = serverTypes && serverTypes.length > 1 ? 'all' : (serverTypes?.[0] || 'all');
      const severities = toolParams?.severities as string[] | undefined;
      const severity = severities && severities.length > 1 ? 'all' : (severities?.[0] || 'all');
      const locations = toolParams?.hosting_locations as string[] | undefined;
      const hostedAt = locations && locations.length > 1 ? 'all' : (locations?.[0] || 'all');
      const vulnTypes = toolParams?.vulnerability_types as string[] | undefined;
      const vulnType = vulnTypes && vulnTypes.length > 1 ? 'all' : (vulnTypes?.[0] || 'all');
      const mode = (toolParams?.mode as string) || 'snapshot';  // Mode-aware context injection

      const scopeLabel = [
        platform !== 'all' ? platform : null,
        severity !== 'all' ? severity : null,
        hostedAt !== 'all' ? hostedAt : null,
        vulnType !== 'all' ? vulnType : null,
      ].filter(Boolean).join(' / ') || 'All Infrastructure';

      console.log(`[HistoricalContext] Fetching Qualys data scoped to: ${scopeLabel} (mode: ${mode})`);
      const vulnClient = getVulnClient();

      // PARALLEL: Run base metrics + mode-specific remediation context simultaneously
      const [vulnData, remediationContext] = await Promise.race([
        Promise.all([
          vulnClient.getVulnerabilityMetrics(
            platform,       // server type filter (aggregate for comparisons)
            vulnType,       // vulnerability type filter: os/non-os
            true,           // liteMode
            hostedAt,       // hosting location filter
            severity,       // severity filter
            "all",          // aging: always "all" — we want full aging breakdown
            6,              // timeRangeMonths (default)
            "Not-Exempted", // patchExemptStatus (default)
            true            // minimal: only Q5+Q10 (2 queries, <500ms)
          ),
          vulnClient.getRemediationPlanContext(mode, platform, vulnType, hostedAt, severity),
        ]),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Qualys context timeout')), timeoutMs)
        )
      ]) as [any, RemediationPlanContext];

      if (!vulnData || !(vulnData as any).summary) {
        console.log(`[HistoricalContext] No Qualys data for scope: ${scopeLabel}`);
        return null;
      }

      const historicalStr = formatVulnerabilityHistoricalContext(vulnData as any, scopeLabel);
      const remediationStr = formatRemediationPlanContext(remediationContext, scopeLabel, mode);
      // No sprint brief for Qualys — infrastructure CVEs have no relationship to app sprint velocity
      return historicalStr + (remediationStr ? '\n\n' + remediationStr : '');
    }

    return null;

  } catch (error: any) {
    // Graceful degradation: log warning but don't fail the workflow
    console.warn(`[HistoricalContext] Failed to fetch for ${toolName} (${projectName}):`, error.message);
    return null;
  }
}

/**
 * Helper: Calculate percentage change between two values
 */
function calculatePercentageChange(current: number, previous: number): number {
  if (!previous || previous === 0) return 0;
  return ((current - previous) / previous) * 100;
}

/**
 * Helper: Get trend emoji based on percentage change
 */
function getTrendEmoji(changePercent: number): string {
  if (changePercent > 5) return '↑';
  if (changePercent < -5) return '↓';
  return '→';
}

/**
 * Extract tool-specific parameters from query text for historical context fetching.
 * Qualys tools need mode + filters for scoped DB queries; other tools only need toolName + projectName.
 */
function extractToolParamsFromQuery(
  toolName: string,
  question: string
): Record<string, unknown> | undefined {
  const lowerToolName = toolName.toLowerCase();

  if (lowerToolName.includes('qualys') && lowerToolName.includes('vulnerabilit')) {
    const mode = detectQualysVulnMode(question);
    const filters = extractQualysFilters(question);
    return { mode, ...filters };
  }
  if (lowerToolName.includes('qualys') && lowerToolName.includes('infrastructure')) {
    const mode = detectQualysInfraMode(question);
    const filters = extractQualysFilters(question);
    return { mode, ...filters };
  }

  return undefined;
}

/**
 * Format Datadog historical context for LLM prompt
 */
function formatDatadogHistoricalContext(trendData: any, projectName: string): string {
  // OPTIMIZED: Use ONLY weeklyTrend (ignore dailyRows and perServiceRows to prevent timeout)
  // Performance: 99% reduction (658 rows → 8 rows for CMDM)
  const weeklyRows = trendData.weeklyTrend || [];
  const metadata = trendData.metadata || {};

  console.log(`[HistoricalContext:Datadog] ${projectName}: ${weeklyRows.length} weekly rows, ${metadata.apmServices?.length || 0} APM services, ${metadata.rumIds?.length || 0} RUM IDs, ${metadata.queryDays || '?'}d window`);

  if (!weeklyRows || weeklyRows.length < 2) {
    return `\n[Historical context: Insufficient Datadog data for ${projectName}]`;
  }

  // Calculate week-over-week trend
  const recentWeek = weeklyRows[0];
  const previousWeek = weeklyRows[1];
  const weekOverWeekChange = calculatePercentageChange(
    parseFloat(recentWeek.avg_latency_ms || '0'),
    parseFloat(previousWeek.avg_latency_ms || '0')
  );

  // Detect anomalies using weekly data (>20% week-over-week change)
  // weeklyRows is DESC (most recent first), so iterate chronologically: oldest → newest
  const anomalies: string[] = [];
  for (let i = weeklyRows.length - 2; i >= 0; i--) {
    const newerWeek = parseFloat(weeklyRows[i].avg_latency_ms || '0');
    const olderWeek = parseFloat(weeklyRows[i + 1].avg_latency_ms || '0');
    const change = calculatePercentageChange(newerWeek, olderWeek);

    if (Math.abs(change) > 20 && olderWeek > 0) {
      anomalies.push(
        `• Week of ${weeklyRows[i].week_start}: ${change > 0 ? '+' : ''}${change.toFixed(1)}% change (${olderWeek.toFixed(0)}ms → ${newerWeek.toFixed(0)}ms)`
      );
    }
  }

  // Detect if project has RUM data
  const hasRumData = metadata.rumIds && metadata.rumIds.length > 0;

  // Build weekly table (show all weeks, max 8) — includes error_rate and days_with_data
  const tableHeader = hasRumData
    ? `| Week Start | Avg Latency (APM) | Avg Load (RUM) | Stddev | Avg RPS | Error Rate | Days |`
    : `| Week Start | Avg Latency (APM) | Stddev | Avg RPS | Error Rate | Days |`;
  const tableSep = hasRumData
    ? `|------------|-------------------|----------------|--------|---------|------------|------|`
    : `|------------|-------------------|--------|---------|------------|------|`;

  const weeklyTable = weeklyRows.slice(0, 8).map((week: any) => {
    const latency = parseFloat(week.avg_latency_ms || '0');
    const stddev = parseFloat(week.stddev_latency_ms || '0');
    const rps = parseFloat(week.avg_rps || '0');
    const errorRate = parseFloat(week.avg_error_rate || '0');
    const daysWithData = week.days_with_data || 'N/A';
    if (hasRumData) {
      const pageLoad = parseFloat(week.avg_page_load_ms || '0');
      const pageLoadStr = pageLoad > 0 ? `${pageLoad.toFixed(0)}ms` : 'N/A';
      return `| ${week.week_start} | ${latency.toFixed(0)}ms | ${pageLoadStr} | ±${stddev.toFixed(0)}ms | ${rps.toFixed(1)} | ${errorRate.toFixed(2)}% | ${daysWithData}d |`;
    }
    return `| ${week.week_start} | ${latency.toFixed(0)}ms | ±${stddev.toFixed(0)}ms | ${rps.toFixed(1)} | ${errorRate.toFixed(2)}% | ${daysWithData}d |`;
  }).join('\n');

  // Detect all-zero RPS/error_rate (DB columns not populated for this project)
  const allRpsZero = weeklyRows.every((w: any) => !w.avg_rps || parseFloat(w.avg_rps) === 0);
  const allErrorRateZero = weeklyRows.every((w: any) => !w.avg_error_rate || parseFloat(w.avg_error_rate) === 0);
  const dataAvailabilityNote = (allRpsZero && allErrorRateZero)
    ? `\n⚠️ **DATA AVAILABILITY**: Avg RPS and Error Rate not populated — skip RPS-weighted analysis. Focus on Avg Latency and Stddev only.`
    : '';

  return `
═══════════════════════════════════════════════════════════════════════════════
📊 HISTORICAL PERFORMANCE CONTEXT (Last 8 Weeks - Datadog DirectDB)
═══════════════════════════════════════════════════════════════════════════════

**Project**: ${projectName}
**Data Source**: PostgreSQL (application_performance_metrics table)
**APM Services**: ${metadata.apmServices?.join(', ') || 'N/A'}
**Analysis Period**: Last 8 weeks (${weeklyRows.length} weeks with data)
**Data as of**: ${new Date().toISOString().split('T')[0]}

**Week-over-Week Comparison**:
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
${tableHeader}
${tableSep}
${weeklyTable}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${dataAvailabilityNote}

**Detected Anomalies** (>20% week-over-week change):
${anomalies.length > 0 ? anomalies.slice(0, 3).join('\n') : '• No significant anomalies detected'}

**Week-over-Week Change**: ${weekOverWeekChange > 0 ? '+' : ''}${weekOverWeekChange.toFixed(1)}% ${getTrendEmoji(weekOverWeekChange)}

**COLUMN INTERPRETATION GUIDE**:
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
${hasRumData
  ? `- **Avg Latency (APM)**: Backend service response time. ⚠️ APM thresholds: >500ms = Red, 300-500ms = Yellow, ≤300ms = Green.
- **Avg Load (RUM)**: Frontend page load time. RUM thresholds: >4000ms = Red, 2500-4000ms = Yellow, ≤2500ms = Green.`
  : `- **Avg Latency (APM)**: Backend service response time. ⚠️ APM thresholds: >500ms = Red, 300-500ms = Yellow, ≤300ms = Green. This project has no RUM data.`}
- **Stddev**: Latency consistency. High stddev (>40% of avg) = volatile service creating SLA unpredictability. Name these services as "inconsistent" — they are risks even if the average looks acceptable.
- **Avg RPS**: Request volume = user impact multiplier. A 3000ms service at 50 RPS impacts more users than a 3000ms service at 2 RPS. Lead with high-RPS degraded services. ⚠️ Skip this if DATA AVAILABILITY note above shows RPS not populated.
- **Error Rate**: >1% = critical (affects significant user base), 0.5-1% = concerning, <0.5% = normal baseline noise. Rising error rate alongside latency increase = systemic issue, not just slow responses.
- **Days**: Data completeness. <5 of 7 days = partial data — flag reduced confidence for that week.

**APM Services listed above**: If multiple services exist, the table shows their AGGREGATE. When the tool response (below) contains per-service rows, prioritize the service with highest (RPS × Latency) product — that is the highest user-impact service.

⚠️ The domain guidance (above) covers analytical approach and sprint correlation. Use THIS section only for interpreting column values.
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
`;
}

/**
 * Fetches and formats a brief sprint context summary for appending to historical context strings.
 * Returns last 3 sprints velocity table + work breakdown. Returns null if no data or on error.
 */
async function formatSprintContextBrief(projectName: string): Promise<string | null> {
  try {
    const data = await getSprintClient().getSprintData(projectName);
    if (!data || !data.velocityTrend?.length) return null;
    const recent = data.velocityTrend.slice(-3);
    let s = `\n━━━ SPRINT CONTEXT (Last ${recent.length} Sprints) ━━━\n`;
    s += `| Sprint | Date Range | Committed | Completed | Completion% | Trend |\n|--------|------------|-----------|-----------|-------------|-------|\n`;
    for (const r of recent) {
      const pct = Number(r.completed_pct ?? 0);
      const icon = pct >= 90 ? "🟢" : pct >= 75 ? "🟡" : "🔴";
      const changePct = Number(r.velocity_change_pct ?? 0);
      const trendStr = changePct > 0
        ? `↑+${changePct.toFixed(0)}%`
        : changePct < 0
          ? `↓${changePct.toFixed(0)}%`
          : `→0%`;
      const dateRange = (r.start_date && r.end_date)
        ? `${r.start_date} → ${r.end_date}`
        : 'N/A';
      s += `| ${r.sprint_name} | ${dateRange} | ${r.final_commitment}pts | ${r.completed_work}pts | ${icon} ${pct.toFixed(0)}% | ${trendStr} |\n`;
    }
    if (data.workCategories?.length) {
      const cats = data.workCategories.slice(0, 5);
      s += `\nWork Breakdown: ` + cats.map((c: any) => `${c.category_description}: ${c.total_points}pts`).join(" | ");
    }
    if (data.ranking) s += `\nTeam Rank: #${data.ranking.rank} of ${data.ranking.total_teams} teams`;
    return s;
  } catch { return null; }
}

/**
 * Format Jira historical context for LLM prompt
 */
function formatJiraHistoricalContext(defectData: any, projectName: string): string {
  // Actual structure: { sprints: SprintDefectRow[], currentDefects: {...} | null, error?: string }
  const sprintData = defectData.sprints || [];
  const currentDefects = defectData.currentDefects;

  console.log(`[HistoricalContext:Jira] ${projectName}: ${sprintData.length} sprints, currentDefects=${currentDefects ? 'present' : 'null'}, error=${defectData.error || 'none'}`);

  if (!sprintData || sprintData.length === 0) {
    return `\n[Historical context: Insufficient Jira data for ${projectName}]`;
  }

  // Build sprint table using ACTUAL fields from SprintDefectRow
  // Fields: sprint_name, blocker_count, critical_count, high_count, medium_count, low_count, total_open_defects
  const sprintTable = sprintData.slice(0, 6).map((sprint: any) => {
    const total = sprint.total_open_defects ?? ((sprint.blocker_count || 0) + (sprint.critical_count || 0) + (sprint.high_count || 0) + (sprint.medium_count || 0) + (sprint.low_count || 0));
    return `| ${sprint.sprint_name || 'N/A'} | ${sprint.blocker_count || 0} | ${sprint.critical_count || 0} | ${sprint.high_count || 0} | ${sprint.medium_count || 0} | ${total} |`;
  }).join('\n');

  // Calculate sprint-over-sprint change
  const recentSprint = sprintData[0];
  const previousSprint = sprintData[1];
  const recentTotal = (recentSprint.blocker_count || 0) + (recentSprint.critical_count || 0) + (recentSprint.high_count || 0);
  const previousTotal = (previousSprint?.blocker_count || 0) + (previousSprint?.critical_count || 0) + (previousSprint?.high_count || 0);
  const sprintChange = calculatePercentageChange(recentTotal, previousTotal);

  return `
═══════════════════════════════════════════════════════════════════════════════
🐛 HISTORICAL DEFECT CONTEXT (Last 6 Sprints - Jira DirectDB)
═══════════════════════════════════════════════════════════════════════════════

**Project**: ${projectName}
**Data Source**: PostgreSQL (jira_defect_data table)
**Sprint Range**: ${sprintData[sprintData.length - 1]?.sprint_name} → ${recentSprint.sprint_name} (${sprintData.length} sprints)
**Data as of**: ${new Date().toISOString().split('T')[0]}
${currentDefects ? `\n**Current Production State**: ${currentDefects.critical_severity ?? 0} Critical | ${currentDefects.high_severity ?? 0} High | ${currentDefects.medium_severity ?? 0} Medium | ${currentDefects.low_severity ?? 0} Low (Total Open: ${currentDefects.total_open_defects ?? 0})` : ''}

**Sprint-over-Sprint Trend**:
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
| Sprint | Blocker | Critical | High | Medium | Total |
|--------|---------|----------|------|--------|-------|
${sprintTable}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

**Sprint-over-Sprint Change**: ${sprintChange > 0 ? '+' : ''}${sprintChange.toFixed(1)}% ${getTrendEmoji(sprintChange)}

**Current Status**:
- Critical/Blocker: ${recentSprint.blocker_count != null && recentSprint.critical_count != null ? recentSprint.blocker_count + recentSprint.critical_count : 'N/A'}
- High: ${recentSprint.high_count ?? 'N/A'}
- Consecutive sprints with 0 Critical/Blocker: ${countConsecutiveZeroCritical(sprintData)}

**COLUMN INTERPRETATION GUIDE**:
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
- **Blocker/Critical**: Production-impacting severity. ANY count >0 = immediate attention. Consecutive 0s = positive achievement to celebrate.
- **High**: Core functionality broken with workaround. 3+ in a sprint = sprint planning priority.
- **Medium**: Edge cases and minor issues. Rising medium count = quality erosion signal.
- **Total**: Overall defect load. Sprint-over-sprint increase with stable velocity = regression in quality gates.

**Resolution Analysis**: Compare Total column across sprints — a flat or rising total despite active development means defect creation outpaces resolution. Calculate implied resolution rate: if Total drops sprint-over-sprint, the team is net-resolving.

**Aging Signal**: If the same defect count persists for 3+ sprints with 0 Blocker/Critical, the remaining defects are likely low-priority items sitting in backlog — note this as backlog hygiene issue, not active quality risk.

**QA vs Production**: The tool response (below) may contain environment-specific data. QA defects are leading indicators — a spike in QA criticals predicts production incidents 1-2 sprints ahead.

⚠️ The domain guidance (above) covers analytical approach and sprint correlation. Use THIS section only for interpreting column values.
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
`;
}

/**
 * Helper: Count consecutive sprints with 0 critical defects
 */
function countConsecutiveZeroCritical(sprintData: any[]): number {
  let count = 0;
  for (const sprint of sprintData) {
    if ((sprint.blocker_count || 0) + (sprint.critical_count || 0) === 0) {
      count++;
    } else {
      break;
    }
  }
  return count;
}

/**
 * Format Code Quality historical context for LLM prompt
 */
function formatCodeQualityHistoricalContext(
  qualityData: any,
  projectName: string,
  snykSprintMetrics?: any[],
  perSprintCoverage?: Array<{ sprint_name: string; coverage: number }> | null
): string {
  // qualityData structure: { metrics: {...}, sprintMetrics: { sprintMetrics: [...], error?: string } }
  console.log(`[HistoricalContext:SonarQube] ${projectName}: qualityData=${qualityData ? 'present' : 'null'}, sprintMetrics=${qualityData?.sprintMetrics?.sprintMetrics?.length ?? 'missing'} sprints, snykSprintMetrics=${snykSprintMetrics?.length ?? 0} rows`);

  if (!qualityData || !qualityData.sprintMetrics || !qualityData.sprintMetrics.sprintMetrics) {
    console.log(`[HistoricalContext:SonarQube] ${projectName}: INSUFFICIENT — qualityData.sprintMetrics.sprintMetrics is ${qualityData?.sprintMetrics?.sprintMetrics === undefined ? 'undefined' : 'null'}`);
    return `\n[Historical context: Insufficient SonarQube data for ${projectName}]`;
  }

  const sprintMetricsArray = qualityData.sprintMetrics.sprintMetrics;
  if (!Array.isArray(sprintMetricsArray) || sprintMetricsArray.length === 0) {
    console.log(`[HistoricalContext:SonarQube] ${projectName}: EMPTY — sprintMetricsArray has ${sprintMetricsArray?.length ?? 0} items`);
    return `\n[Historical context: No sprint metrics available for ${projectName}]`;
  }

  const sprintMetrics = sprintMetricsArray.slice(0, 6);  // Last 6 sprints for trend analysis

  // Build sprint table using ACTUAL fields from CodeQualitySprintRow
  // Fields available: sprint_name, sprint_end_date, coverage, blocker_vulnerabilities,
  //   critical_vulnerabilities, high_vulnerabilities, others_vulnerabilities, blocker_critical_vulnerabilities
  // Fields NOT available per-sprint: bugs, code_smells (only exist as current snapshots — omitted to prevent hallucination)
  const sprintTable = sprintMetrics.map((sprint: any) => {
    const perSprintCov = perSprintCoverage?.find((c: any) => c.sprint_name === sprint.sprint_name);
    // perSprintCov.coverage may be null (no recorded_at <= sprint.end_date) → fall back to static snapshot
    const coverage = (perSprintCov?.coverage != null) ? `${perSprintCov.coverage}%` : (sprint.coverage != null ? `${sprint.coverage}%` : 'N/A');
    return `| ${sprint.sprint_name || 'N/A'} | ${sprint.blocker_vulnerabilities ?? 0} | ${sprint.critical_vulnerabilities ?? 0} | ${sprint.high_vulnerabilities ?? 0} | ${sprint.others_vulnerabilities ?? 0} | ${coverage} |`;
  }).join('\n');

  // E5: Detect stagnant/growing vulnerability debt from per-sprint SonarQube data
  // Uses blocker+critical counts (available per-sprint) as proxy for "debt not being addressed"
  let debtFlagSection = '';
  const criticalCounts = sprintMetrics
    .map((r: any) => Number(r.blocker_vulnerabilities ?? 0) + Number(r.critical_vulnerabilities ?? 0));
  const nonZeroCritical = criticalCounts.filter((v: number) => v > 0);
  if (nonZeroCritical.length >= 3) {
    const maxCount = Math.max(...criticalCounts);
    const minCount = Math.min(...criticalCounts);
    const lastCount = criticalCounts[criticalCounts.length - 1] ?? 0;
    const firstCount = criticalCounts[0] ?? 0;
    const isGrowing = lastCount > firstCount * 1.05;
    const isStagnant = !isGrowing && (maxCount - minCount) / Math.max(maxCount, 1) < 0.05;
    if (isGrowing) {
      debtFlagSection = `\n🔴 GROWING VULNERABILITY DEBT FLAG: Blocker+Critical SonarQube vulnerability count increased ${firstCount} → ${lastCount} (+${((lastCount - firstCount) / Math.max(firstCount, 1) * 100).toFixed(0)}%) over ${criticalCounts.length} sprints. Security debt accelerating — remediation stories absent or insufficient.`;
    } else if (isStagnant) {
      debtFlagSection = `\n⚠️ STAGNANT VULNERABILITY DEBT FLAG: Blocker+Critical SonarQube vulnerability count flat over ${criticalCounts.length} sprints (range: ${minCount}–${maxCount}). Remediation stories likely absent from sprint backlog.`;
    }
  }

  // Build Snyk library vulnerability section (only if data exists with non-zero values)
  let snykSection = '';
  if (Array.isArray(snykSprintMetrics) && snykSprintMetrics.length > 0) {
    const hasNonZeroData = snykSprintMetrics.some(
      (s: any) => (s.blocker || 0) + (s.critical || 0) + (s.high || 0) + (s.others || 0) > 0
    );
    if (hasNonZeroData) {
      const snykTable = snykSprintMetrics.slice(0, 6).map((sprint: any) => {
        return `| ${sprint.sprint_name || 'N/A'} | ${sprint.critical || 0} | ${sprint.high || 0} | ${sprint.others || 0} |`;
      }).join('\n');

      snykSection = `

📦 LIBRARY VULNERABILITY TRENDS (Last 6 Sprints - Snyk DirectDB)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
| Sprint   | Critical | High | Others |
|----------|----------|------|--------|
${snykTable}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`;
    }
  }

  return `
═══════════════════════════════════════════════════════════════════════════════
📝 HISTORICAL CODE QUALITY CONTEXT (Last 6 Sprints - SonarQube DirectDB)
═══════════════════════════════════════════════════════════════════════════════

**Project**: ${projectName}
**Data Source**: PostgreSQL (sprint_sonarqube_metrics + sprint_snyk_metrics tables)
**Sprint Range**: Last 6 sprints
**Data as of**: ${new Date().toISOString().split('T')[0]}

**Sprint-over-Sprint Vulnerability & Coverage Metrics**:
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
| Sprint   | Blocker Vulns | Critical Vulns | High Vulns | Other Vulns | Coverage |
|----------|---------------|----------------|------------|-------------|----------|
${sprintTable}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

⚠️ IMPORTANT: This table tracks ONLY vulnerability severity counts and coverage per sprint. Bugs and Code Smells are NOT tracked per-sprint — no historical trend data exists for them. Do NOT claim bugs or code smells "increased" or "decreased" across sprints. Report bugs and code smells ONLY as current counts from the tool response, without any trend claims.
${debtFlagSection}${snykSection}

**COLUMN INTERPRETATION GUIDE**:
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
- **Blocker/Critical/High Vulns**: SonarQube static analysis security findings per sprint. A non-zero Blocker count blocks deployment. Flat counts across 3+ sprints = stagnant debt (the flag above confirms this if present).
- **Others Vulns**: Medium+Low combined. Rising "Others" with flat Critical = new code introducing minor issues without addressing major ones.
- **Coverage**: Test coverage %. Drop during high-velocity sprint = missing tests shipped with new code. Coverage <60% in any sprint is Red.
- **Security Rating "Not Configured"**: If this appears in the tool response, count how many consecutive sprints it spans. 1-2 sprints = oversight. 3+ sprints = systematic scanning gap — frame as organizational risk, not a technical issue.

**Bugs and Code Smells**: These are NOT tracked per-sprint — only current snapshots exist. Do NOT claim bugs "increased" or "decreased" across sprints. If the current snapshot shows high code smell counts alongside stagnant vulnerability counts, note that both code quality AND security debt are accumulating.

**Sprint Allocation Check**: The sprint context (if present) shows work categories. If no "maintenance" or "tech-debt" category appears alongside persistent quality issues, explicitly note that remediation work is absent from sprint planning.

⚠️ The domain guidance (above) covers analytical approach and sprint correlation. Use THIS section only for interpreting column values.
📦 NOTE: SonarQube "Vulnerabilities" = code-level issues found by static analysis (Blocker/Critical/High/Others severity). Snyk "Library Vulnerabilities" = CVEs in third-party dependencies. Both matter for holistic code quality — rising Critical counts signal urgent action.
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
`;
}

/**
 * Format Snyk historical context for LLM prompt
 */
function formatSnykHistoricalContext(snykData: any, projectName: string): string {
  // Actual structure: { issueCount: { total_count_dict, comprehensive }, weeklyTrend, monthlyTrend, topVulnerabilities, metadata }
  const counts = snykData.issueCount?.total_count_dict;
  const comprehensive = snykData.issueCount?.comprehensive;
  const weeklyRows = snykData.weeklyTrend || [];

  console.log(`[HistoricalContext:Snyk] ${projectName}: counts=${counts ? 'present' : 'null'}, comprehensive=${comprehensive ? 'present' : 'null'}, ${weeklyRows.length} weekly rows, critical=${counts?.critical || 0}, high=${counts?.major || 0}`);

  if (!counts) {
    console.log(`[HistoricalContext:Snyk] ${projectName}: Insufficient data — issueCount.total_count_dict is ${snykData.issueCount ? 'missing from issueCount' : 'issueCount itself is missing'}`);
    return `\n[Historical context: Insufficient Snyk data for ${projectName}]`;
  }

  const weeklyTable = weeklyRows.slice(0, 4).map((week: any) => {
    return `| ${week.week_start} | ${week.new_issues} | ${week.critical} | ${week.high} | ${week.avg_cvss || 'N/A'} |`;
  }).join('\n') || '| No weekly data available |';

  const totalVulns = (counts.critical || 0) + (counts.major || 0);

  return `
═══════════════════════════════════════════════════════════════════════════════
🔒 HISTORICAL VULNERABILITY CONTEXT (Last 90 Days - Snyk DirectDB)
═══════════════════════════════════════════════════════════════════════════════

**Project**: ${projectName}
**Data Source**: PostgreSQL (code_vulnerabilities table)
**Analysis Period**: Last 90 days
**Data as of**: ${new Date().toISOString().split('T')[0]}

**Current State**:
- Total CRITICAL+HIGH: ${totalVulns}
- CRITICAL: ${counts.critical || 0}
- HIGH: ${counts.major || 0}
- Fixable: ${comprehensive?.fixable_count || 'N/A'} (${comprehensive?.fixable_count && totalVulns > 0 ? ((comprehensive.fixable_count / totalVulns) * 100).toFixed(1) : 'N/A'}%)

**Weekly Trend (New Vulnerabilities)**:
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
| Week Start | New Issues | CRITICAL | HIGH | Avg CVSS |
|------------|------------|----------|------|----------|
${weeklyTable}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

**COLUMN INTERPRETATION GUIDE**:
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
- **New Issues**: Newly discovered vulnerabilities in that week. Rising weekly count = new code introducing new vulnerable dependencies or scanner finding deeper issues.
- **CRITICAL/HIGH**: Severity breakdown of new issues. A week with 0 new Critical but high total = medium/low churn (less urgent).
- **Avg CVSS**: Average severity score for the week. Rising avg CVSS = increasingly severe new discoveries.
- **Fixable Count** (Current State above): ${comprehensive?.fixable_count || 0} of ${totalVulns} are fixable via version upgrades. This is the single highest-value metric — fixable vulnerabilities are single sprint stories requiring no code changes. State this explicitly as a quick win.

**Package Version**: The tool response (below) contains individual vulnerability rows with package_name AND package_version. ALWAYS include package_version alongside package_name in your findings — "lodash@4.17.15" is actionable, "lodash" alone is not. When multiple vulnerabilities share the same package+version, group them as a single upgrade action.

**Exploit Maturity**: The tool response rows include exploit_maturity. Prioritize "mature" (actively exploited) over "proof-of-concept" over "no-known-exploit" — a CRITICAL with no known exploit is less urgent than a HIGH with mature exploits.

**Medium/Low Not Shown**: The historical context filters to CRITICAL+HIGH. The tool response may contain Medium/Low. Note the total count including all severities for complete picture, but focus analysis on Critical+High.

⚠️ The domain guidance (above) covers analytical approach and sprint correlation. Use THIS section only for interpreting column values.
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
`;
}

/**
 * Format Qualys vulnerability historical context for LLM prompt
 */
function formatVulnerabilityHistoricalContext(vulnData: any, projectName: string): string {
  if (!vulnData || !vulnData.summary) {
    return `\n[Historical context: Insufficient vulnerability data for ${projectName}]`;
  }

  const { summary } = vulnData;

  let contextStr = `
═══════════════════════════════════════════════════════════════════════════════
🛡️ HISTORICAL INFRASTRUCTURE VULNERABILITY CONTEXT (Qualys DirectDB)
═══════════════════════════════════════════════════════════════════════════════

**Platform**: ${projectName}
**Data Source**: PostgreSQL (vulnerability_findings table)

**Current State**:
- Total Open: ${summary.totalOpen}
- Trend vs Last Month: ${summary.trendDirection && summary.trendDirection !== 'undefined' ? `${summary.trendVsLastMonth > 0 ? '+' : ''}${summary.trendVsLastMonth} (${summary.trendDirection})` : 'N/A (lite mode — trend query skipped for performance)'}
- CRITICAL: ${summary.severityBreakdown?.critical || 0}
- HIGH: ${summary.severityBreakdown?.high || 0}`;

  // Add aging breakdown table if data available
  // agingBreakdown is AgeBucketData[] — iterate by label ("0-60 days", "60-90 days", "90+ days")
  // VERIFIED: agingBreakdown IS populated in liteMode=true (Q10-Aging runs in essential queries)
  // Severity counts (bucket.critical etc.) are correctly computed by VulnerabilityMetricsClient
  if (vulnData.agingBreakdown?.length) {
    const hasData = vulnData.agingBreakdown.some((b: any) => b.total > 0);
    if (hasData) {
      contextStr += `\n\n━━━ VULNERABILITY AGING (Days Open) ━━━\n`;
      contextStr += `| Age Bucket | Total | Critical | High | Priority |\n|------------|-------|----------|------|----------|\n`;
      for (const bucket of vulnData.agingBreakdown) {
        const priority = bucket.label === "90+ days" ? "🔴 Critical Debt" : bucket.label === "60-90 days" ? "Address" : "Monitor";
        contextStr += `| ${bucket.label} | ${bucket.total ?? 0} | ${bucket.critical ?? 0} | ${bucket.high ?? 0} | ${priority} |\n`;
      }
    }
  }
  // Add location breakdown if available
  // VERIFIED: vulnerabilitiesByLocation is NOT populated in liteMode=true (locationVulnQuery disabled)
  // The ?.length guard correctly skips this block when empty — no change to liteMode call needed.
  if (vulnData.vulnerabilitiesByLocation?.length) {
    const topLocations = vulnData.vulnerabilitiesByLocation.slice(0, 5);
    contextStr += `\nTop Affected Servers: ` + topLocations.map((l: any) => `${l.location}: ${l.total}`).join(' | ');
  }

  contextStr += `

**HOW TO USE THIS HISTORICAL DATA**:
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Use this historical data to:
- Form additional insights and recommendations
- Identify trends and patterns
- Provide context for current findings

Note: Current data from tool response is the PRIMARY answer.
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

**ANALYSIS INSTRUCTIONS FOR LLM**:
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
1. **Trend Analysis**: ${summary.trendDirection && summary.trendDirection !== 'undefined' ? `Mention ${summary.trendDirection} trend (${summary.trendVsLastMonth} vs last month)` : 'Trend data not available in lite mode — focus on current severity + aging snapshot'}
2. **Prioritize**: Focus on CRITICAL and HIGH severity issues
3. **Set Targets**: Specific remediation goals
4. **Prioritize Actions**: Label recommendations as [HIGH IMPACT], [MEDIUM IMPACT], or [LOW IMPACT]

⚠️ USE THIS DATA: Severity breakdown and aging buckets pre-calculated. Use exact counts from summary. CRITICAL > HIGH (more = worse).
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
`;

  return contextStr;
}

/**
 * Formats remediation plan context data into an LLM-readable context block.
 * This is the infrastructure equivalent of formatSprintContextBrief() — it adds
 * velocity and backlog clearance math that the MCP tool response does NOT contain.
 *
 * Format varies by mode to inject only complementary data:
 * - All modes: velocity header (avg fix days, fix rate)
 * - snapshot/trends: + backlog clearance table (OS/NON-OS months-to-clear)
 * - instances: + aggregate severity summary (fleet-wide totals)
 * - assets/footprint/supportability: velocity only
 */
function formatRemediationPlanContext(
  ctx: RemediationPlanContext | null,
  scopeLabel: string,
  mode: string,
): string | null {
  if (!ctx || !ctx.velocity) return null;

  const v = ctx.velocity;
  // Skip if velocity data is essentially empty (no fixes in 6 months)
  if (v.avgFixedPerMonth === 0 && v.fixedLast30d === 0 && v.fixedLast90d === 0) return null;

  let str = `
═══════════════════════════════════════════════════════════════════════════
REMEDIATION PLAN CONTEXT (Infrastructure Patching Velocity)
Scope: ${scopeLabel} | Mode: ${mode}
═══════════════════════════════════════════════════════════════════════════

--- REMEDIATION VELOCITY (Last 6 Months) ---
- Avg Fix Time: ${v.avgFixDays} days (Critical: ${v.avgCriticalFixDays}d, High: ${v.avgHighFixDays}d)
- Fixed Last 30 Days: ${v.fixedLast30d.toLocaleString()} | Last 90 Days: ${v.fixedLast90d.toLocaleString()}
- Avg Fix Rate: ${v.avgFixedPerMonth.toLocaleString()}/month`;

  // Snapshot + Trends: add backlog clearance math (OS/NON-OS months-to-clear)
  if ((mode === 'snapshot' || mode === 'trends') && ctx.backlogByCat && ctx.backlogByCat.length > 0) {
    str += `\n\n--- BACKLOG CLEARANCE BY VULNERABILITY CATEGORY ---
| Category | Open | Critical | High | >90d | Fixed/Mo | Months to Clear |
|----------|------|----------|------|------|----------|-----------------|`;
    for (const row of ctx.backlogByCat) {
      const mtc = row.monthsToClear >= 9999 ? 'N/A (no fixes)' : `~${row.monthsToClear}`;
      str += `\n| ${row.category} | ${row.openCount.toLocaleString()} | ${row.critical.toLocaleString()} | ${row.high.toLocaleString()} | ${row.over90d.toLocaleString()} | ${row.avgFixMonth.toLocaleString()} | ${mtc} |`;
    }
    str += `\n
NOTE: "Other" category = WIZ cloud/container findings (LIBRARY, FILE_PATH, PACKAGE types) — same remediation pattern as NON-OS (per-package updates). Cloud Engineering team owns these. Group with NON-OS for remediation planning.

USE THIS DATA: The MCP tool response has per-row breakdown (Source, ServerType, Severity, etc.).
This context ADDS backlog clearance math that the tool does NOT return.
Calculate months-to-clear per category. State OS vs NON-OS vs Other remediation ownership.
OS patching = Infrastructure/Ops team. NON-OS patching = Application/Dev teams. Other (WIZ) = Cloud Engineering team.`;
  }

  // Instances: add aggregate severity context (fleet-wide totals for per-server comparison)
  if (mode === 'instances' && ctx.severitySummary) {
    const ss = ctx.severitySummary;
    const over90dPct = ss.totalOpen > 0 ? ((ss.over90d / ss.totalOpen) * 100).toFixed(1) : '0';
    str += `\n\n--- AGGREGATE VULNERABILITY CONTEXT (for per-server data below) ---
- Total Open: ${ss.totalOpen.toLocaleString()} | Critical: ${ss.critical.toLocaleString()} | High: ${ss.high.toLocaleString()} | Medium: ${ss.medium.toLocaleString()}
- Over 90 Days Old: ${ss.over90d.toLocaleString()} (${over90dPct}%)
- OS Vulnerabilities: ${ss.osOpen.toLocaleString()} | NON-OS: ${ss.nonOsOpen.toLocaleString()}

USE THIS DATA: The MCP tool response has per-server instance data (RiskScore, Critical90+, etc.).
This context ADDS the fleet-wide totals for comparison. Use these to calculate what % of total
risk each server represents. Reference velocity data to estimate remediation timelines.`;
  }

  return str;
}

/**
 * Generates LLM-powered insights for team comparison
 * @param teams - Array of team comparison data
 * @param modelName - The model to use for generation
 * @returns Array of LLM-generated insights
 */
async function generateLLMInsightsForTeamComparison(
  teams: TeamComparisonData[],
  modelName: string
): Promise<ComparisonInsight[]> {
  console.log(`[generateLLMInsightsForTeamComparison] Starting LLM insight generation for ${teams.length} teams`);

  try {
    // Prepare team data summary for LLM
    const teamSummaries = teams.map(team => ({
      name: team.application_name || team.team_name,
      consistency_score: team.consistency_score.toFixed(1),
      avg_velocity: team.avg_velocity.toFixed(1),
      velocity_variance: team.velocity_variance_pct.toFixed(1),
      sprint_count: team.sprint_count,
      feature_work_pct: team.work_distribution.feature_pct,
      maintenance_work_pct: team.work_distribution.maintenance_pct,
      defect_work_pct: team.work_distribution.defect_pct,
      balance_score: team.work_distribution.balance_score,
    }));

    const systemPrompt = `You are a sprint analytics expert. Analyze team comparison data and provide actionable insights.
Always respond with a valid JSON array containing exactly 3 insight objects.
Each insight must have: type ("positive", "warning", or "neutral"), title (2-4 words), description (1-2 sentences with specific numbers).`;

    const userPrompt = `Analyze this sprint team comparison data:

TEAM DATA:
${JSON.stringify(teamSummaries, null, 2)}

METRICS:
- consistency_score: Higher is better (0-100), measures sprint velocity stability
- avg_velocity: Average story points completed per sprint
- velocity_variance: Lower is better (%), measures sprint-to-sprint variation
- feature_work_pct: Percentage of work on new features
- balance_score: Higher means more balanced work distribution

Provide exactly 3 insights focusing on:
1. Performance leadership - which team leads and why
2. Areas of concern - any warning signs in the data
3. Improvement opportunity - actionable recommendation

Return ONLY a JSON array like:
[
  {"type": "positive", "title": "Performance Leader", "description": "Team X leads with 85.2 consistency score..."},
  {"type": "warning", "title": "High Variance", "description": "Team Y shows 45% velocity variance..."},
  {"type": "neutral", "title": "Balance Opportunity", "description": "Consider shifting 10% from maintenance..."}
]`;

    const model = getModelForAgent(modelName as SupportedModel);
    console.log(`[generateLLMInsightsForTeamComparison] Calling LLM with model: ${modelName}`);

    const { text } = await generateText({
      model,
      system: systemPrompt,
      prompt: userPrompt,
    });

    console.log(`[generateLLMInsightsForTeamComparison] LLM response received: ${text.substring(0, 200)}...`);

    // Extract JSON array from response using regex (handles markdown wrapping)
    const jsonMatch = text.match(/\[[\s\S]*\]/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);

      if (Array.isArray(parsed) && parsed.length > 0) {
        const insights = parsed.slice(0, 3).map((item: any) => ({
          type: item.type || 'neutral',
          title: item.title || 'Insight',
          description: item.description || '',
        }));
        console.log(`[generateLLMInsightsForTeamComparison] Successfully parsed ${insights.length} LLM insights`);
        return insights;
      }
    }

    console.warn('[generateLLMInsightsForTeamComparison] Failed to parse LLM response, using fallback');
    return generateFallbackInsights(teams);
  } catch (error) {
    console.error('[generateLLMInsightsForTeamComparison] LLM generation failed:', error);
    return generateFallbackInsights(teams);
  }
}

/**
 * Generates fallback insights when LLM fails
 */
function generateFallbackInsights(teams: TeamComparisonData[]): ComparisonInsight[] {
  if (teams.length < 2) return [];

  const byConsistency = [...teams].sort((a, b) => b.consistency_score - a.consistency_score);
  const leader = byConsistency[0]!;
  const laggard = byConsistency[byConsistency.length - 1]!;

  return [
    {
      type: 'positive',
      title: 'Key Finding',
      description: `${leader.application_name || leader.team_name} leads with ${leader.consistency_score.toFixed(1)} consistency score (±${leader.velocity_variance_pct.toFixed(1)}% variance).`,
    },
    {
      type: 'neutral',
      title: 'Work Distribution',
      description: `Teams show varied work distribution patterns. Review feature vs maintenance allocation for optimization opportunities.`,
    },
  ];
}

// =============================================================================
// OVERVIEW FORMAT HELPER: Converts JSON objects to readable bullet points
// =============================================================================
/**
 * Formats an overview value to a readable string.
 * Handles the case where LLM returns JSON object instead of bullet points.
 *
 * @param overview - The overview value (string, object, or any)
 * @returns A formatted string with bullet points
 */
function formatOverviewToString(overview: unknown): string {
  // If already a string, return as-is
  if (typeof overview === 'string') {
    return overview;
  }

  // If null/undefined, return empty string
  if (overview === null || overview === undefined) {
    return '';
  }

  // If object, convert to bullet points
  if (typeof overview === 'object') {
    try {
      // Convert object keys to bullet points
      const entries = Object.entries(overview as Record<string, unknown>);
      if (entries.length === 0) {
        return '';
      }

      return entries.map(([key, value]) => {
        // Format key: convert snake_case/camelCase to Title Case
        const formattedKey = key
          .replace(/_/g, ' ')
          .replace(/([a-z])([A-Z])/g, '$1 $2')
          .replace(/\b\w/g, c => c.toUpperCase());

        // Format value: stringify if object, otherwise use as-is
        let formattedValue: string;
        if (typeof value === 'object' && value !== null) {
          formattedValue = JSON.stringify(value);
        } else {
          formattedValue = String(value ?? '');
        }

        return `- **${formattedKey}**: ${formattedValue}`;
      }).join('\n');
    } catch {
      // Fallback to JSON stringify if parsing fails
      return JSON.stringify(overview, null, 2);
    }
  }

  // Fallback for other types
  return String(overview);
}

// =============================================================================
// SEVERITY SORTING UTILITIES: Auto-detect severity columns and prioritize critical items
// =============================================================================

const MAX_ROWS_FOR_LLM = 300;

/**
 * Severity weight mapping (lower = more critical = sort first)
 * Covers common severity/priority values from Snyk, Jira, SonarQube, etc.
 */
const SEVERITY_WEIGHTS: Record<string, number> = {
  // Critical tier (weight 1)
  'critical': 1, 'CRITICAL': 1, 'Critical': 1,
  'blocker': 1, 'BLOCKER': 1, 'Blocker': 1,
  'p1': 1, 'P1': 1,
  // High tier (weight 2)
  'high': 2, 'HIGH': 2, 'High': 2,
  'major': 2, 'MAJOR': 2, 'Major': 2,
  'p2': 2, 'P2': 2,
  // Medium tier (weight 3)
  'medium': 3, 'MEDIUM': 3, 'Medium': 3,
  'moderate': 3, 'MODERATE': 3, 'Moderate': 3,
  'p3': 3, 'P3': 3,
  // Low tier (weight 4)
  'low': 4, 'LOW': 4, 'Low': 4,
  'minor': 4, 'MINOR': 4, 'Minor': 4,
  'p4': 4, 'P4': 4,
  // Info tier (weight 5)
  'info': 5, 'INFO': 5, 'Info': 5,
  'trivial': 5, 'TRIVIAL': 5, 'Trivial': 5,
  'p5': 5, 'P5': 5,
};

/**
 * Detects if a table has a severity/priority column.
 * Returns the column name if found, null otherwise.
 */
const detectSeverityColumn = (
  headers: string[],
  rows: Record<string, any>[],
): string | null => {
  // Check headers for severity/priority fields
  for (const header of headers) {
    const lowerHeader = header.toLowerCase();
    if (lowerHeader.includes('severity') || lowerHeader.includes('priority')) {
      return header;
    }
  }

  // Check first row's keys as fallback (for tables without explicit headers)
  if (rows.length > 0 && rows[0]) {
    const firstRow = rows[0];
    for (const key of Object.keys(firstRow as object)) {
      const lowerKey = key.toLowerCase();
      if (lowerKey.includes('severity') || lowerKey.includes('priority')) {
        return key;
      }
    }
  }

  return null;
};

/**
 * Gets the sort weight for a severity value.
 * Lower weight = higher priority = sorted first.
 */
const getSeverityWeight = (value: any): number => {
  if (value === null || value === undefined) return 999;
  const strValue = String(value).trim();
  return SEVERITY_WEIGHTS[strValue] ?? SEVERITY_WEIGHTS[strValue.toLowerCase()] ?? 100;
};

/**
 * Sorts rows by severity (critical first) and truncates to maxRows.
 * Only sorts if a severity column is detected - otherwise uses original order.
 *
 * @param rows - Array of row objects
 * @param headers - Array of column headers
 * @param maxRows - Maximum rows to return (default: MAX_ROWS_FOR_LLM)
 * @returns Sorted and truncated rows array
 */
const sortAndTruncateBySeverity = (
  rows: Record<string, any>[],
  headers: string[],
  maxRows: number = MAX_ROWS_FOR_LLM,
): Record<string, any>[] => {
  if (rows.length <= maxRows) {
    return rows; // No truncation needed
  }

  const severityColumn = detectSeverityColumn(headers, rows);

  if (severityColumn) {
    // Sort by severity (critical/high first), then truncate
    const sorted = [...rows].sort((a, b) => {
      const weightA = getSeverityWeight(a[severityColumn]);
      const weightB = getSeverityWeight(b[severityColumn]);
      return weightA - weightB;
    });
    console.log(`[sortAndTruncateBySeverity] Sorted by "${severityColumn}", truncating ${rows.length} → ${maxRows} rows`);
    return sorted.slice(0, maxRows);
  }

  // No severity column detected - use original order
  console.log(`[sortAndTruncateBySeverity] No severity column detected, using original order for truncation`);
  return rows.slice(0, maxRows);
};

// =============================================================================
// ERROR CATEGORIZATION: Classify server errors for user-friendly messaging
// =============================================================================

type ErrorCategory =
  | 'service_not_configured'  // Project exists but service not set up
  | 'project_not_found'       // Project name doesn't match any known project
  | 'api_failure'             // External API call failed
  | 'validation_error'        // Invalid input parameters
  | 'timeout'                 // Request timed out
  | 'unknown';

interface CategorizedError {
  category: ErrorCategory;
  userMessage: string;
  actionSuggestion: string;
}

/**
 * Extract project name from server error message.
 * Matches patterns like "Project 'Abc'" or "project 'Abc'".
 */
function extractProjectName(errorMsg: string | null | undefined): string | null {
  if (!errorMsg) return null;
  const match = errorMsg.match(/[Pp]roject\s+'([^']+)'/);
  return match && match[1] ? match[1] : null;
}

/**
 * Extract fuzzy match suggestions from server error message.
 * Matches patterns like "Did you mean: 'CPTK' (85%), 'CMDM' (72%)?"
 */
function extractFuzzySuggestions(errorMsg: string | null | undefined): string | null {
  if (!errorMsg) return null;
  const match = errorMsg.match(/Did you mean:\s+([^?]+)\?/);
  return match && match[1] ? match[1].trim() : null;
}

/**
 * Extract service name from server error message.
 * Matches patterns like "configured for Snyk vulnerability scanning".
 */
function extractServiceName(errorMsg: string | null | undefined): string | null {
  if (!errorMsg) return null;
  const match = errorMsg.match(/configured for\s+(\w+)/i);
  return match && match[1] ? match[1] : null;
}

/**
 * Categorize an error message from MCP server for user-friendly display.
 * Patterns derived from server error messages in:
 * - server_snyk.py, server_datadog.py (project not found)
 * - sonar_api.py, jira_api.py, servicenow_api.py (service not configured)
 * - qualys_api.py (validation errors, query errors)
 */
function categorizeServerError(errorMsg: string | null | undefined, toolName: string): CategorizedError {
  const msg = (errorMsg || '').toLowerCase();
  const toolDisplayName = toolName
    .replace(/_/g, ' ')
    .replace(/get |query |for |snyk |datadog |jira |sonar |servicenow |qualys /gi, '')
    .trim() || 'the service';

  // Pattern 1: Service not configured (explicit server message)
  if (msg.includes('not configured') ||
      (msg.includes('does not have') && msg.includes('configured')) ||
      (msg.includes('please contact your') && msg.includes('administrator'))) {

    // Extract details from server message
    const projectName = extractProjectName(errorMsg);
    const serviceName = extractServiceName(errorMsg) || toolDisplayName;

    // Generate user-friendly message with extracted details
    const projectText = projectName ? `Project '${projectName}'` : 'This project';

    return {
      category: 'service_not_configured',
      userMessage: `${projectText} does not have ${serviceName} integration configured. Please contact your administrator to enable this service for the project.`,
      actionSuggestion: 'You can also ask "What projects are available?" to see which services are configured for each project.',
    };
  }

  // Pattern 2: Project not found in mapping
  if (msg.includes('was not found in the project mapping') ||
      msg.includes('no valid project') ||
      msg.includes('project not found') ||
      msg.includes('project(s) not found') ||
      msg.includes('mapping not found')) {

    // Extract details from server message
    const projectName = extractProjectName(errorMsg);
    const fuzzySuggestions = extractFuzzySuggestions(errorMsg);

    // Generate user-friendly message with extracted details
    let userMessage = projectName
      ? `Project '${projectName}' was not found in the project mapping.`
      : 'The specified project was not found in the project mapping.';

    // Add fuzzy suggestions if available
    if (fuzzySuggestions) {
      userMessage += `\n\nDid you mean: ${fuzzySuggestions}?`;
    }

    return {
      category: 'project_not_found',
      userMessage,
      actionSuggestion: 'Please verify the project name, or contact your administrator to add this project to the mapping. You can also ask "What projects are available?" to see valid project names.',
    };
  }

  // Pattern 3: Validation errors
  if (msg.includes('validation error') ||
      msg.includes('missing required') ||
      msg.includes('expected type')) {
    return {
      category: 'validation_error',
      userMessage: `The query could not be processed due to invalid parameters.`,
      actionSuggestion: 'Please rephrase your question or check the project name.',
    };
  }

  // Pattern 3.5: SQL/Database query errors (must come before generic API failures)
  if (msg.includes('syntax error') ||
      msg.includes('UNION/INTERSECT/EXCEPT') ||
      msg.includes('GROUP BY') ||
      msg.includes('column') && msg.includes('does not exist') ||
      msg.includes('LINE ') && msg.includes('DETAIL:') ||
      msg.includes('invalid') && msg.includes('clause')) {
    return {
      category: 'api_failure',
      userMessage: `Unable to process your request due to a technical issue.`,
      actionSuggestion: 'This is likely a temporary database issue. Please try again in a few moments. If the problem persists, contact support.',
    };
  }

  // Pattern 4: API/Database failures
  if (msg.includes('connection') ||
      msg.includes('unavailable') ||
      msg.includes('failed to') ||
      msg.includes('adapter error') ||
      msg.includes('query execution failed') ||
      msg.includes('sql agent')) {
    return {
      category: 'api_failure',
      userMessage: `Unable to retrieve data from ${toolDisplayName} at this time.`,
      actionSuggestion: 'This may be a temporary issue. Please try again in a few moments.',
    };
  }

  // Pattern 5: Timeout
  if (msg.includes('timeout') || msg.includes('timed out')) {
    return {
      category: 'timeout',
      userMessage: `The request took too long to complete.`,
      actionSuggestion: 'Please try a more specific query or narrow the time range.',
    };
  }

  // Default: Unknown error
  return {
    category: 'unknown',
    userMessage: errorMsg || `An error occurred while retrieving data from ${toolDisplayName}.`,
    actionSuggestion: 'Please try again. If the issue persists, contact support.',
  };
}

/**
 * Format a categorized error into a user-friendly response string.
 */
function formatErrorResponse(error: CategorizedError, projectName?: string): string {
  const displayName = projectName || 'the requested project';

  // Map error category to descriptive status icon and text
  let statusIcon = '⚠️';
  let statusText = 'Error';

  switch (error.category) {
    case 'project_not_found':
      statusIcon = '❓';
      statusText = 'Unknown Project';
      break;
    case 'service_not_configured':
      statusIcon = '⚙️';
      statusText = 'Not Configured';
      break;
    case 'timeout':
      statusIcon = '⏱️';
      statusText = 'Timeout';
      break;
    case 'api_failure':
      statusIcon = '⚠️';
      statusText = 'Service Error';
      break;
    case 'validation_error':
      statusIcon = '⚠️';
      statusText = 'Invalid Input';
      break;
    // 'unknown' uses default ⚠️ Error
  }

  return `### ${displayName}:
Status: ${statusIcon} ${statusText}

**What happened:**
${error.userMessage}

**What you can do:**
${error.actionSuggestion}
`;
}

// =============================================================================
// BUG FIX HELPERS: Display Name and Status Validation
// =============================================================================

// Known acronyms to preserve in uppercase during display name formatting
const KNOWN_ACRONYMS = ['CMDM', 'SFDC', 'CPTK', 'API', 'UI', 'AWS', 'EKS', 'AEM', 'CRM', 'NWRI', 'MDM', 'OTC', 'BF', 'CA', 'US'];

// Lazy-loaded project mapping cache (populated on first use)
let projectMappingCache: Record<string, any> | null = null;

/**
 * Lazily loads the project mapping from file.
 * Cached for performance - only loaded once per process.
 */
const getProjectMapping = (): Record<string, any> => {
  if (projectMappingCache === null) {
    try {
      // Dynamic import to avoid circular dependencies
      const projectMapping = require('../../data/projectMapping.json');
      projectMappingCache = projectMapping || {};
    } catch (e) {
      console.warn('[getProjectMapping] Failed to load projectMapping.json:', e);
      projectMappingCache = {};
    }
  }
  return projectMappingCache ?? {};
};

/**
 * Converts a project key to a display-friendly name.
 * Handles org prefixes, hyphens, underscores, and preserves known acronyms.
 *
 * @example "demo/bookfairs-cptk" → "Bookfairs CPTK"
 * @example "cmdm-org-wrapper" → "CMDM Org Wrapper"
 */
const formatKeyAsDisplayName = (key: string): string => {
  if (!key) return key;

  // Remove org prefix (e.g., "demo/")
  let name = key.includes('/') ? key.split('/').pop()! : key;

  // Replace hyphens/underscores with spaces
  name = name.replace(/[-_]/g, ' ');

  // Title case each word, preserve known acronyms
  return name.split(' ').map(word => {
    const upper = word.toUpperCase();
    if (KNOWN_ACRONYMS.includes(upper)) return upper;
    return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
  }).join(' ');
};

/**
 * Formats a project name to its canonical display form.
 * Performs case-insensitive lookup in projectMapping.json to find proper casing.
 *
 * @example formatDisplayName("cmdm") → "CMDM"
 * @example formatDisplayName("bookfairs-cptk") → "Bookfairs CPTK"
 * @example formatDisplayName("schl cmdm") → "CMDM"
 */
const formatDisplayName = (rawName: string): string => {
  if (!rawName) return rawName;

  const projectMapping = getProjectMapping();
  const lowerInput = rawName.toLowerCase().trim();

  // 1. Direct key match (case-insensitive)
  for (const [canonicalKey, config] of Object.entries(projectMapping)) {
    if (canonicalKey.toLowerCase() === lowerInput) {
      // Extract display name from config or format from key
      return (config as any).displayName || formatKeyAsDisplayName(canonicalKey);
    }
  }

  // 2. Synonym match (case-insensitive)
  for (const [canonicalKey, config] of Object.entries(projectMapping)) {
    const synonyms: string[] = (config as any).synonyms || [];
    if (synonyms.some((syn: string) => syn.toLowerCase() === lowerInput)) {
      return (config as any).displayName || formatKeyAsDisplayName(canonicalKey);
    }
  }

  // 3. No match - apply smart formatting to raw input
  return formatKeyAsDisplayName(rawName);
};

/**
 * Gets a display name for the response header.
 * Priority:
 * 1. Use applicationNames array if populated (with canonical formatting)
 * 2. If tool returned valid project name (not the question), use it (with formatting)
 * 3. Generate descriptive name from question keywords
 * 4. Generic fallback
 */
const getDisplayName = (
  applicationNames: string[] | null | undefined,
  fallbackFromTool: string | null | undefined,
  userQuestion: string
): string => {
  // Priority 1: Use extracted applicationNames (with canonical formatting)
  if (applicationNames && applicationNames.length > 0) {
    // Apply formatDisplayName to normalize to canonical casing
    const formattedNames = applicationNames.map(name => formatDisplayName(name));

    if (formattedNames.length === 1 && formattedNames[0]) {
      return formattedNames[0];
    }
    if (formattedNames.length <= 3) {
      return formattedNames.join(", ");
    }
    return `${formattedNames.length} Applications`;
  }

  // Priority 2: If tool returned valid project name (not the question), use it
  if (fallbackFromTool &&
      fallbackFromTool.length < 50 &&
      !fallbackFromTool.includes("?") &&
      fallbackFromTool.toLowerCase() !== userQuestion.toLowerCase().trim()) {
    // Apply formatting to tool-returned name
    return formatDisplayName(fallbackFromTool);
  }

  // Priority 3: Generate descriptive name from question keywords
  const lowerQ = userQuestion.toLowerCase();
  if (lowerQ.includes("frontend")) return "Frontend Applications";
  if (lowerQ.includes("backend")) return "Backend Services";
  if (lowerQ.includes("all apps") || lowerQ.includes("all applications")) return "All Applications";
  if (lowerQ.includes("performance") || lowerQ.includes("latency")) return "Performance Summary";
  if (lowerQ.includes("vulnerabilit")) return "Vulnerability Summary";
  if (lowerQ.includes("bug") || lowerQ.includes("defect")) return "Bug Summary";
  if (lowerQ.includes("top") && (lowerQ.includes("slow") || lowerQ.includes("fast"))) return "Performance Ranking";

  // Priority 4: Generic fallback
  return "Analysis Results";
};

/**
 * Validates status against actual table data thresholds.
 * Uses tool name (not user question) to determine query type for reliable detection.
 *
 * @param tableData - Response data with rows
 * @param toolName - MCP tool name (e.g., "datadog_query_datadog_natural_language")
 * @returns Status color or null if unable to determine
 *
 * Thresholds (from CLAUDE.md):
 * - Performance: >4000ms = Red, >2500ms = Yellow
 * - Vulnerabilities: Any Critical = Red, Any High = Yellow
 * - Bugs: Any Critical/Blocker = Red, 3+ Major/High = Yellow
 */
const validateStatusFromData = (
  tableData: any,
  toolName: string
): "red" | "yellow" | "green" | null => {
  if (!tableData?.rows || tableData.rows.length === 0) return null;

  const rows = tableData.rows;
  const lowerToolName = toolName.toLowerCase();

  // --- Query Type Detection by Tool Name (deterministic) ---
  const isPerformanceQuery = lowerToolName.includes('datadog');
  const isVulnQuery = lowerToolName.includes('snyk') || lowerToolName.includes('qualys');
  const isBugQuery = lowerToolName.includes('jira');
  const isCodeQualityQuery = lowerToolName.includes('sonar');

  // --- Performance Validation (Datadog APM/RUM) --- APM: 500/300ms, RUM: 4000/2500ms
  if (isPerformanceQuery) {
    // APM columns → use 500/300 thresholds
    const apmColumns = ['avg_latency_ms', 'average_latency_ms', 'median_latency_ms', 'p95_latency_ms', 'p99_latency_ms', 'p90_latency_ms', 'p75_latency_ms', 'p50_latency_ms', 'service_latency', 'latency_ms', 'latency', 'response_time_ms', 'value_ms'];
    // RUM columns → use 4000/2500 thresholds
    const rumColumns = ['page_load_time', 'page_latency_time', 'load_time_ms'];

    let maxApmLatency = 0;
    let maxRumLatency = 0;
    let hasApm = false;
    let hasRum = false;

    for (const row of rows) {
      // Check RUM-specific columns first
      for (const col of rumColumns) {
        const value = row[col] ?? row[col.toLowerCase()] ?? row[col.toUpperCase()];
        if (value !== undefined && value !== null) {
          const numVal = parseFloat(String(value).replace(/[^0-9.-]/g, ''));
          if (!isNaN(numVal) && numVal > 0) { hasRum = true; if (numVal > maxRumLatency) maxRumLatency = numVal; }
        }
      }

      // Check APM columns
      for (const col of apmColumns) {
        const value = row[col] ?? row[col.toLowerCase()] ?? row[col.toUpperCase()];
        if (value !== undefined && value !== null) {
          const numVal = parseFloat(String(value).replace(/[^0-9.-]/g, ''));
          if (!isNaN(numVal) && numVal > 0) { hasApm = true; if (numVal > maxApmLatency) maxApmLatency = numVal; }
        }
      }

      // Heuristic: columns matching latency/time patterns → treat as APM unless RUM was already detected
      for (const [key, value] of Object.entries(row)) {
        if (/latency|load|time|ms$/i.test(key) && !rumColumns.includes(key)) {
          const numVal = typeof value === 'number' ? value : parseFloat(String(value).replace(/[^0-9.-]/g, ''));
          if (!isNaN(numVal) && numVal > maxApmLatency) { hasApm = true; maxApmLatency = numVal; }
        }
      }
    }

    // Determine status for each metric type
    let apmStatus: "red" | "yellow" | "green" | null = null;
    let rumStatus: "red" | "yellow" | "green" | null = null;

    if (hasApm && maxApmLatency > 0) {
      if (maxApmLatency > 500) apmStatus = "red";
      else if (maxApmLatency > 300) apmStatus = "yellow";
      else apmStatus = "green";
    }
    if (hasRum && maxRumLatency > 0) {
      if (maxRumLatency > 4000) rumStatus = "red";
      else if (maxRumLatency > 2500) rumStatus = "yellow";
      else rumStatus = "green";
    }

    // Return worst of APM + RUM
    const statusPriority = { red: 3, yellow: 2, green: 1 };
    const apmPri = apmStatus ? statusPriority[apmStatus] : 0;
    const rumPri = rumStatus ? statusPriority[rumStatus] : 0;
    const worstPri = Math.max(apmPri, rumPri);
    if (worstPri === 3) return "red";
    if (worstPri === 2) return "yellow";
    if (worstPri >= 1) return "green";
  }

  // --- Vulnerability Validation (Snyk, Qualys) ---
  if (isVulnQuery) {
    let hasCritical = false;
    let hasHigh = false;

    for (const row of rows) {
      const severity = String(row.severity || row.Severity || '').toLowerCase();
      if (severity === 'critical') hasCritical = true;
      if (severity === 'high') hasHigh = true;

      // Check count columns
      const critCount = parseInt(String(row.critical || row.CRITICAL || row.critical_count || 0)) || 0;
      const highCount = parseInt(String(row.high || row.HIGH || row.high_count || 0)) || 0;
      if (critCount > 0) hasCritical = true;
      if (highCount > 0) hasHigh = true;
    }

    if (hasCritical) return "red";
    if (hasHigh) return "yellow";
    return "green";
  }

  // --- Bug/Defect Validation (Jira) ---
  if (isBugQuery) {
    let criticalCount = 0;
    let blockerCount = 0;
    let majorCount = 0;
    let highCount = 0;

    for (const row of rows) {
      const priority = String(row.priority || row.Priority || row.severity || '').toLowerCase();
      if (priority === 'critical' || priority === 'blocker' || priority === 'p1') {
        criticalCount++;
        blockerCount++;
      }
      if (priority === 'major' || priority === 'high' || priority === 'p2') {
        majorCount++;
        highCount++;
      }

      // Check count columns
      criticalCount += parseInt(String(row.critical || row.Critical || 0)) || 0;
      blockerCount += parseInt(String(row.blocker || row.Blocker || 0)) || 0;
      majorCount += parseInt(String(row.major || row.Major || 0)) || 0;
      highCount += parseInt(String(row.high || row.High || 0)) || 0;
    }

    if (criticalCount > 0 || blockerCount > 0) return "red";
    if (majorCount >= 3 || highCount >= 3) return "yellow";
    return "green";
  }

  // --- Code Quality Validation (SonarQube) ---
  if (isCodeQualityQuery) {
    let hasBlocker = false;
    let hasCritical = false;
    let hasMajor = false;

    for (const row of rows) {
      const severity = String(row.severity || row.Severity || '').toLowerCase();
      if (severity === 'blocker') hasBlocker = true;
      if (severity === 'critical') hasCritical = true;
      if (severity === 'major') hasMajor = true;

      // Check reliability/security ratings (A-E scale)
      const rating = String(row.reliability_rating || row.security_rating || '').toUpperCase();
      if (rating === 'E' || rating === 'D') return "red";
      if (rating === 'C') hasMajor = true;
    }

    if (hasBlocker || hasCritical) return "red";
    if (hasMajor) return "yellow";
    return "green";
  }

  return null; // Unknown tool type - can't determine status
};

/**
 * Filters statusNExplanation array to remove "unknown" entries when valid data exists.
 *
 * Logic: If there are non-unknown entries, only keep those. This prevents LLM from
 * seeing and explaining filtered-out Unknown statuses that don't contribute to final status.
 *
 * @param statusArray - Array of status explanation objects from server
 * @param finalStatus - The aggregated final status (from getWorstStatusCombined)
 * @returns Filtered array with Unknown entries removed if other statuses exist
 */
const filterStatusNExplanationForLLM = (
  statusArray: Array<{status?: string; explanation?: string; grade?: string | null; metric_name?: string | null}> | undefined | null,
  finalStatus: string
): Array<{status?: string; explanation?: string; grade?: string | null; metric_name?: string | null}> => {
  console.log(`[FILTER DEBUG] Input: finalStatus="${finalStatus}", statusArray=${JSON.stringify(statusArray)}`);

  if (!Array.isArray(statusArray) || statusArray.length === 0) {
    console.log(`[FILTER DEBUG] Early return: not array or empty`);
    return statusArray || [];
  }

  // If final status is "unknown", keep all entries (including unknown explanations)
  if (finalStatus.toLowerCase() === 'unknown') {
    console.log(`[FILTER DEBUG] Final status is unknown, keeping all entries`);
    return statusArray;
  }

  // Filter out 'unknown' entries when final status is known (red/yellow/green)
  const knownEntries = statusArray.filter(s =>
    s?.status && s.status.toLowerCase() !== 'unknown'
  );

  console.log(`[FILTER DEBUG] Filtered: ${knownEntries.length} known entries (removed ${statusArray.length - knownEntries.length} unknown)`);
  console.log(`[FILTER DEBUG] Output: ${JSON.stringify(knownEntries)}`);

  // If we have known entries, use those; otherwise keep original array
  // (safety: don't return empty array if something went wrong)
  return knownEntries.length > 0 ? knownEntries : statusArray;
};

/**
 * Combines status from multiple sources, returning the worst.
 *
 * Logic: Prefer data over no-data
 * - If ANY status is known (red/yellow/green), use worst among them
 * - If ALL statuses are unknown/null, return "unknown"
 * - This allows: Unknown + Green → Green (use data, ignore unknown)
 */
const getWorstStatusCombined = (...statuses: (string | null | undefined)[]): string => {
  // Filter out "unknown" and null/undefined values
  const knownStatuses = statuses.filter((s): s is string =>
    !!s && s.toLowerCase() !== "unknown"
  );

  // If we have at least one known status, find worst among them
  if (knownStatuses.length > 0) {
    const statusOrder: Record<string, number> = { red: 3, yellow: 2, green: 1 };
    let worstScore = 0;
    let worstStatus = "green";

    for (const status of knownStatuses) {
      const normalizedStatus = status.toLowerCase();
      const score = statusOrder[normalizedStatus] ?? 0;
      if (score > worstScore) {
        worstScore = score;
        worstStatus = normalizedStatus;
      }
    }

    return worstStatus;
  }

  // All statuses are unknown/null → return "unknown"
  return "unknown";
};

/**
 * BUG #5 FIX: Centralized status extraction from tool result.
 * Extracts status from various possible locations in a tool result,
 * providing consistent fallback behavior across all code paths.
 *
 * @param toolResult - Tool result object (from MCP response)
 * @returns Normalized status string ("red" | "yellow" | "green" | "unknown")
 */
const extractStatusFromToolResult = (toolResult: any): string => {
  if (!toolResult) return "unknown";

  // Priority 1: statusNExplanation array (most reliable)
  if (Array.isArray(toolResult.statusNExplanation) && toolResult.statusNExplanation.length > 0) {
    const allStatuses = toolResult.statusNExplanation
      .map((item: any) => (item?.status || "unknown").toLowerCase());

    // Use getWorstStatusCombined to handle unknown filtering
    return getWorstStatusCombined(...allStatuses);
  }

  // Priority 2: Direct status field
  if (toolResult.status && typeof toolResult.status === "string") {
    const normalized = toolResult.status.toLowerCase();
    if (["red", "yellow", "green"].includes(normalized)) {
      return normalized;
    }
  }

  // Priority 3: Nested data.status
  if (toolResult.data?.status && typeof toolResult.data.status === "string") {
    const normalized = toolResult.data.status.toLowerCase();
    if (["red", "yellow", "green"].includes(normalized)) {
      return normalized;
    }
  }

  // Priority 4: data.statusNExplanation (nested)
  if (Array.isArray(toolResult.data?.statusNExplanation) && toolResult.data.statusNExplanation.length > 0) {
    const allStatuses = toolResult.data.statusNExplanation
      .map((item: any) => (item?.status || "unknown").toLowerCase());

    // Use getWorstStatusCombined to handle unknown filtering
    return getWorstStatusCombined(...allStatuses);
  }

  return "unknown";
};

type LatencyBreakdownPerStep = z.infer<typeof LatencyBreakdownPerStepSchema>;

/**
 * Helper to safely get LatencyTracker from runtime context.
 * Returns undefined if tracker is not available or context is invalid.
 *
 * @param runtimeContext - The RuntimeContext from workflow step execution
 * @returns LatencyTracker instance or undefined
 */
const getLatencyTracker = (
  runtimeContext: RuntimeContext<AgentRuntimeContextType> | undefined
): LatencyTracker | undefined => {
  if (!runtimeContext) {
    return undefined;
  }
  try {
    const tracker = runtimeContext.get("latencyTracker");
    // Validate it's actually a LatencyTracker instance
    if (tracker instanceof LatencyTracker) {
      return tracker;
    }
    return undefined;
  } catch (error) {
    // Context doesn't have latencyTracker set - log for debugging
    console.warn("[LatencyTracker] Failed to get tracker from context:", error);
    return undefined;
  }
};

// Default latency breakdown for when tracker is not available
const getDefaultLatencyBreakdown = () => ({
  questClassify: { stepStart: 0, stepEnd: 0 },
  questDecompose: { stepStart: 0, stepEnd: 0 },
  toolSelectionAndCall: { stepStart: 0, stepEnd: 0 },
  individualResponse: { stepStart: 0, stepEnd: 0 },
  finalAnswer: { stepStart: 0, stepEnd: 0 },
});

/**
 * Feedback context item type for AI learning.
 * Includes both positive and negative feedback for comprehensive learning.
 */
type FeedbackContextItem = {
  question: string;
  answer: string;
  feedback_text: string | null;
  similarity_score: number;
  feedback_type: 'positive' | 'negative';
};

/**
 * Helper to get feedbackContext from runtimeContext for AI learning.
 * Returns array of feedback items (positive and negative) or null if not available.
 */
const getFeedbackContext = (
  runtimeContext: RuntimeContext<AgentRuntimeContextType> | undefined
): FeedbackContextItem[] | null => {
  if (!runtimeContext) {
    return null;
  }
  try {
    const feedbackContext = runtimeContext.get("feedbackContext");
    if (Array.isArray(feedbackContext) && feedbackContext.length > 0) {
      return feedbackContext as FeedbackContextItem[];
    }
    return null;
  } catch (error) {
    return null;
  }
};

/**
 * Format feedback context as a SYSTEM prompt prefix.
 * Teaches AI to:
 * 1. Avoid previous mistakes (negative feedback)
 * 2. Reinforce successful patterns (positive feedback)
 *
 * @param feedbackContext - Array of feedback items (positive and negative)
 * @returns Formatted system prompt prefix or empty string
 */
const formatFeedbackSystemPrompt = (
  feedbackContext: FeedbackContextItem[] | null
): string => {
  if (!feedbackContext || feedbackContext.length === 0) {
    return "";
  }

  // Separate positive and negative feedback
  const negativeFeedback = feedbackContext.filter(fb => fb.feedback_type === 'negative');
  const positiveFeedback = feedbackContext.filter(fb => fb.feedback_type === 'positive');

  console.log(`[StepGenerateResponse] Injecting ${negativeFeedback.length} negative, ${positiveFeedback.length} positive feedback contexts`);

  let prompt = "";

  // Section 1: Learn from mistakes (negative feedback)
  if (negativeFeedback.length > 0) {
    prompt += `
IMPORTANT - LEARN FROM PAST MISTAKES:
The following similar questions received negative feedback from users.
Avoid repeating the same errors in your response.

${negativeFeedback.map((fb, i) => `
--- Previous Failure ${i + 1} (${(fb.similarity_score * 100).toFixed(0)}% similar) ---
Question: "${fb.question}"
Answer that was REJECTED: "${fb.answer.substring(0, 300)}..."
${fb.feedback_text ? `User Complaint: "${fb.feedback_text}"` : 'No specific complaint provided'}
`).join('\n')}
`;
  }

  // Section 2: Reinforce success (positive feedback)
  if (positiveFeedback.length > 0) {
    prompt += `
REINFORCE SUCCESSFUL PATTERNS:
The following similar questions received POSITIVE feedback. Emulate what worked.

${positiveFeedback.map((fb, i) => `
--- Previous Success ${i + 1} (${(fb.similarity_score * 100).toFixed(0)}% similar) ---
Question: "${fb.question}"
Answer that was APPROVED: "${fb.answer.substring(0, 300)}..."
${fb.feedback_text ? `User Praise: "${fb.feedback_text}"` : '(User found this helpful)'}
`).join('\n')}
`;
  }

  // Instructions section
  prompt += `
INSTRUCTIONS:
- Avoid patterns from negative feedback
- Emulate style and structure from positive feedback
- Provide a clear, helpful response

`;

  return prompt;
};

// =============================================================================
// MULTI-TOOL RESPONSE CONSOLIDATION HELPERS
// When multiple tools return data for the SAME project, consolidate into ONE
// status section with combined analysis from all tools.
// Fixes: Duplicate "### ProjectName:" headers when user asks "quality posture"
// which triggers both Jira (functional) and SonarQube (code) tools.
// =============================================================================

/**
 * Interface for tool data items from StepGenerateResponse.
 * Used for type safety in consolidation functions.
 */
interface ToolDataItem {
  toolName: string;
  toolData: any;
  individualResponse: string;
  chartData?: any;
}

/**
 * Consolidates multiple tool responses for the same project into a single response.
 * Uses worst-status-wins logic and combines explanations from all tools.
 *
 * @param toolDataArr - Array of tool responses from parallel tool calls
 * @returns Consolidated array where same-project responses are merged
 */
function consolidateSameProjectResponses(
  toolDataArr: (ToolDataItem | undefined)[]
): ToolDataItem[] {
  // Filter out undefined/null items
  const validItems = toolDataArr.filter((item): item is ToolDataItem => item !== undefined && item !== null);

  if (validItems.length <= 1) {
    return validItems; // No consolidation needed
  }

  // Group by project name (use toolData.projectName_fromUser, not regex)
  const responsesByProject = new Map<string, ToolDataItem[]>();

  for (const item of validItems) {
    // Get project name from toolData (canonical source)
    const projectName = item.toolData?.projectName_fromUser || 'Unknown';
    const normalizedName = projectName.toLowerCase().trim();

    if (!responsesByProject.has(normalizedName)) {
      responsesByProject.set(normalizedName, []);
    }
    responsesByProject.get(normalizedName)!.push(item);
  }

  const consolidated: ToolDataItem[] = [];

  for (const [projectKey, responses] of responsesByProject) {
    if (responses.length === 1 && responses[0]) {
      // Single tool response - use as-is
      consolidated.push(responses[0]);
    } else if (responses.length > 1) {
      // Multiple tool responses for SAME project - consolidate
      console.log(`[consolidateSameProjectResponses] Consolidating ${responses.length} tool responses for project: ${projectKey}`);
      consolidated.push(consolidateProjectResponses(responses, projectKey));
    }
  }

  console.log(`[consolidateSameProjectResponses] Reduced ${validItems.length} responses to ${consolidated.length} after consolidation`);
  return consolidated;
}

/**
 * Consolidates multiple responses for a single project into one unified response.
 * Uses worst-status-wins logic and combines all tool explanations with clear labels.
 *
 * @param responses - Array of tool responses for the same project
 * @param projectKey - Normalized project key for logging
 * @returns Single consolidated ToolDataItem
 */
function consolidateProjectResponses(
  responses: ToolDataItem[],
  projectKey: string
): ToolDataItem {
  // Get display name from first response that has it
  const displayName = responses[0]?.toolData?.projectName_fromUser || projectKey;

  // Extract statuses and find worst
  const statuses = responses.map(r => extractStatusFromResponse(r.individualResponse));
  const worstStatus = getWorstStatusFromArray(statuses);
  const statusBubble = getStatusBubbleForConsolidation(worstStatus);

  // Combine explanations from all tools with clear labels
  const combinedExplanation = responses
    .map(r => {
      const toolLabel = getToolLabelForConsolidation(r.toolName);
      const explanation = extractExplanationFromResponse(r.individualResponse);
      return `**${toolLabel}**:\n${explanation}`;
    })
    .join('\n\n---\n\n');  // Separator between tool sections

  // Build consolidated response
  const consolidatedResponse =
    `### ${displayName}:\n` +
    `Status ${worstStatus} ${statusBubble}\n\n` +
    `#### Combined Quality Analysis:\n\n${combinedExplanation}`;

  // BUG #4 FIX: Aggregate ALL charts from multiple tools instead of keeping only the first
  // When multiple tools return charts (e.g., performance + vulnerability), we want to show both
  const allChartData = responses
    .filter(r => r.chartData !== null && r.chartData !== undefined)
    .map(r => ({
      ...r.chartData,
      _sourceToolName: r.toolName,  // Tag chart with source tool for debugging
      _toolLabel: getToolLabelForConsolidation(r.toolName)  // Human-readable label
    }));

  // If only one chart, return it directly; if multiple, return as array
  const mergedChartData = allChartData.length === 0
    ? null
    : allChartData.length === 1
      ? allChartData[0]
      : allChartData;

  // Merge toolData (keep first response's data, add reference to others)
  const mergedToolData = {
    ...(responses[0]?.toolData || {}),
    _consolidatedFrom: responses.map(r => r.toolName),
    _allStatuses: statuses,
    _worstStatus: worstStatus,
    // NEW: Preserve all tool responses for summary table generation
    _individualToolData: responses.map(r => ({
      toolName: r.toolName,
      toolData: r.toolData,
      status: extractStatusFromResponse(r.individualResponse)
    }))
  };

  return {
    toolName: responses.map(r => r.toolName).join('+'),
    toolData: mergedToolData,
    individualResponse: consolidatedResponse,
    chartData: mergedChartData
  };
}

/**
 * Extracts status (red/yellow/green) from a formatted response string.
 * Matches patterns like "Status red 🔴" or "Status green".
 *
 * @param response - Formatted response string containing status
 * @returns Extracted status or 'unknown' if not found
 */
function extractStatusFromResponse(response: string): string {
  const match = response.match(/Status\s+(red|yellow|green)/i);
  return match?.[1]?.toLowerCase() || 'unknown';
}

/**
 * Returns the worst status from an array of statuses.
 * Priority: red > yellow > green > unknown
 *
 * @param statuses - Array of status strings
 * @returns Worst status found
 */
function getWorstStatusFromArray(statuses: string[]): string {
  const priority: Record<string, number> = { 'red': 3, 'yellow': 2, 'green': 1, 'unknown': 0 };
  return statuses.reduce((worst, current) => {
    return (priority[current] || 0) > (priority[worst] || 0) ? current : worst;
  }, 'unknown');
}

/**
 * Returns the emoji bubble for a status color.
 *
 * @param status - Status string (red/yellow/green)
 * @returns Emoji bubble or default white circle
 */
function getStatusBubbleForConsolidation(status: string): string {
  const bubbles: Record<string, string> = { 'red': '🔴', 'yellow': '🟡', 'green': '🟢' };
  return bubbles[status] || '⚪';
}

/**
 * Converts a tool name to a human-readable label for consolidated response.
 * Maps internal tool names to user-friendly descriptions.
 * Handles both with and without "demo_" prefix (e.g., "demo_sonar_query_sonarqube_natural_language").
 *
 * @param toolName - Internal tool name (e.g., "jira_jira_query_natural_language" or "sonar_query_sonarqube_natural_language")
 * @returns Human-readable label (e.g., "Defects & Sprint (Jira SQL Agent)")
 */
function getToolLabelForConsolidation(toolName: string): string {
  // Normalize tool name by removing "demo_" prefix if present
  const normalizedName = toolName.replace(/^demo_/i, '');

  const labels: Record<string, string> = {
    'jira_jira_query_natural_language': 'Defects & Sprint (Jira SQL Agent)',
    // Legacy tool name (may still appear in cached results):
    'jira_get_bugs_ticket_for_projectID': 'Defects (Jira)',
    // SonarQube SQL Agent: Single tool for all code quality data (issues, vulnerabilities, ratings)
    'sonar_query_sonarqube_natural_language': 'Code Quality (SonarQube SQL Agent)',
    'query_sonarqube_natural_language': 'Code Quality (SonarQube SQL Agent)',
    'snyk_query_snyk_natural_language': 'Vulnerabilities (Snyk)',
    'datadog_query_datadog_natural_language': 'Performance (Datadog)',
    'servicenow_get_cmdb_application_summary': 'CMDB Summary (ServiceNow)',
    'servicenow_get_emergency_change_summary_by_application': 'Emergency Changes (ServiceNow)',
    'servicenow_get_change_summary_by_application': 'Changes (ServiceNow)',
    'statuspage_get_outage_summary': 'Outage Summary (Statuspage)',
    'statuspage_get_incident_summary': 'Incidents (Statuspage)',
    'qualys_qualys_query_vulnerabilities': 'Infrastructure Vulns (Qualys)',
    'qualys_qualys_query_infrastructure': 'Infrastructure Assets (Qualys)',
    'site24x7_get_e2e_monitoring_status': 'E2E Monitoring (Site24x7)',
    'site24x7_get_tagwise_monthly_summary': 'Monthly Summary (Site24x7)',
    'opsgenie_get_overall_opsgenie_summary': 'Alerts Summary (OpsGenie)',
  };

  // Try normalized name first, then original name
  return labels[normalizedName] || labels[toolName] ||
    // Fallback: convert tool name to readable format
    normalizedName
      .replace(/_/g, ' ')
      .replace(/get |query |for |projects|projectID|application|summary/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
}

/**
 * Extracts the explanation content from a formatted response string.
 * Looks for content after "#### Explanation:" or "#### Combined Analysis:" headers.
 *
 * @param response - Formatted response string containing explanation
 * @returns Extracted explanation text or original response if pattern not found
 */
function extractExplanationFromResponse(response: string): string {
  // Try to extract content after "#### Explanation:" header
  const match = response.match(/####\s*(?:Explanation|Combined.*?):\s*([\s\S]*?)(?=###|$)/i);
  if (match?.[1]?.trim()) {
    const extracted = match[1].trim();
    // ✅ FIX: Validate extracted content for garbage patterns before returning
    return cleanGarbagePatterns(extracted);
  }

  // Fallback: Try to extract content after "Status" line
  const statusMatch = response.match(/Status\s+(?:red|yellow|green)\s*[🔴🟡🟢⚪]?\s*\n+([\s\S]*)/i);
  if (statusMatch?.[1]?.trim()) {
    // Remove any header markers from the beginning
    const extracted = statusMatch[1].trim().replace(/^#+\s*[^:\n]+:\s*/m, '');
    // ✅ FIX: Validate extracted content for garbage patterns before returning
    return cleanGarbagePatterns(extracted);
  }

  // Last resort: return original response (without the header line)
  const lines = response.split('\n');
  const contentStartIndex = lines.findIndex(line => !line.startsWith('###') && !line.startsWith('Status'));
  const fallback = contentStartIndex >= 0 ? lines.slice(contentStartIndex).join('\n').trim() : response;
  // ✅ FIX: Validate fallback content for garbage patterns before returning
  return cleanGarbagePatterns(fallback);
}

/**
 * Removes garbage numeric patterns from text (e.g., "0+0+0+0...").
 * This is a safety net for LLM hallucinations that slip through prompt engineering.
 *
 * @param text - Text to clean
 * @returns Cleaned text with garbage patterns removed
 */
function cleanGarbagePatterns(text: string): string {
  if (!text) return text;

  // Pattern: 10+ consecutive "number+" sequences (e.g., "0+0+0+0+0...")
  const GARBAGE_NUMERIC_PATTERN = /(?:\d+\+){10,}\d*/g;

  if (GARBAGE_NUMERIC_PATTERN.test(text)) {
    console.warn('[cleanGarbagePatterns] Detected and removing garbage numeric pattern from response');
    // Replace garbage pattern with placeholder text
    return text.replace(GARBAGE_NUMERIC_PATTERN, '[Data processing error - see table below for accurate metrics]');
  }

  return text;
}

// =============================================================================
// END OF CONSOLIDATION HELPERS
// =============================================================================

const LLMCall = async (
  userPrompt: string,
  agent: Agent,
  systemPrompt: string,
  outputSchema?: z.ZodType<any> | null,
  maxTokens: number = 8192,
): Promise<any> => {
  if (outputSchema) {
    const response = await agent.generate(
      [
        {
          role: "system",
          content: systemPrompt,
        },
        {
          role: "user",
          content: userPrompt,
        },
      ],
      {
        output: outputSchema,
        modelSettings: { maxOutputTokens: maxTokens },  // Prevent infinite generation
      },
    );

    return response.object;
  } else {
    const response = await agent.generate(
      [
        {
          role: "system",
          content: systemPrompt,
        },
        {
          role: "user",
          content: userPrompt,
        },
      ],
      { modelSettings: { maxOutputTokens: maxTokens } },  // Prevent infinite generation
    );

    return response.text;
  }
};

// =============================================================================
// CARD MODE STRUCTURED FORMAT HELPERS
// =============================================================================

/**
 * Detect if question is a greeting vs analytical question.
 * Greetings use free-form conversational response.
 * Analytical questions use structured Answer/Insights/Recommendations format.
 *
 * @param question - User's question text (will be trimmed)
 * @returns true if greeting, false if analytical
 */
const isGreetingQuestion = (question: string): boolean => {
  const greetingPattern = /^(hi|hello|hey|thanks|thank you|bye|goodbye|ok|okay|yes|no|sure)\b/i;
  return greetingPattern.test(question.trim());
};

/**
 * Format structured response schema object into markdown text.
 * Converts CardModeFollowupResponseSchema output to user-friendly format.
 *
 * @param structuredResponse - Object matching CardModeFollowupResponseSchema
 * @returns Formatted markdown string with Answer, Insights, Recommendations sections
 */
const formatStructuredResponse = (
  structuredResponse: z.infer<typeof CardModeFollowupResponseSchema>
): string => {
  let markdown = "";

  // Answer section (direct paragraph response)
  markdown += `${structuredResponse.answer}\n\n`;

  // Insights section (bullet points)
  markdown += `**Insights:**\n`;
  structuredResponse.insights.forEach((insight) => {
    markdown += `- ${insight}\n`;
  });
  markdown += `\n`;

  // Recommendations section (bullet points)
  markdown += `**Recommendations:**\n`;
  structuredResponse.recommendations.forEach((rec) => {
    markdown += `- ${rec}\n`;
  });

  // Optional data source (debugging/transparency)
  if (structuredResponse.dataSource) {
    markdown += `\n*Data source: ${structuredResponse.dataSource}*`;
  }

  return markdown;
};

const getRelevantTools = async (
  MCPClient: MCPClient,
): Promise<Record<string, any>> => {
  // Permission is already validated at the API layer (checkPermission in v2Api.ts/agentsApi.ts)
  // before the workflow starts. No need to filter tools here.
  return await MCPClient.getTools();
};

/**
 * Safety net: Deduplicates tool responses per tool+project combination.
 * Keeps the response WITH data if duplicates exist.
 */
function deduplicateToolResponses(
  responses: Array<z.infer<typeof ToolResponseFromAgentSchema>>
): Array<z.infer<typeof ToolResponseFromAgentSchema>> {
  const seen = new Map<string, z.infer<typeof ToolResponseFromAgentSchema>>();

  for (const response of responses) {
    const toolName = response.tool_name;

    // Extract project identifier from response
    let projectKey = 'unknown';
    try {
      // Cast to any to handle various tool response structures
      const toolResponse = response.tool_response as any;
      const data = toolResponse?.data || toolResponse;
      projectKey = (
        data?.projectName_fromUser ||
        data?.projectName ||
        data?.project_id ||
        data?.app ||
        'unknown'
      ).toString().toLowerCase().trim();
    } catch {
      // Keep 'unknown'
    }

    const key = `${toolName}::${projectKey}`;
    const existing = seen.get(key);

    // Keep response with actual data over empty response
    const currentHasData = response.tool_response?.data !== null &&
                           response.tool_response?.data !== undefined;
    const existingHasData = existing?.tool_response?.data !== null &&
                            existing?.tool_response?.data !== undefined;

    if (!existing || (currentHasData && !existingHasData)) {
      seen.set(key, response);
    }
  }

  const deduplicated = Array.from(seen.values());

  if (deduplicated.length < responses.length) {
    console.log(`[DEDUP] Removed ${responses.length - deduplicated.length} duplicate tool calls`);
  }

  return deduplicated;
}

/**
 * Result type for CallToolForResponse
 * Includes both tool responses and decomposition metadata for workflow optimization
 */
type CallToolForResponseResult = {
  toolResponseArray: Array<z.infer<typeof ToolResponseFromAgentSchema>>;
  queryDecomposed: boolean;  // true if query was decomposed into multiple tool calls, false if SQL Agent handled natively
};

const CallToolForResponse = async (
  userQuestion: string,
  userIntent: string,
  MCPClient: MCPClient,
  modelName: SupportedModel,
  questionType: string = "detailed",
  applicationNames: string[] | null = null,
  isSqlAgentHint?: boolean, // OPTIMIZATION: Pre-computed hint from classification (avoids redundant matchesSqlAgent call)
): Promise<CallToolForResponseResult> => {
  interface ToolResult {
    structuredContent?: any;
    isError?: boolean;
  }

  try {
    const relevantTools = await getRelevantTools(MCPClient);

    const AgentToolCaller = new Agent({
      name: "AgentToolCaller",
      instructions: PROMPT_TOOL_CALLING,
      model: getModelForAgent(modelName), //openai("gpt-4.1"),
      tools: relevantTools,
    });

    // ═══════════════════════════════════════════════════════════════════════════
    // COMPARISON MODE: Smart detection for SQL Agent vs Non-SQL tools
    // SQL Agents (Datadog, Snyk, SonarQube, Jira) support multi-project queries natively
    // Non-SQL tools (ServiceNow, StatusPage, etc.) require decomposition into separate calls
    //
    // queryDecomposed flag:
    // - false: SQL Agent handles multi-project natively (NO extra LLM call needed in final step)
    // - true: Query was decomposed OR mixed intent (needs synthesis LLM call)
    // ═══════════════════════════════════════════════════════════════════════════
    let agentPrompt = `User Question: ${userQuestion}

User Intent: ${userIntent}

⚠️ GROUNDING REQUIREMENT: Before answering, DEEP DIVE the RAW DATA provided above:
(1) All commentary MUST derive from actual data values - no assumptions or generalizations
(2) DOUBLE-CHECK all calculations: percentage changes, trend directions, aggregates, comparisons
(3) DOUBLE-CHECK pattern claims: verify evidence exists in data for ALL statements (cite specific values)
(4) Use EXACT values from issueCount/summary_metrics - never re-calculate from visible table rows`;
    let queryDecomposed = false;  // Track whether decomposition occurred

    if (questionType === "comparison" && applicationNames && applicationNames.length > 1) {
      // Parse intents to detect mixed queries
      // Normalize compound phrases first: "vulnerabilities, dependencies" → "dependency vulnerabilities" (single snyk intent)
      const normalizedIntent = normalizeCompoundIntents(userIntent || '');
      const intentList = normalizedIntent.split(',').map(i => i.trim().toLowerCase()).filter(i => i.length > 0);
      const isMixedIntent = intentList.length > 1;

      // Check if intent OR question matches SQL Agent patterns (Datadog/Snyk/SonarQube)
      // Uses shared config from intentKeywords.ts (single source of truth)
      // These tools support multi-project queries natively - NO decomposition needed
      // OPTIMIZATION: Use pre-computed hint if available, otherwise compute (hint from pre-classification)
      // FIX: Also check userQuestion for explicit "snyk"/"datadog"/"sonar" mentions (intent may be generic)
      const matchesSqlAgentPattern = isSqlAgentHint ?? (matchesSqlAgent(userIntent || '') || matchesSqlAgent(userQuestion || ''));

      // Check if ALL intent items map to SQL Agent tools
      // Handles "code quality, sonar" → both map to SonarQube SQL Agent → true
      // Blocks "functional, performance" → "functional" is Jira (not SQL Agent) → false
      const allIntentsSqlAgent = matchesSqlAgentPattern &&
        intentList.every(intent => matchesSqlAgent(intent));

      if (allIntentsSqlAgent || (!isMixedIntent && matchesSqlAgentPattern)) {
        // SQL AGENT: All intents backed by SQL Agent tools — single call with semicolons
        // Handles: "performance", "snyk", "code quality, sonar", "coverage", "technical debt"
        // Mode is selected by LLM using PROMPT_TOOL_CALLING mode decision table
        queryDecomposed = false;  // SQL Agent handles natively - NO synthesis needed
        agentPrompt = `User Question: ${userQuestion}

User Intent: ${userIntent}

${PROMPT_COMPARISON_SQL_AGENT}

Projects to compare (pass as semicolon-separated in project_id parameter): "${applicationNames.join("; ")}"

⚠️ GROUNDING REQUIREMENT: Before answering, DEEP DIVE the RAW DATA provided above:
(1) All commentary MUST derive from actual data values - no assumptions or generalizations
(2) DOUBLE-CHECK all calculations: percentage changes, trend directions, aggregates, comparisons
(3) DOUBLE-CHECK pattern claims: verify evidence exists in data for ALL statements (cite specific values)
(4) Use EXACT values from issueCount/summary_metrics - never re-calculate from visible table rows`;

      } else if (isMixedIntent) {
        // MIXED INTENT: Contains non-SQL-agent intents — needs decomposition
        // Handles: "functional, performance" (Jira + Datadog)
        queryDecomposed = true;  // Mark as decomposed - needs synthesis
        agentPrompt = `User Question: ${userQuestion}

User Intent: ${userIntent}

${PROMPT_COMPARISON_MODE_INSTRUCTION}

Projects to compare:
${applicationNames.map((name, i) => `${i + 1}. "${name}"`).join("\n")}

⚠️ GROUNDING REQUIREMENT: Before answering, DEEP DIVE the RAW DATA provided above:
(1) All commentary MUST derive from actual data values - no assumptions or generalizations
(2) DOUBLE-CHECK all calculations: percentage changes, trend directions, aggregates, comparisons
(3) DOUBLE-CHECK pattern claims: verify evidence exists in data for ALL statements (cite specific values)
(4) Use EXACT values from issueCount/summary_metrics - never re-calculate from visible table rows`;

      } else {
        // ═══════════════════════════════════════════════════════════════════════════
        // NON-SQL TOOL: Execute PARALLEL calls per project for speed optimization
        // Instead of one agent call listing all projects (sequential execution),
        // we create separate agent calls per project and run them with Promise.all()
        // This reduces latency from 6-10s (sequential) to 3-5s (parallel)
        // ═══════════════════════════════════════════════════════════════════════════
        queryDecomposed = true;  // Mark as decomposed - needs synthesis

        // Create parallel agent calls - one per project
        const parallelStartTime = Date.now();
        const parallelCalls = applicationNames.map(async (projectName) => {
          const projectPrompt = `User Question: ${userQuestion}

User Intent: ${userIntent}

Execute the tool call for project: "${projectName}"

CRITICAL: Make ONE tool call for this ONE project only.`;

          const projectAgent = new Agent({
            name: "AgentToolCaller",
            instructions: PROMPT_TOOL_CALLING,
            model: getModelForAgent(modelName),
            tools: relevantTools,
          });

          try {
            const result = await projectAgent.generate(projectPrompt);
            return { projectName, result, error: null };
          } catch (error) {
            console.error(`=> [PARALLEL] Error for project ${projectName}:`, error);
            return { projectName, result: null, error };
          }
        });

        // Execute ALL in parallel
        const parallelResults = await Promise.all(parallelCalls);

        // Aggregate tool results from all parallel calls
        const toolResponseArray: Array<z.infer<typeof ToolResponseFromAgentSchema>> = [];

        parallelResults.forEach(({ projectName, result, error }) => {
          if (error || !result) {
            toolResponseArray.push({
              tool_name: "Error",
              tool_response: {
                status: "error",
                data: null,
                required_schema: null,
                relevant_prompt: null,
              },
              tool_call_error: true,
              error_message: `Failed to execute tool for project ${projectName}: ${error instanceof Error ? error.message : 'Unknown error'}`,
            });
            return;
          }

          // BUG #2 FIX: Validate result.toolResults before iterating (defensive programming)
          if (!result.toolResults || !Array.isArray(result.toolResults)) {
            console.warn(`=> [PARALLEL] Skipping ${projectName}: No toolResults in response`);
            toolResponseArray.push({
              tool_name: "Error",
              tool_response: {
                status: "error",
                data: null,
                required_schema: null,
                relevant_prompt: null,
              },
              tool_call_error: true,
              error_message: `No tool results returned for project ${projectName}`,
            });
            return;
          }

          result.toolResults.forEach((toolResultItem) => {
            const toolResult = toolResultItem.payload.result as ToolResult;
            const content = toolResult?.structuredContent as any;

            let errorMessage: string | undefined;
            if (toolResult?.isError) {
              errorMessage = content?.data?.errorMsg
                || content?.errorMsg
                || content?.error
                || (typeof content === 'string' ? content : undefined)
                || `Tool '${toolResultItem.payload.toolName}' failed to execute for ${projectName}`;
            }

            toolResponseArray.push({
              tool_name: toolResultItem.payload.toolName,
              tool_response: content,
              tool_call_error: toolResult?.isError as boolean,
              error_message: errorMessage,
            });
          });
        });

        const deduplicatedResponses = deduplicateToolResponses(toolResponseArray);
        return {
          toolResponseArray: deduplicatedResponses,
          queryDecomposed,
        };
      }
    }

    const AgentToolSetup = await AgentToolCaller.generate(agentPrompt);
    const toolResponseArray: Array<
      z.infer<typeof ToolResponseFromAgentSchema>
    > = [];

    //console.log(
    //  `=> Tool Response:\n ${JSON.stringify(AgentToolSetup.toolResults, null, 2)}`,
    //);

    AgentToolSetup.toolResults.forEach((result) => {
      const toolResult = result.payload.result as ToolResult;
      const content = toolResult?.structuredContent as any;

      // DEBUG: Log MCP tool response structure
      console.log(`[MCP EXTRACT] Tool: ${result.payload.toolName}`);
      console.log(`[MCP EXTRACT] toolResult exists: ${!!toolResult}, isError: ${toolResult?.isError}`);
      console.log(`[MCP EXTRACT] content type: ${typeof content}, isNull: ${content === null}, isUndefined: ${content === undefined}`);
      if (content && typeof content === 'object') {
        console.log(`[MCP EXTRACT] content keys: ${Object.keys(content).join(', ')}`);
        console.log(`[MCP EXTRACT] content.status: ${content.status}, content.data exists: ${!!content.data}`);
      }

      // Extract error message from tool response if there's an error
      let errorMessage: string | undefined;
      if (toolResult?.isError) {
        // Try to extract meaningful error message from various locations
        errorMessage = content?.data?.errorMsg
          || content?.errorMsg
          || content?.error
          || (typeof content === 'string' ? content : undefined)
          || `Tool '${result.payload.toolName}' failed to execute`;
      }

      toolResponseArray.push({
        tool_name: result.payload.toolName,
        tool_response: content,
        tool_call_error: toolResult?.isError as boolean,
        error_message: errorMessage,
      });
    });

    const deduplicatedResponses = deduplicateToolResponses(toolResponseArray);
    return {
      toolResponseArray: deduplicatedResponses,
      queryDecomposed,
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error occurred during tool execution';
    console.error(`Error calling tool:`, errorMessage);
    return {
      toolResponseArray: [
        {
          tool_name: "Error",
          tool_response: {
            status: "error",
            data: null,
            required_schema: null,
            relevant_prompt: null,
          },
          tool_call_error: true,
          error_message: errorMessage,
        },
      ],
      queryDecomposed: false,  // Error case - no decomposition
    };
  }
};

// resetLatencyValues removed - now using request-scoped LatencyTracker from runtimeContext

// ------- Parent Step Implementations -------
export const StepUserQuestionClassifier = createStep({
  id: "StepUserQuestionClassifier",
  description: "Classifies user questions into predefined categories.",
  inputSchema: WorkflowInputSchema,
  outputSchema: UserQuestClassOutputSchema,
  execute: async ({ inputData, runtimeContext }) => {
    const latencyTracker = getLatencyTracker(runtimeContext);
    latencyTracker?.markStepStart("questClassify");

    // ═══════════════════════════════════════════════════════════════════════════
    // PATTERN-BASED BYPASS OPTIMIZATION
    // Skip LLM classifier + tool selection when regex can reliably determine tool
    // Target: 50% bypass rate, reducing latency from 4-8s to <2s
    // Feature flag: ENABLE_PATTERN_BYPASS (default: true)
    // ═══════════════════════════════════════════════════════════════════════════
    // Explicit boolean parsing for feature flag - handles 0, no, false, off
    const bypassEnvValue = (process.env.ENABLE_PATTERN_BYPASS || 'true').toLowerCase().trim();
    const bypassEnabled = ['true', '1', 'yes', 'on'].includes(bypassEnvValue);
    const bypassStartTime = Date.now();

    try {
      const bypassDecision = await canBypassWithPattern(inputData.question || '', bypassEnabled);

      if (bypassDecision.canBypass) {
        const bypassLatency = Date.now() - bypassStartTime;
        recordBypassMetric(true, bypassLatency, bypassDecision.category);

        latencyTracker?.markStepEnd("questClassify");

        // Return synthetic classification result with _bypassUsed flag
        // Downstream steps check this flag to skip their LLM calls
        return UserQuestClassOutputSchema.parse({
          classification: "tools",
          question: inputData.question,
          applicationNames: bypassDecision.projects || [],
          msgHist: null, // No history needed for bypass path
          cardContext: inputData.cardContext,
          mode: inputData.mode,
          questionType: (bypassDecision.reason === 'pattern_matched' && hasComparisonKeywords(inputData.question || '')) ? "comparison" : "detailed",
          intents: bypassDecision.category || "general",
          isOutOfScope: false,
          outOfScopeReason: null,
          // BYPASS METADATA: Passed through for downstream steps
          _bypassUsed: true,
          _bypassDecision: bypassDecision,
        } as any); // 'as any' needed for extra bypass fields
      } else {
        recordBypassMetric(false, Date.now() - bypassStartTime, bypassDecision.category);
      }
    } catch (bypassError) {
      console.warn(`=> [BYPASS] Error in bypass check, falling back to LLM:`, bypassError);
      recordBypassMetric(false, Date.now() - bypassStartTime);
    }
    // ═══════════════════════════════════════════════════════════════════════════
    // END BYPASS CHECK - Continue with normal LLM classification below
    // ═══════════════════════════════════════════════════════════════════════════

    // ═══════════════════════════════════════════════════════════════════════════
    // OPTIMIZATION: Include history context based on classification hint
    // - LIKELY_FOLLOWUP or UNKNOWN: Include FULL history (may need context for classification)
    // - LIKELY_NEW_QUESTION: Include LIMITED history (last 2 messages) to catch comparison patterns
    //   like "compare with cmdm" that pre-classifier might miss
    // ═══════════════════════════════════════════════════════════════════════════
    let chatHistory = "";
    const { classificationHint } = inputData;

    if (inputData.msgHist && inputData.msgHist.length > 0) {
      // Determine how much history to include based on classification hint
      // - Full history for followup/unknown: need full context for classification
      // - Limited history (last 2) for likely_new: catch "compare with X" patterns
      const historyLimit = classificationHint === "likely_new" ? 2 : inputData.msgHist.length;
      const recentHistory = inputData.msgHist.slice(-historyLimit);

      // NOTE: toolDataArray is intentionally NOT included in the prompt to avoid context bloat
      // The AI's previous answer already contains the relevant analysis of the tool data
      chatHistory = recentHistory
        .map((msg) => {
          return `Human: ${msg.question}\nAI: ${msg.answer}`;
        })
        .join("\n\n");

    }

    // HOLISTIC CONTEXT: Pass HAS_CARDS and HAS_HISTORY hints to help LLM classify
    // Cards exist in context even in default mode - LLM should know this for classification
    const hasCards = inputData.cardContext && inputData.cardContext.length > 0;
    const hasHistory = inputData.msgHist && inputData.msgHist.length > 0;

    // ═══════════════════════════════════════════════════════════════════════════
    // PHASE 4: Context detection flags for logging/debugging
    // Simple regex check for "context:" suffix - helps LLM understand card references
    // ═══════════════════════════════════════════════════════════════════════════
    const hasContextSuffix = /context:\s*(.+)$/i.test(inputData.question || "");
    const modeInfo = inputData.mode === "card"
      ? "CARD (user viewing card interface, expects structured responses)"
      : "DEFAULT (standard chat mode)";

    const userPrompt = `MODE: ${modeInfo}
HAS_CARDS: ${hasCards}
HAS_HISTORY: ${hasHistory}
CONTEXT_PROVIDED: ${hasContextSuffix ? "Yes (user referenced a specific card)" : "No"}
CHAT_HIST: ${chatHistory || "[No history]"}
NEW_QUESTION: ${inputData.question}`;



    const { question } = inputData;

    // ═══════════════════════════════════════════════════════════════════════════
    // Classification: Single LLM call extracts classification + questionType + intents
    // ═══════════════════════════════════════════════════════════════════════════
    const combinedResult = (await LLMCall(
      userPrompt,
      getQuesClassifierAgent(runtimeContext.get("selectedModel")),
      PROMPT_COMBINED_CLASSIFIER,
      CombinedClassifierOutputSchema,
    )) as z.infer<typeof CombinedClassifierOutputSchema>;

    // Log classification with out-of-scope detection
    console.log(
      `=> [COMBINED] Question: "${question}" classified as: ${combinedResult.classification}, ` +
      `applicationNames: ${combinedResult.applicationNames}, ` +
      `questionType: ${combinedResult.questionType}, intents: ${combinedResult.intents}, ` +
      `isOutOfScope: ${combinedResult.isOutOfScope || false}`,
    );

    latencyTracker?.markStepEnd("questClassify");

    // ═══════════════════════════════════════════════════════════════════════════
    // SMART PASS-THROUGH with SAFETY NET: Pass history in more cases
    // - "followup" / "direct" → StepGreetingResponse needs msgHist for context
    // - Pre-classifier said followup → Honor it regardless of LLM classification
    // - "tools" with no applicationNames → Likely a misclassified followup
    // ═══════════════════════════════════════════════════════════════════════════
    const shouldPassHistory =
      combinedResult.classification === "followup" ||
      combinedResult.classification === "direct" ||
      // SAFETY NET #1: If pre-classifier said followup, honor it regardless of LLM
      classificationHint === "likely_followup" ||
      // Pass msgHist for ALL tools classifications - Intent step needs it for inheritance logic
      combinedResult.classification === "tools";

    return UserQuestClassOutputSchema.parse({
      classification: combinedResult.classification,
      question: question,
      applicationNames: combinedResult.applicationNames,
      msgHist: shouldPassHistory ? inputData.msgHist : null,
      cardContext: inputData.cardContext,
      mode: inputData.mode,
      // Pass through questionType and intents (allows StepUserQuestionIntent to skip)
      questionType: combinedResult.questionType,
      intents: combinedResult.intents,
      // OUT-OF-SCOPE DETECTION: Pass through for downstream handling
      isOutOfScope: combinedResult.isOutOfScope || false,
      outOfScopeReason: combinedResult.outOfScopeReason || null,
    });
  },
});

export const StepGreetingResponse = createStep({
  id: "StepGreetingResponse",
  description:
    "Generates a friendly greeting response. Used to handle generic or greeting user questions.",
  inputSchema: UserQuestClassOutputSchema,
  outputSchema: WorkflowResponseSchema,
  execute: async ({ inputData, writer, runtimeContext }) => {
    const { question, classification, msgHist, cardContext, mode, isOutOfScope, outOfScopeReason } = inputData;
    const latencyTracker = getLatencyTracker(runtimeContext);
    latencyTracker?.markStepStart("finalAnswer");

    // ═══════════════════════════════════════════════════════════════════════════
    // OUT-OF-SCOPE HANDLING: Return polite redirect for out-of-scope queries
    // PRIORITY: Handle BEFORE any other processing to save LLM costs
    // DESIGN: Classifier already determined query is out-of-scope, return static response
    // ═══════════════════════════════════════════════════════════════════════════
    if (isOutOfScope) {
      console.log(`[StepGreetingResponse] OUT-OF-SCOPE query detected`);
      console.log(`[StepGreetingResponse] Question: "${question}"`);
      console.log(`[StepGreetingResponse] Reason: ${outOfScopeReason || "No reason provided"}`);

      // Use static import (OUT_OF_SCOPE_RESPONSE imported at top of file from ./prompts)
      // No LLM call needed - save cost and latency
      latencyTracker?.markStepEnd("finalAnswer");

      return {
        finalResponse: OUT_OF_SCOPE_RESPONSE,
        latencyRecod: latencyTracker?.getStepBreakdownLegacy() ?? getDefaultLatencyBreakdown(),
        toolDataArray: null,
        userQuesType: UserQuestionTypeEnum.parse("detailed"),
        chartData: null,
      };
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // HOLISTIC CONTEXT: Cards naturally embedded in conversation history
    // DESIGN PRINCIPLE: Cards are part of conversation context, not separate
    // MODE="card" is a HINT to the LLM, not a gate for card access
    // ═══════════════════════════════════════════════════════════════════════════
    let cardContextStr = "";
    let msgHistStr = "";

    // Step 1: Format card contexts (for ALL modes with valid cards - not just card mode!)
    // Cards are naturally part of the conversation context regardless of mode
    if (cardContext && Array.isArray(cardContext) && cardContext.length > 0) {
      // Validate card structure before formatting
      const validCards = cardContext.filter(card =>
        card && typeof card === 'object' &&
        (card.rawData || card.cardType || card.data || card.content)
      );

      if (validCards.length > 0) {
        cardContextStr = formatCardContextPrompt(validCards);
        console.log("=".repeat(80));
        console.log(`[StepGreetingResponse] Card context formatted for mode=${mode}`);
        console.log(`Cards: ${validCards.length}/${cardContext.length} valid, Length: ${cardContextStr.length} chars`);
        console.log("=".repeat(80));
      } else {
        console.warn(`[StepGreetingResponse] Cards exist but no valid structures found (mode=${mode})`);
      }
    }

    // Step 2: Format conversation history (ALWAYS if available)
    if (msgHist && msgHist.length > 0) {
      msgHistStr = msgHist
        .map((msg) => `Human: ${msg.question}\nAI: ${msg.answer}`)
        .join("\n\n");
      console.log(`[StepGreetingResponse] History: ${msgHist.length} messages, ${msgHistStr.length} chars`);
    }

    // Step 3: Build unified context - cards embedded NATURALLY in conversation flow
    // NO artificial separation (---) or explicit CARD_CONTEXT vs CONVERSATION_HISTORY headers
    let contextPrompt = "";

    // Start with conversation history (chronological)
    if (msgHistStr) {
      contextPrompt = msgHistStr;
    }

    // Append cards as natural part of the conversation context
    if (cardContextStr) {
      const cardIntro = (cardContext?.length || 0) === 1
        ? "Generated metric card from this session:"
        : `Generated ${cardContext?.length || 0} metric cards from this session:`;

      if (contextPrompt) {
        // Add cards AFTER conversation history (natural flow)
        contextPrompt += `\n\n${cardIntro}\n${cardContextStr}`;
      } else {
        // Only cards, no history
        contextPrompt = `${cardIntro}\n${cardContextStr}`;
      }
      console.log(`[StepGreetingResponse] Cards embedded in context for mode=${mode}`);
    }

    if (!contextPrompt) {
      contextPrompt = "[No prior context available]";
    }

    // Log context composition
    const hasCards = cardContextStr.length > 0;
    const hasHistory = msgHistStr.length > 0;
    console.log(`[StepGreetingResponse] Context: mode=${mode}, hasCards=${hasCards}, hasHistory=${hasHistory}`);

    // ═══════════════════════════════════════════════════════════════════════════
    // PHASE 5: Context reference extraction and highlighting
    // Simple regex to detect "context: XYZ" suffix - helps LLM focus on specific card
    // ═══════════════════════════════════════════════════════════════════════════
    const contextMatch = (inputData.question || "").match(/context:\s*(.+)$/i);
    const contextReference = contextMatch && contextMatch[1] ? contextMatch[1].trim() : null;

    let contextHighlight = "";
    if (contextReference) {
      contextHighlight = `\n🎯 CONTEXT REFERENCE DETECTED\nUser is asking about: "${contextReference}"\nFind this card in the session data above and focus your response on it.\n`;
      console.log(`[StepGreetingResponse] Context reference detected: "${contextReference}"`);
    }

    // Build userPrompt - MODE is a HINT, not a structural change
    // LLM sees unified CONVERSATION CONTEXT with cards embedded naturally
    const modeHint = mode === "card"
      ? "(User is currently viewing saved metric cards)"
      : "";

    const userPrompt = `MODE: ${mode || "default"}
${modeHint}

CONVERSATION CONTEXT:
${contextPrompt}
${contextHighlight}
NEW_QUESTION: ${inputData.question}`;

    console.log(`[StepGreetingResponse] Prompt constructed with mode=${mode}, context length=${contextPrompt?.length || 0}`);

    if (mode === "card") {
      console.log("[StepGreetingResponse] FULL PROMPT TO LLM (first 1500 chars):");
      console.log(userPrompt.substring(0, 1500));
      console.log(`...[TOTAL: ${userPrompt.length} chars]`);
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // STRUCTURED FORMAT DETECTION (NEW CODE)
    // Apply structured format ONLY if:
    // 1. mode === "card" (user viewing stored metric cards)
    // 2. Question is NOT a greeting (hi, thanks, bye, etc.)
    // 3. Card context is available (cardContextStr has data)
    // ═══════════════════════════════════════════════════════════════════════════
    const shouldUseStructuredFormat =
      mode === "card" &&
      !isGreetingQuestion(question) &&
      cardContextStr.length > 0;

    console.log(`[StepGreetingResponse] ${shouldUseStructuredFormat ? "✓ Using structured format" : "Using free-form response"}`);
    if (mode === "card" && !shouldUseStructuredFormat) {
      console.log(`[StepGreetingResponse] Reason: ${isGreetingQuestion(question) ? "greeting detected" : "no card context"}`);
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // LLM CALL WITH CONDITIONAL SCHEMA ENFORCEMENT (NEW CODE)
    // ═══════════════════════════════════════════════════════════════════════════
    let finalResp: string;

    if (shouldUseStructuredFormat) {
      // ───────────────────────────────────────────────────────────────────────
      // CARD MODE ANALYTICAL: Use structured format with schema validation
      // ───────────────────────────────────────────────────────────────────────
      try {
        console.log("[StepGreetingResponse][CardMode] Calling LLM with CardModeFollowupResponseSchema...");

        const structuredResponse = await LLMCall(
          userPrompt,
          getGreetingsAgent(runtimeContext.get("selectedModel")),
          PROMPT_DIRECT_QNA,
          CardModeFollowupResponseSchema  // Zod validation enforces structure
        ) as z.infer<typeof CardModeFollowupResponseSchema>;

        console.log("[StepGreetingResponse][CardMode] ✓ Schema validation passed");
        console.log(`[StepGreetingResponse][CardMode] Insights: ${structuredResponse.insights.length}, Recommendations: ${structuredResponse.recommendations.length}`);

        // Convert structured response to markdown
        finalResp = formatStructuredResponse(structuredResponse);

        console.log("[StepGreetingResponse][CardMode] ✓ Structured format applied successfully");

      } catch (schemaError: any) {
        // ───────────────────────────────────────────────────────────────────────
        // FALLBACK TIER 1: Schema validation failed - try free-form response
        // ───────────────────────────────────────────────────────────────────────
        console.error("[StepGreetingResponse][CardMode] ✗ Schema validation failed");
        console.error("[StepGreetingResponse][CardMode] Error details:", schemaError?.message || schemaError);
        console.warn("[StepGreetingResponse][CardMode] Falling back to free-form response (no schema)");

        try {
          const fallbackResponse = await LLMCall(
            userPrompt,
            getGreetingsAgent(runtimeContext.get("selectedModel")),
            PROMPT_DIRECT_QNA,
            null  // No schema validation
          );
          finalResp = fallbackResponse;
          console.log("[StepGreetingResponse][CardMode] ✓ Fallback free-form response generated");

        } catch (fallbackError: any) {
          // ───────────────────────────────────────────────────────────────────────
          // FALLBACK TIER 2: Complete LLM failure - use static error message
          // ───────────────────────────────────────────────────────────────────────
          console.error("[StepGreetingResponse][CardMode] ✗ Fallback also failed:", fallbackError?.message || fallbackError);
          finalResp = "I encountered an issue processing your request. Please try rephrasing your question or check if the card data is available.";
        }
      }

    } else {
      // ───────────────────────────────────────────────────────────────────────
      // DEFAULT / GREETING: Use existing free-form response (no schema)
      // This preserves backward compatibility for:
      // - Greetings in card mode (hi, thanks, bye)
      // - All questions in default mode
      // ───────────────────────────────────────────────────────────────────────
      try {
        const streamResult = await getGreetingsAgent(
          runtimeContext.get("selectedModel"),
        ).stream([
          {
            role: "system",
            content: PROMPT_DIRECT_QNA,
          },
          {
            role: "user",
            content: userPrompt,
          },
        ]);

        // FIX #8.1: Await full text instead of manual streaming
        // REASON: writer parameter is undefined in streamVNext(), causing crashes
        // SOLUTION: Return full text, let agentsApi.ts handle HTTP streaming
        finalResp = await streamResult.text;
      } catch (error: any) {
        console.error("[StepGreetingResponse] Stream error:", error?.message || error);
        finalResp = "I encountered an issue processing your request. Please try again.";
      }
    }

    latencyTracker?.markStepEnd("finalAnswer");

    return {
      finalResponse: finalResp,
      latencyRecod: latencyTracker?.getStepBreakdownLegacy() ?? getDefaultLatencyBreakdown(),
      toolDataArray: null,
      userQuesType: UserQuestionTypeEnum.parse("detailed"),
      chartData: null,
    };
  },
});

export const StepCheckProjectName = createStep({
  id: "StepCheckProjectName",
  description: "Checks if the user query mentions a specific project name.",
  inputSchema: UserQuestClassOutputSchema,
  outputSchema: UserQuestClassOutputSchema,
  execute: async ({ inputData, bail, runtimeContext }) => {
    const { question, applicationNames } = inputData;
    // Note: questDecompose timing is handled in StepUserQuestionIntent
    // to keep start/end in the same step for accurate measurement

    /*

    applicationNames?.forEach((appName, index) => {
      const mappedName = checkForProjectNameMapping(
        appName,
        process.env.PROJECT_NAME_MAPPING_PATH as string,
      );

      if (mappedName === null) {
        console.warn(`No mapping found for project name: ${appName}`);
        return bail({
          finalResponse: `No mapping found for project name: ${appName}. Please check the project name and try again.`,
        });
      }
    });
    */

    return { ...inputData };
  },
});

// ------- Parent Step Implementations END -------

// ------- Subgraph Tool Selection Step Implementations -------
export const StepUserQuestionIntent = createStep({
  id: "StepUserQuestionIntent",
  description: "Determines the type of user question.",
  inputSchema: UserQuestClassOutputSchema,
  outputSchema: z.object({
    question: z.string(),
    questionType: UserQuestionTypeEnum,
    intents: z.string(),
    applicationNames: z.array(z.string()).nullable().optional(),
    _bypassUsed: z.boolean().optional(),
    _bypassDecision: z.any().optional(),
  }),
  execute: async ({ inputData, runtimeContext }) => {
    const { question, questionType: existingQuestionType, intents: existingIntents, applicationNames, msgHist } = inputData;
    const latencyTracker = getLatencyTracker(runtimeContext);

    // Start and end questDecompose timing in the same step for accurate measurement
    latencyTracker?.markStepStart("questDecompose");

    // ═══════════════════════════════════════════════════════════════════════════
    // PATTERN-BASED BYPASS: Pass through unchanged when bypass was used
    // The StepUserQuestionClassifier already extracted intents via regex patterns
    // No LLM call needed - just forward the data to the next step
    // ═══════════════════════════════════════════════════════════════════════════
    if (inputData._bypassUsed) {
      latencyTracker?.markStepEnd("questDecompose");
      return {
        question: question,
        questionType: existingQuestionType || "detailed",
        intents: existingIntents || "general",
        applicationNames: applicationNames,
        _bypassUsed: true,
        _bypassDecision: inputData._bypassDecision,
      };
    }
    // ═══════════════════════════════════════════════════════════════════════════
    // END BYPASS PASSTHROUGH - Continue with normal LLM processing below
    // ═══════════════════════════════════════════════════════════════════════════

    // ═══════════════════════════════════════════════════════════════════════════
    // OPTIMIZATION: Skip LLM call if combined classifier already extracted data
    // When useCombinedClassifier is enabled in StepUserQuestionClassifier,
    // questionType and intents are already populated - no need for 2nd LLM call
    //
    // EDGE CASE: If LLM returns only one field (shouldn't happen per prompt rules),
    // we still make the separate LLM call to ensure consistency.
    //
    // FIX #4: Force re-extraction for vague comparison queries that need intent inheritance
    // Patterns like "compare with X", "vs Y", "and Z?" should inherit intent from previous turn
    // ═══════════════════════════════════════════════════════════════════════════
    const isVagueComparison = /^(compare\s+(with|to)|vs\.?\s|versus\s|what\s+about|how\s+about|and\s+\w+\s*\??$|for\s+\w+\s*\??$|with\s+\w+\s*\??$)/i.test(question.trim());
    const isVagueIntent = existingIntents && /^(general|status|overview|compare|comparison|how is|health)\b/i.test(existingIntents.trim());

    // ═══════════════════════════════════════════════════════════════════════════
    // HISTORY CHECK: Let LLM evaluate context meaningfulness
    // The prompt instructs LLM to check if follow-up makes sense given history
    // We only do basic safety net for completely empty history + vague query
    // ═══════════════════════════════════════════════════════════════════════════
    const hasNoHistory = !msgHist || msgHist.length === 0;
    const hasHistory = msgHist && msgHist.length > 0;

    // Basic safety net: vague query + vague intent + NO history at all
    // LLM will handle the "has history but is it meaningful?" evaluation
    const needsIntentInheritance = isVagueComparison && isVagueIntent && hasHistory;

    if (isVagueComparison && isVagueIntent && hasNoHistory) {
      latencyTracker?.markStepEnd("questDecompose");
      return {
        question: question,
        questionType: null as any,   // null triggers direct/clarification path
        intents: null as any,        // null ensures no tools are called
        applicationNames: applicationNames,
      };
    }

    if (existingQuestionType && existingIntents && !needsIntentInheritance) {
      latencyTracker?.markStepEnd("questDecompose");

      return {
        question: question,
        questionType: existingQuestionType,
        intents: existingIntents,
        applicationNames: applicationNames,
      };
    } else if (needsIntentInheritance) {
      // Force re-extraction with history context for vague comparison queries
    } else if (existingQuestionType || existingIntents) {
      // Edge case: Only one field populated - log warning and fall through to LLM call
      console.warn(`=> [COMBINED MODE] Partial data detected (questionType=${existingQuestionType}, intents=${existingIntents}) - falling back to LLM call`);
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // SEPARATE MODE: Make LLM call to extract questionType and intents
    // ═══════════════════════════════════════════════════════════════════════════
    // ✅ FIX BUG #4: Add conversation history for intelligent intent inheritance
    // This enables follow-ups like "and CMDM?" to inherit "performance" intent from previous turn
    let contextPrompt = question;
    if (msgHist && msgHist.length > 0) {
      const previousQuestions = msgHist
        .map(turn => turn.question)
        .filter(q => q && typeof q === 'string' && q.trim() !== '');

      if (previousQuestions.length > 0) {
        console.log(`[StepUserQuestionIntent] Adding ${previousQuestions.length} previous questions for context:`,
                    previousQuestions.map((q, i) => `Q${i+1}: "${q.substring(0, 50)}..."`).join(', '));

        const historyContext = `CONVERSATION HISTORY (for context):
${previousQuestions.map((q, i) => `Previous Q${i+1}: "${q}"`).join('\n')}

IMPORTANT: If the current question is VAGUE (like "and CMDM?" or "what about SFDC?"), inherit the intent/metric from the previous questions above.

Current Question to analyze: `;

        contextPrompt = historyContext + question;
      }
    }

    // Determine the type of user question using LLMCall with PROMPT_INTENT_N_QUESTYPE
    let llmResp: z.infer<typeof IntentAndQuestionTypeSchema>;
    try {
      llmResp = (await LLMCall(
        contextPrompt,  // ✅ Now includes conversation history for context
        getQnAAgent(runtimeContext.get("selectedModel")),
        PROMPT_INTENT_N_QUESTYPE,
        IntentAndQuestionTypeSchema,
      )) as z.infer<typeof IntentAndQuestionTypeSchema>;

      console.log(`[StepUserQuestionIntent] Extracted intents: "${llmResp.intents}", questionType: "${llmResp.questionType}"`);
    } catch (error) {
      console.error("[StepUserQuestionIntent] LLM error:", error);
      // Fallback: return null to trigger clarification (NOT "general query"!)
      // Rationale: "general query" causes vague queries to hit Datadog, which is wrong.
      // null intents will flow to "direct" classification and ask for clarification.
      llmResp = {
        questionType: null as any,  // null = triggers direct classification path
        intents: null as any,       // null = no tools will be called
      };
    }

    latencyTracker?.markStepEnd("questDecompose");

    return {
      question: question,
      questionType: llmResp.questionType,
      intents: llmResp.intents,
      applicationNames: applicationNames,
    };
  },
});

// =============================================================================
// DIRECT-DB TOOL EXECUTION
// =============================================================================
// Handles "virtual" tool names prefixed with "directdb_" that bypass the MCP
// layer entirely and query local Postgres tables.
//
// Returns a ToolResponseFromAgentSchema-compatible object, or null if the call
// should fall through to the normal LLM path.
// =============================================================================

/**
 * Format a DirectQueryResult / JiraDirectQueryResult into a tool-response
 * object compatible with the downstream StepGenerateResponse prompt builder.
 */
function formatDirectDBResult(
  toolName: string,
  result: { format: string; headers?: string[]; rows?: Record<string, unknown>[]; summary?: string; row_count: number; log: string[] }
): z.infer<typeof ToolResponseFromAgentSchema> {
  // Always emit the log so intent/table/no-rows reasons appear in server logs
  for (const line of result.log) console.log(`[DirectDB:${toolName}] ${line}`);

  if (result.format === 'no_data') {
    return {
      tool_name: toolName,
      tool_response: {
        status: 'success',
        data: {
          status: 'success',
          projectName_fromUser: '',
          projectsData: {
            format: 'table',
            headers: [],
            rows: [],
          },
          totalProjectCount: 0,
          issueCount: null,
          failedProjects: null,
          errorMsg: result.summary ?? 'No matching records found.',
          statusNExplanation: null,
        },
        required_schema: null,
        relevant_prompt: null,
      },
      tool_call_error: false,
    };
  }

  if (result.format === 'summary') {
    return {
      tool_name: toolName,
      tool_response: {
        status: 'success',
        data: {
          status: 'success',
          projectName_fromUser: '',
          projectsData: {
            format: 'table',
            headers: ['Summary'],
            rows: [{ Summary: result.summary ?? '' }],
          },
          totalProjectCount: 1,
          issueCount: null,
          failedProjects: null,
          errorMsg: null,
          statusNExplanation: null,
        },
        required_schema: null,
        relevant_prompt: null,
      },
      tool_call_error: false,
    };
  }

  // Table format — pass headers + rows directly
  return {
    tool_name: toolName,
    tool_response: {
      status: 'success',
      data: {
        status: 'success',
        projectName_fromUser: '',
        projectsData: {
          format: 'table',
          headers: result.headers ?? [],
          rows: result.rows ?? [],
        },
        totalProjectCount: result.row_count,
        issueCount: null,
        failedProjects: null,
        errorMsg: null,
        statusNExplanation: null,
      },
      required_schema: null,
      relevant_prompt: null,
    },
    tool_call_error: false,
  };
}

/**
 * Execute a directdb_ virtual tool against the appropriate local Postgres client.
 * Logs detected intent, queried table, and no-row reasons via the client's
 * naturalLanguageQuery() method.
 *
 * Also handles the four "core" MCP tool names (Datadog / SonarQube / Jira / Snyk)
 * so the chat workflow can serve answers from local Postgres even when the MCP
 * Python server is unreachable or returns empty results.
 *
 * @param toolName    - Tool name (virtual "directdb_*" or MCP name like "demo_datadog_*")
 * @param question    - User's verbatim question text
 * @param projectName - Project / application context (may be empty)
 * @param mode        - Jira mode: "jira" | "sprint" (only used for jira tool)
 * @returns Formatted ToolResponseFromAgentSchema, or null to fall through to MCP/LLM
 */
async function executeDirectDBTool(
  toolName: string,
  question: string,
  projectName: string,
  mode?: string
): Promise<z.infer<typeof ToolResponseFromAgentSchema> | null> {
  // ── New virtual tools (jira_data / servicenow_data) ─────────────────────
  try {
    if (toolName === 'directdb_servicenow_data') {
      console.log(`[DirectDB] ServiceNow query: "${question.substring(0, 80)}" project="${projectName}"`);
      const client = getServiceNowDirectClient();
      const result = await client.naturalLanguageQuery(question);
      return formatDirectDBResult(toolName, result);
    }

    if (toolName === 'directdb_jira_data') {
      console.log(`[DirectDB] Jira data query: "${question.substring(0, 80)}" project="${projectName}"`);
      const client = getJiraDataDirectClient();
      const result = await client.naturalLanguageQuery(question);
      return formatDirectDBResult(toolName, result);
    }

    // ── Core MCP tool names — direct DB override ─────────────────────────
    // Mirrors the paths already used in handler_reports.ts (card dashboard).
    // Provides answers from local Postgres even when MCP Python server is down.

    if (toolName.includes('datadog_query_datadog_natural_language')) {
      console.log(`[DirectDB] Datadog performance for project="${projectName}"`);
      const client = getDatadogClient();
      const trendData = await client.getDailyLatencyTrend(projectName, 60);
      if (!trendData.rows.length) {
        console.warn(`[DirectDB:datadog] No rows found for project="${projectName}" — will fall through to MCP`);
        return null;  // Let MCP handle it
      }
      const statusInfo = client.getPerformanceStatus(trendData.rows as any);
      return {
        tool_name: toolName,
        tool_response: {
          status: 'success',
          data: {
            status: 'success',
            projectName_fromUser: projectName,
            projectsData: { format: 'table', headers: trendData.headers, rows: trendData.rows },
            totalProjectCount: 1,
            issueCount: { total_count_dict: null, project_level_counts: null },
            failedProjects: null,
            errorMsg: null,
            statusNExplanation: [{
              status: statusInfo.status,
              explanation: statusInfo.explanation,
              grade: null,
              metric_name: 'performance',
            }],
          },
          required_schema: null,
          relevant_prompt: null,
        },
        tool_call_error: false,
      };
    }

    if (toolName.includes('snyk_query_snyk_natural_language')) {
      console.log(`[DirectDB] Snyk vuln for project="${projectName}"`);
      const client = getSnykClient();
      const vulnResult = await client.getVulnerabilityCounts(projectName);
      const weeklyTrend = await client.getWeeklyTrendData(projectName, 12);
      if (!vulnResult.metadata?.totalCount && !weeklyTrend.rows.length) {
        console.warn(`[DirectDB:snyk] No data for project="${projectName}" — will fall through to MCP`);
        return null;
      }
      return {
        tool_name: toolName,
        tool_response: {
          status: 'success',
          data: {
            status: 'success',
            projectName_fromUser: projectName,
            projectsData: { format: weeklyTrend.format, headers: weeklyTrend.headers, rows: weeklyTrend.rows },
            totalProjectCount: 1,
            issueCount: {
              total_count_dict: vulnResult.issueCount.total_count_dict,
              project_level_counts: null,
            },
            failedProjects: null,
            errorMsg: null,
            statusNExplanation: vulnResult.statusNExplanation.map((s: any) => ({
              status: s.status,
              explanation: s.explanation,
              grade: null,
              metric_name: 'security',
            })),
          },
          required_schema: null,
          relevant_prompt: null,
        },
        tool_call_error: false,
      };
    }

    if (toolName.includes('jira_jira_query_natural_language')) {
      const isSprint = mode === 'sprint';
      if (isSprint) {
        console.log(`[DirectDB] Sprint data for project="${projectName}"`);
        const client = getSprintClient();
        const sprintData = await client.getSprintData(projectName);
        if (!sprintData.velocityTrend?.length) {
          console.warn(`[DirectDB:sprint] No sprint data for project="${projectName}" — will fall through to MCP`);
          return null;
        }
        const rows = sprintData.velocityTrend.map((r: any) => ({
          sprint_name: r.sprint_name,
          final_commitment: r.final_commitment,
          completed_work: r.completed_work,
          completed_pct: r.completed_pct,
          velocity_change_pct: r.velocity_change_pct,
        }));
        return {
          tool_name: toolName,
          tool_response: {
            status: 'success',
            data: {
              status: 'success',
              projectName_fromUser: projectName,
              projectsData: {
                format: 'table',
                headers: ['sprint_name', 'final_commitment', 'completed_work', 'completed_pct', 'velocity_change_pct'],
                rows,
              },
              totalProjectCount: 1,
              issueCount: null,
              failedProjects: null,
              errorMsg: null,
              statusNExplanation: null,
            },
            required_schema: null,
            relevant_prompt: null,
          },
          tool_call_error: false,
        };
      } else {
        // mode = 'jira' — functional defects
        console.log(`[DirectDB] Jira defects for project="${projectName}"`);
        const client = getJiraClient();
        const defectRows = await client.getDefectTrend(projectName, 6);
        if (!defectRows.length) {
          console.warn(`[DirectDB:jira] No defect rows for project="${projectName}" — will fall through to MCP`);
          return null;
        }
        const rows = defectRows.map((r: any) => ({
          sprint_name: r.sprint_name,
          blocker: r.blocker_count,
          critical: r.critical_count,
          high: r.high_count,
          medium: r.medium_count,
          low: r.low_count,
          total_open: r.total_open_defects,
        }));
        return {
          tool_name: toolName,
          tool_response: {
            status: 'success',
            data: {
              status: 'success',
              projectName_fromUser: projectName,
              projectsData: {
                format: 'table',
                headers: ['sprint_name', 'blocker', 'critical', 'high', 'medium', 'low', 'total_open'],
                rows,
              },
              totalProjectCount: 1,
              issueCount: {
                total_count_dict: {
                  blocker: defectRows.reduce((s: number, r: any) => s + r.blocker_count, 0),
                  critical: defectRows.reduce((s: number, r: any) => s + r.critical_count, 0),
                  high: defectRows.reduce((s: number, r: any) => s + r.high_count, 0),
                  medium: defectRows.reduce((s: number, r: any) => s + r.medium_count, 0),
                  low: defectRows.reduce((s: number, r: any) => s + r.low_count, 0),
                },
                project_level_counts: null,
              },
              failedProjects: null,
              errorMsg: null,
              statusNExplanation: null,
            },
            required_schema: null,
            relevant_prompt: null,
          },
          tool_call_error: false,
        };
      }
    }

    // Sonar — CodeQualityMetricsClient returns sprint-level aggregates
    if (toolName.includes('sonar_query_sonarqube_natural_language') || toolName.includes('query_sonarqube_natural_language')) {
      console.log(`[DirectDB] SonarQube code quality for project="${projectName}"`);
      const client = getCodeQualityClient();
      const result = await client.getCodeQualityMetrics(projectName);
      if (!result.sprintMetrics?.length) {
        console.warn(`[DirectDB:sonar] No code quality data for project="${projectName}" — will fall through to MCP`);
        return null;
      }
      const rows = result.sprintMetrics.map((r: any) => ({
        sprint: r.sprint_name,
        coverage: r.coverage ?? 'N/A',
        blocker_vulns: r.blocker_vulnerabilities,
        critical_vulns: r.critical_vulnerabilities,
        high_vulns: r.high_vulnerabilities,
      }));
      return {
        tool_name: toolName,
        tool_response: {
          status: 'success',
          data: {
            status: 'success',
            projectName_fromUser: projectName,
            projectsData: {
              format: 'table',
              headers: ['sprint', 'coverage', 'blocker_vulns', 'critical_vulns', 'high_vulns'],
              rows,
            },
            totalProjectCount: 1,
            issueCount: null,
            failedProjects: null,
            errorMsg: null,
            statusNExplanation: null,
          },
          required_schema: null,
          relevant_prompt: null,
        },
        tool_call_error: false,
      };
    }

    if (toolName.startsWith('directdb_')) {
      console.warn(`[DirectDB] Unknown virtual tool name: ${toolName}`);
    }
    return null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[DirectDB:${toolName}] Error: ${msg}`);
    return null;
  }
}

export const StepToolCallConcurrent = createStep({
  id: "StepToolCallConcurrent",
  description: "Calls selected tools based on user queries.",
  inputSchema: z.object({
    question: z.string(),
    intents: z.string(),
    questionType: UserQuestionTypeEnum,
    applicationNames: z.array(z.string()).nullable().optional(),
    MCPClient: z.any(),
    // BYPASS FIELDS: Passed through from StepUserQuestionIntent when pattern bypass is used
    _bypassUsed: z.boolean().optional(),
    _bypassDecision: z.any().optional(),
  }),
  outputSchema: z.object({
    toolResponsesArray: z.array(ToolResponseFromAgentSchema),
    userQuestion: z.string(),
    questionType: UserQuestionTypeEnum,
    MCPClient: z.any(),
    queryDecomposed: z.boolean(),  // Track whether query was decomposed (affects final synthesis)
    applicationNames: z.array(z.string()).nullable().optional(), // BUG FIX: Pass through applicationNames
  }),
  execute: async ({ inputData, runtimeContext }) => {
    const { question, intents, MCPClient, questionType, applicationNames } = inputData;
    const latencyTracker = getLatencyTracker(runtimeContext);
    latencyTracker?.markStepStart("toolSelectionAndCall");

    // ═══════════════════════════════════════════════════════════════════════════
    // PATTERN-BASED BYPASS: Direct MCP tool call without LLM
    // When bypass was used, we know exactly which tool to call (from pattern matching)
    // Skip the LLM-based tool selection and call MCP directly
    // ═══════════════════════════════════════════════════════════════════════════
    // Type-safe input extraction for bypass fields
    interface InputWithBypass {
      _bypassUsed?: boolean;
      _bypassDecision?: BypassDecision;
    }
    const typedInput = inputData as InputWithBypass;

    if (typedInput._bypassUsed && typedInput._bypassDecision) {
      const bypassDecision = typedInput._bypassDecision;
      const projectName = bypassDecision.projects?.[0] || '';

      // Project-optional categories: no project name required to execute
      // (Currently empty — Qualys vulnerability/infrastructure removed from bypass)
      const PROJECT_OPTIONAL_CATEGORIES: string[] = [];
      const isProjectOptional = PROJECT_OPTIONAL_CATEGORIES.includes(bypassDecision.category || '');

      // Use pre-built toolParams from bypass decision (tool-specific schemas)
      if (!bypassDecision.toolParams) {
        console.error(`=> [BYPASS] Missing toolParams in bypass decision, falling back to LLM`);
      } else if (!projectName && !isProjectOptional) {
        console.warn(`=> [BYPASS] Missing project name, falling back to LLM`);
      } else {
        const { toolName, params } = bypassDecision.toolParams;

        try {
          // ─── DIRECT-DB INTERCEPT ────────────────────────────────────────────
          // 1. Virtual "directdb_*" tools (jira_data / servicenow_data) never
          //    reach the MCP layer at all.
          // 2. Core MCP tools (datadog / sonar / jira / snyk) are tried against
          //    local Postgres FIRST.  If data is found we skip the MCP call,
          //    removing the dependency on the Python MCP server.
          const toolMode = (params as Record<string, unknown>).mode as string | undefined;
          const shouldTryDirectDB =
            toolName.startsWith('directdb_') ||
            toolName.includes('datadog_query_datadog_natural_language') ||
            toolName.includes('snyk_query_snyk_natural_language') ||
            toolName.includes('jira_jira_query_natural_language') ||
            toolName.includes('sonar_query_sonarqube_natural_language') ||
            toolName.includes('query_sonarqube_natural_language');

          if (shouldTryDirectDB) {
            console.log(`=> [DirectDB] Attempting local DB: tool=${toolName} project="${projectName}" mode=${toolMode ?? 'n/a'}`);
            const directDBResponse = await executeDirectDBTool(
              toolName,
              question,
              projectName,
              toolMode
            );
            if (directDBResponse) {
              latencyTracker?.markStepEnd("toolSelectionAndCall");
              return {
                toolResponsesArray: [directDBResponse],
                userQuestion: question,
                questionType: questionType,
                MCPClient: MCPClient,
                queryDecomposed: false,
                applicationNames: applicationNames?.length ? applicationNames : null,
              };
            }
            if (toolName.startsWith('directdb_')) {
              console.warn(`=> [DirectDB] ${toolName} returned null, falling back to LLM`);
            } else {
              console.log(`=> [DirectDB] No local data for "${projectName}", trying MCP`);
            }
          }
          // ─── END DIRECT-DB INTERCEPT ────────────────────────────────────────

          // Permission already validated at API layer (checkPermission in v2Api.ts/agentsApi.ts).
          // No per-tool permission check needed here.

          // Get the specific tool from MCP
          const allTools = await MCPClient.getTools();

          // Case-insensitive tool lookup with fallback
          const normalizedToolName = toolName.toLowerCase();
          let tool = allTools[toolName];

          // Try case-insensitive match if exact match fails
          if (!tool) {
            const allToolKeys = Object.keys(allTools);
            const matchingKey = allToolKeys.find(k => k.toLowerCase() === normalizedToolName);
            if (matchingKey) {
              tool = allTools[matchingKey];
            }
          }

          if (!tool) {
            console.error(`=> [BYPASS] Tool ${toolName} not found in MCP tools, falling back to LLM`);
            // Fall through to normal LLM path
          } else {
            // Execute tool directly with pre-built parameters (tool-specific schema)
            // MCP tools expect arguments wrapped in: { context: { input_data: {...} } }
            const toolInputData = params;

            // ═══════════════════════════════════════════════════════════════════════════
            // PARALLEL EXECUTION: Fetch historical context AND call MCP tool simultaneously
            // Performance: 25-50% latency reduction vs sequential execution
            // ═══════════════════════════════════════════════════════════════════════════
            const [rawToolResult, historicalContext] = await Promise.all([
              withTimeout(
                tool.execute({
                  context: {
                    input_data: toolInputData,
                  },
                }),
                30000,
                `MCP tool call: ${toolName}`,
              ),
              getHistoricalContextForTool(toolName, projectName, params).catch(err => {
                console.warn(`[BYPASS] Historical context fetch failed (graceful degradation): ${err.message}`);
                return null;
              })
            ]);

            // Store historical context in runtimeContext for StepGenerateResponse
            if (historicalContext) {
              runtimeContext.set('bypassHistoricalContext', historicalContext);
              console.log(`[BYPASS] ✓ Historical context fetched and stored (parallel execution)`);
            } else {
              console.log(`[BYPASS] ℹ️ No historical context available`);
            }

            latencyTracker?.markStepEnd("toolSelectionAndCall");

            // Parse MCP tool response format: { content: [{ type: "text", text: "JSON_STRING" }] }
            // The actual tool response is JSON-stringified inside content[0].text
            const toolResult = rawToolResult as any;
            let parsedToolResult: any = toolResult;

            if (toolResult?.content && Array.isArray(toolResult.content)) {
              // MCP standard format - extract and parse the JSON from content[0].text
              const textContent = toolResult.content.find((c: any) => c.type === 'text');
              if (textContent?.text) {
                try {
                  parsedToolResult = JSON.parse(textContent.text);
                } catch (parseError) {
                  console.error(`=> [BYPASS] Failed to parse MCP content as JSON:`, parseError);
                  // Keep raw result if parsing fails
                }
              }
            }

            // Check if tool returned an error (now checking parsed result)
            const hasError = parsedToolResult?.error || parsedToolResult?.validationErrors ||
                            (parsedToolResult?.status === 'error');

            // Format result to match expected ServerResponseModel schema
            // The downstream StepGenerateResponse expects: { status, data, required_schema, relevant_prompt }
            let formattedToolResponse: any;
            if (hasError) {
              formattedToolResponse = {
                status: 'error',
                data: null,
                required_schema: null,
                relevant_prompt: null,
                errorMsg: parsedToolResult?.data?.errorMsg || parsedToolResult?.message || parsedToolResult?.error || 'Unknown error from tool',
              };
            } else {
              // Tool returned successfully - use the parsed result
              formattedToolResponse = parsedToolResult?.status ? parsedToolResult : {
                status: 'success',
                data: parsedToolResult,
                required_schema: null,
                relevant_prompt: null,
              };
            }

            const toolResponse: z.infer<typeof ToolResponseFromAgentSchema> = {
              tool_name: toolName,
              tool_response: formattedToolResponse,
              tool_call_error: hasError,
              error_message: hasError ? (parsedToolResult?.data?.errorMsg || parsedToolResult?.message || parsedToolResult?.error || 'Tool call failed') : undefined,
            };

            return {
              toolResponsesArray: [toolResponse],
              userQuestion: question,
              questionType: questionType,
              MCPClient: MCPClient,
              queryDecomposed: false, // Single tool call, no decomposition
              applicationNames: applicationNames?.length ? applicationNames : null,
            };
          }
        } catch (bypassToolError) {
          console.error(`=> [BYPASS] Direct tool call failed, falling back to LLM:`, bypassToolError);
          // NOTE: Do NOT call markStepEnd here - the normal path's finally block will handle it
          // This prevents double-tracking when bypass fails and falls through to LLM path
          // Fall through to normal LLM path
        }
      }
    }
    // ═══════════════════════════════════════════════════════════════════════════
    // END BYPASS PATH - Continue with normal LLM tool selection below
    // ═══════════════════════════════════════════════════════════════════════════

    try {
      // Run all decomposed queries through CallToolSelection in parallel
      // Pass applicationNames for comparison queries to ensure separate tool calls per project
      const result = await CallToolForResponse(
        question,
        intents,
        MCPClient,
        runtimeContext.get("selectedModel"),
        questionType,
        applicationNames ?? null,
      );

      // ═══════════════════════════════════════════════════════════════
      // NON-BYPASS HISTORICAL CONTEXT INJECTION (non-comparison only)
      // After tool results are known, fetch historical context for the primary tool.
      // Mirrors bypass path (lines 3524-3546) but sequential (cannot parallelize
      // since LLM picks tool). Graceful degradation: timeout/error → null.
      // SKIP for comparison queries — comparison uses its own prompts
      // (PROMPT_APP_ANALYSIS + TABLE_FORMATTING_COMPARISON) without context injection.
      // ═══════════════════════════════════════════════════════════════
      if (questionType !== "comparison") {
        const primaryToolResponse = result.toolResponseArray.find(
          r => !r.tool_call_error && r.tool_name !== 'Error'
        );
        if (primaryToolResponse) {
          const toolName = primaryToolResponse.tool_name;
          const projectName = applicationNames?.[0] || '';
          const toolParams = extractToolParamsFromQuery(toolName, question);

          try {
            const historicalContext = await withTimeout(
              getHistoricalContextForTool(toolName, projectName, toolParams),
              10000,
              `Non-bypass historical context: ${toolName}`
            ).catch(err => {
              console.warn(`[NON-BYPASS] Historical context fetch failed (graceful): ${err.message}`);
              return null;
            });

            if (historicalContext) {
              runtimeContext.set('bypassHistoricalContext', historicalContext);
              console.log(`[NON-BYPASS] ✓ Historical context fetched for ${toolName}`);
            }
          } catch (contextErr: any) {
            console.warn(`[NON-BYPASS] Historical context error (graceful): ${contextErr.message}`);
          }
        }
      }
      // ═══════════════════════════════════════════════════════════════

      return {
        toolResponsesArray: result.toolResponseArray,
        userQuestion: question,
        questionType: questionType,
        MCPClient: MCPClient,
        queryDecomposed: result.queryDecomposed,
        applicationNames: applicationNames?.length ? applicationNames : null,
      };
    } finally {
      // Always close step timing in the same step for accurate measurement
      latencyTracker?.markStepEnd("toolSelectionAndCall");
    }
  },
});

export const StepGenerateResponse = createStep({
  id: "StepGenerateResponse",
  description:
    "Generates a final response using tool responses and the original question.",
  inputSchema: z.object({
    userQuestion: z.string(),
    toolResponsesArray: z.array(ToolResponseFromAgentSchema),
    questionType: UserQuestionTypeEnum,
    MCPClient: z.any(),
    applicationNames: z.array(z.string()).nullable().optional(), // BUG FIX: Pass applicationNames for display
    queryDecomposed: z.boolean().optional(),  // Pass through for final step optimization
  }),
  outputSchema: z.object({
    individualResponse: z.string(),
    toolData: z.array(
      z.object({
        toolName: z.string(),
        toolData: z.any(),
      }),
    ),
    chartData: z.any().optional(),
    queryDecomposed: z.boolean().optional(),  // Pass through for final step optimization
  }),
  execute: async ({ inputData, runtimeContext }) => {
    const { userQuestion, toolResponsesArray, MCPClient, questionType, applicationNames, queryDecomposed } =
      inputData;
    const latencyTracker = getLatencyTracker(runtimeContext);

    // Get cross-session negative feedback for AI learning
    const feedbackContext = getFeedbackContext(runtimeContext);
    const feedbackSystemPrompt = formatFeedbackSystemPrompt(feedbackContext);

    latencyTracker?.markStepStart("individualResponse");

    try {
    // Process each tool response in parallel
    const toolDataArr = await Promise.all(
      toolResponsesArray.map(async (response) => {
        if (response.tool_call_error) {
          console.log("Tool error: ", response.tool_name, response.error_message);

          // Categorize error and generate user-friendly message
          const friendlyToolName = getToolLabelForConsolidation(response.tool_name);
          const categorizedError = categorizeServerError(
            response.error_message || 'Unknown error',
            friendlyToolName
          );

          // Format as user-friendly response (hides technical details)
          const userMessage = formatErrorResponse(categorizedError, friendlyToolName);

          return {
            toolName: response.tool_name,
            toolData: null,
            individualResponse: userMessage,
          };
        } else {
          // Defensive check: Handle both old structure (direct content) and new structure (wrapped in ServerResponseModelSchema)
          let responseData: z.infer<typeof APIResponseModelSchema>;

          // DEBUG: Log the full response structure
          console.log(`[DEBUG] Tool: ${response.tool_name}, has tool_response: ${!!response.tool_response}, type: ${typeof response.tool_response}`);
          if (response.tool_response && typeof response.tool_response === 'object') {
            console.log(`[DEBUG] Tool response keys: ${Object.keys(response.tool_response).join(', ')}`);
            console.log(`[DEBUG] Has 'data' key: ${'data' in response.tool_response}, data value: ${JSON.stringify(response.tool_response.data).substring(0, 200)}`);
          }

          if (response.tool_response && typeof response.tool_response === 'object' && 'data' in response.tool_response) {
            // New structure: tool_response has .data property
            responseData = response.tool_response.data as z.infer<typeof APIResponseModelSchema>;
          } else {
            // Old structure: tool_response IS the data directly
            responseData = response.tool_response as z.infer<typeof APIResponseModelSchema>;
          }

          // Additional safety check - handle null/undefined response gracefully
          if (!responseData) {
            console.log("Tool response data is null/undefined: ", response.tool_name);

            // Use proper error categorization (don't expose internal tool names)
            const categorizedError = categorizeServerError(
              "Service returned empty response",
              response.tool_name
            );

            // Use getDisplayName for consistent project name display
            const displayName = getDisplayName(
              applicationNames,
              null,
              userQuestion
            );

            return {
              toolName: response.tool_name,
              toolData: null,
              individualResponse: formatErrorResponse(categorizedError, displayName),
            };
          }

          let statusFormatted = "";
          let rawTableData = null;

          if (questionType === "detailed" || questionType === "comparison") {
            // Step 2 - Format the text for LLM prompt
            // NOTE: "comparison" queries need detailed analysis same as "detailed"

            // ═══════════════════════════════════════════════════════════════════════
            // CRITICAL FIX: Early return for error responses
            // When status="error", the server has already determined failure.
            // - statusNExplanation will be null (no analysis possible)
            // - projectsData may be null or empty
            // - DO NOT call LLM - use errorMsg directly for user messaging
            // ═══════════════════════════════════════════════════════════════════════
            if (responseData.status === "error") {
              console.log(`[StepGenerateResponse] Tool ${response.tool_name} returned error: ${responseData.errorMsg}`);

              // Categorize the error for user-friendly messaging
              const categorizedError = categorizeServerError(
                responseData.errorMsg,
                response.tool_name
              );

              // Use getDisplayName for consistent project name display
              const displayName = getDisplayName(
                applicationNames,
                responseData.projectName_fromUser,
                userQuestion
              );

              // Log error category for monitoring
              console.log(`[StepGenerateResponse] Error category: ${categorizedError.category}`);

              // Return immediately - NO LLM analysis for errors
              return {
                toolName: response.tool_name,
                toolData: responseData,
                individualResponse: formatErrorResponse(categorizedError, displayName),
                chartData: null,
              };
            }

            // ═══════════════════════════════════════════════════════════════════════
            // OPTIMIZATION: Early return for Unknown status (no data to analyze)
            // When totalProjectCount=0 or status='Unknown', skip LLM call
            // - Server already provided clear explanation
            // - No metrics to analyze (0 rows)
            // - Saves ~4s latency + LLM cost
            // ═══════════════════════════════════════════════════════════════════════
            const hasUnknownStatus = responseData.statusNExplanation?.some(
              s => s.status?.toLowerCase() === 'unknown'
            );
            const hasNoData = (responseData.totalProjectCount === 0) ||
                              (responseData.projectsData?.rows?.length === 0);

            if (hasUnknownStatus && hasNoData) {
              console.log(`[StepGenerateResponse] Unknown status with no data - skipping LLM call (optimization)`);

              const displayName = getDisplayName(
                applicationNames,
                responseData.projectName_fromUser,
                userQuestion
              );

              // Use server's explanation directly (no LLM needed)
              const serverExplanation = (responseData.statusNExplanation ?? [])
                .map(s => s.explanation)
                .join('\n');

              // Format response without LLM call
              const cannedResponse = `### ${displayName}:
Status unknown ⚪

#### Explanation:
${serverExplanation}

#### Recommendations:
1. **[HIGH]** Verify that this project is configured in the monitoring system
2. **[MEDIUM]** Check project name mapping in project_mapping.json
3. **[LOW]** If project is new, allow time for first data ingestion cycle
`;

              return {
                toolName: response.tool_name,
                toolData: responseData,
                individualResponse: cannedResponse,
                chartData: null,
              };
            }

            // ═══════════════════════════════════════════════════════════════
            // DOMAIN GUIDANCE + SAMPLE RESPONSE DETECTION (shared across all format paths)
            // ═══════════════════════════════════════════════════════════════
            const rawDomainGuidance = getComplementaryGuidance(
              [{ toolName: response.tool_name, toolData: responseData }],
              userQuestion
            );
            const isOperationalTool = response.tool_name.toLowerCase().includes('servicenow')
              || response.tool_name.toLowerCase().includes('statuspage');
            // Operational tools have no sprint-aligned DB data — suppress all context injection
            const domainGuidance = isOperationalTool ? null : rawDomainGuidance;
            // Per-domain sample response (extracted from OUTPUT_STRUCTURE_STANDARD for token efficiency)
            const sampleResponse = getSampleResponse(
              [{ toolName: response.tool_name, toolData: responseData }]
            );
            // ═══════════════════════════════════════════════════════════════

            // ═══════════════════════════════════════════════════════════════
            // HISTORICAL CONTEXT INJECTION (REFACTORED - 2026-03-25)
            // Use pre-fetched historical context from runtimeContext
            // BYPASS path: Fetched in PARALLEL with tool call (StepToolCallConcurrent bypass block)
            // Non-bypass path: Fetched SEQUENTIALLY in StepToolCallConcurrent after CallToolForResponse (non-comparison only)
            // Both paths store result in runtimeContext('bypassHistoricalContext')
            // ═══════════════════════════════════════════════════════════════
            let historicalContext = runtimeContext.get('bypassHistoricalContext') as string | null;
            // Clear from runtimeContext after reading (avoid reuse in subsequent queries)
            runtimeContext.set('bypassHistoricalContext', null);

            if (historicalContext) {
              console.log(`[StepGenerateResponse] ✓ Historical context available`);
            } else {
              console.log(`[StepGenerateResponse] ℹ️ Historic data not available`);
            }
            // ═══════════════════════════════════════════════════════════════

            // SUCCESS PATH: Continue with unified table/LLM analysis logic
            // DEPRECATED: Non-table path below (else branch) is kept for reference but no longer used.
            // All tool responses now route through the unified table/LLM path.
            // The LLM handles any JSON shape — format === "table" is only needed for chart extraction.
              // ═══════════════════════════════════════════════════════════════════════
              // BUG FIX: 3-Layer Status Validation
              // Layer 1: Tool status from statusNExplanation
              // Layer 2: Data validation against thresholds
              // Layer 3: Take worst of both (data can override tool's incorrect assessment)
              // ═══════════════════════════════════════════════════════════════════════

              // STEP 1: Get status from tool's statusNExplanation (may be incorrect)
              let toolStatus = "unknown";  // Default to unknown (not green)
              if (Array.isArray(responseData.statusNExplanation) && responseData.statusNExplanation.length > 0) {
                const allStatuses = responseData.statusNExplanation
                  .map((item: any) => (item?.status || "unknown").toLowerCase());

                // Use getWorstStatusCombined to handle unknown filtering
                toolStatus = getWorstStatusCombined(...allStatuses);
              }

              // STEP 2: Validate status against actual data (critical for aggregate queries)
              const dataStatus = validateStatusFromData(responseData.projectsData, response.tool_name);

              // STEP 3: Take the WORST status (data validation can override tool)
              const worstStatus = getWorstStatusCombined(toolStatus, dataStatus);

              // STEP 4: Log if we're overriding (for debugging)
              if (dataStatus && dataStatus !== toolStatus) {
                console.log(`[STATUS OVERRIDE] Tool reported "${toolStatus}", data shows "${dataStatus}" → using "${worstStatus}"`);
              }

              // STEP 5: Set bubble based on final status
              let bubble = "🟢";
              if (worstStatus === "red") {
                bubble = "🔴";
              } else if (worstStatus === "yellow") {
                bubble = "🟡";
              } else if (worstStatus === "unknown") {
                bubble = "⚪";
              }

              // Deterministic logic: check if statusNExplanation is empty
              let llmExplain = "";
              // FIX H3: Wrap LLM calls in try-catch to prevent crash on LLM failures
              try {
                if (!responseData.statusNExplanation || responseData.statusNExplanation.length === 0) {
                  // Empty statusNExplanation - analyze query results directly
                  const tableRowCount = responseData.projectsData?.rows?.length || 0;

                  // ✅ Smart severity sorting: prioritize critical items before truncation
                  const truncatedTable = tableRowCount > MAX_ROWS_FOR_LLM && responseData.projectsData?.format === "table"
                    ? { ...responseData.projectsData, rows: sortAndTruncateBySeverity(responseData.projectsData.rows, responseData.projectsData.headers || [], MAX_ROWS_FOR_LLM) }
                    : responseData.projectsData;

                  const userPrompt = `
---
USER QUESTION: "${userQuestion}"

${TOOL_ANALYSIS_INSTRUCTIONS}

Analyze this performance/metrics data and provide key insights:

---
**PRE-CALCULATED STATUS: ${worstStatus.toUpperCase()} ${bubble}**

Status Thresholds:
APM (Backend): Red 🔴 >500ms · Yellow 🟡 300-500ms · Green 🟢 ≤300ms
RUM (Frontend): Red 🔴 >4000ms · Yellow 🟡 2500-4000ms · Green 🟢 ≤2500ms
(Worst of APM + RUM determines overall status)

IMPORTANT:
1. The status ${worstStatus.toUpperCase()} ${bubble} is ALREADY displayed in the header above your response
2. Do NOT include a separate "#### Status:" section in your output
3. Instead, explain WHY this ${worstStatus.toUpperCase()} status applies within your Summary section
---

TABLE DATA (${tableRowCount} rows total${tableRowCount > MAX_ROWS_FOR_LLM ? `, showing first ${MAX_ROWS_FOR_LLM}` : ''}):
${JSON.stringify(truncatedTable, null, 2)}
${responseData.projectsData?.aggregations ? `\n\nAGGREGATED DATA (complete — use this for per-OS, per-department, and version distribution answers):\n${JSON.stringify(responseData.projectsData.aggregations, null, 2)}` : ''}
`;
                  const tablePrompt = questionType === "comparison" ? TABLE_FORMATTING_COMPARISON : TABLE_FORMATTING_CONTEXTUAL;
                  const basePrompt = questionType === "comparison"
                    ? PROMPT_APP_ANALYSIS
                    : `You are analyzing application performance/metrics data.

Your PRIMARY goal is to answer the USER QUESTION provided in the prompt.
- Frame your response as a direct answer to their question
- Include ALL details, metrics, and supporting evidence (do NOT skip anything)
- Use the data to support your answer with complete information
- Be specific with numbers and metrics
- Provide a concise analysis highlighting patterns, concerns, and good performance indicators
- Present every relevant data point while keeping the user's question in focus

${OUTPUT_STRUCTURE_STANDARD}`;

                  // ═══════════════════════════════════════════════════════════════
                  // DOMAIN GUIDANCE + SAMPLE + HISTORICAL CONTEXT INJECTION (Location 1: Empty Status Path)
                  // Combines domain guidance, per-domain sample, and historical trend data for richer analysis
                  // ═══════════════════════════════════════════════════════════════
                  const enhancedBasePrompt = [
                    domainGuidance,
                    sampleResponse,
                    historicalContext,
                    historicalContext?.includes("SPRINT CONTEXT") ? SPRINT_TIMING_LABELS : null,
                    historicalContext?.includes("REMEDIATION PLAN CONTEXT") ? REMEDIATION_PLAN_LABELS : null,
                    `\n---\nTOOL RESPONSE ANALYSIS\n---\n`,
                    basePrompt
                  ].filter(Boolean).join('\n\n');

                  console.log(`[StepGenerateResponse:3589] Tool ${response.tool_name}: ${domainGuidance ? 'DOMAIN+' : ''}${sampleResponse ? 'SAMPLE+' : ''}${historicalContext ? 'HISTORICAL' : 'BASE'}`);

                  const systemPrompt = `${enhancedBasePrompt}\n\n${tablePrompt}`;

                  // Token limit: 25000 for Qualys infrastructure tools (velocity + clearance math needs space), 16000 otherwise
                  const isQualysInfrastructure = response.tool_name?.toLowerCase().includes('qualys');
                  const maxTokens = isQualysInfrastructure ? 25000 : 16000;
                  llmExplain = await LLMCall(
                    userPrompt,
                    getQnAAgent(runtimeContext.get("selectedModel")),
                    feedbackSystemPrompt + systemPrompt, // Prepend feedback context
                    null,  // outputSchema
                    maxTokens  // Adaptive token limit (NEW - 2026-02-15)
                  );
                } else {
                  // statusNExplanation available - expand on it
                  const tableRowCount = responseData.projectsData?.rows?.length || 0;

                  // ✅ Smart severity sorting: prioritize critical items before truncation
                  const truncatedTable = tableRowCount > MAX_ROWS_FOR_LLM && responseData.projectsData?.format === "table"
                    ? { ...responseData.projectsData, rows: sortAndTruncateBySeverity(responseData.projectsData.rows, responseData.projectsData.headers || [], MAX_ROWS_FOR_LLM) }
                    : responseData.projectsData;

                  const userPrompt = `
---
USER QUESTION: "${userQuestion}"

${TOOL_ANALYSIS_INSTRUCTIONS}

### APPLICATION_STATUS AND EXPLANATION:
${JSON.stringify(filterStatusNExplanationForLLM(responseData.statusNExplanation, worstStatus))}

### QUERY_RESULTS (${tableRowCount} rows total${tableRowCount > MAX_ROWS_FOR_LLM ? `, showing first ${MAX_ROWS_FOR_LLM}` : ''}):
${JSON.stringify(truncatedTable, null, 2)}
${responseData.projectsData?.aggregations ? `\n\nAGGREGATED DATA (complete — use this for per-OS, per-department, and version distribution answers):\n${JSON.stringify(responseData.projectsData.aggregations, null, 2)}` : ''}
`;
                  const tablePrompt = questionType === "comparison" ? TABLE_FORMATTING_COMPARISON : TABLE_FORMATTING_CONTEXTUAL;
                  const basePrompt = questionType === "comparison"
                    ? PROMPT_APP_ANALYSIS
                    : `Your PRIMARY goal is to answer the USER QUESTION provided in the prompt.
- Frame your response as a direct answer to their question
- Include ALL details and supporting evidence (do NOT skip anything)
- Expand on the APPLICATION_STATUS AND EXPLANATION
- Explain why the status was selected
- Provide concise details from the tool responses to support your answer
- Present complete data while keeping the user's question in focus

${OUTPUT_STRUCTURE_STANDARD}`;

                  // ═══════════════════════════════════════════════════════════════
                  // DOMAIN GUIDANCE + SAMPLE + HISTORICAL CONTEXT INJECTION (Location 2: Has Status Path)
                  // Reuse domainGuidance, sampleResponse, and historicalContext from outer scope
                  // ═══════════════════════════════════════════════════════════════
                  const enhancedBasePrompt2 = [
                    domainGuidance,
                    sampleResponse,
                    historicalContext,
                    historicalContext?.includes("SPRINT CONTEXT") ? SPRINT_TIMING_LABELS : null,
                    historicalContext?.includes("REMEDIATION PLAN CONTEXT") ? REMEDIATION_PLAN_LABELS : null,
                    `\n---\nTOOL RESPONSE ANALYSIS\n---\n`,
                    basePrompt
                  ].filter(Boolean).join('\n\n');

                  console.log(`[StepGenerateResponse:3659] Tool ${response.tool_name}: ${domainGuidance ? 'DOMAIN+' : ''}${sampleResponse ? 'SAMPLE+' : ''}${historicalContext ? 'HISTORICAL' : 'BASE'}`);

                  const systemPrompt = `${enhancedBasePrompt2}\n\n${tablePrompt}`;

                  // Token limit: 25000 for Qualys infrastructure tools (velocity + clearance math needs space), 16000 otherwise
                  const isQualysInfrastructure2 = response.tool_name?.toLowerCase().includes('qualys');
                  const maxTokens = isQualysInfrastructure2 ? 25000 : 16000;
                  llmExplain = await LLMCall(
                    userPrompt,
                    getQnAAgent(runtimeContext.get("selectedModel")),
                    feedbackSystemPrompt + systemPrompt, // Prepend feedback context
                    null,  // outputSchema
                    maxTokens  // Adaptive token limit (NEW - 2026-02-15)
                  );
                }

                // ✅ FIX: Validate LLM response - detect infinite dashes or excessive length
                const EXCESSIVE_DASH_PATTERN = /-{50,}/;  // 50+ consecutive dashes
                // Umbrella/Qualys tools return rich nested data that produces longer structured answers
                const isVerboseTool = response.tool_name?.toLowerCase().includes('qualys') ||
                  response.tool_name?.toLowerCase().includes('umbrella') ||
                  response.tool_name?.toLowerCase().includes('sentinelone') ||
                  response.tool_name?.toLowerCase().includes('silverfort');
                const MAX_RESPONSE_LENGTH = isVerboseTool ? 50000 : 20000;

                if (EXCESSIVE_DASH_PATTERN.test(llmExplain) || llmExplain.length > MAX_RESPONSE_LENGTH) {
                  console.warn('[StepGenerateResponse] LLM generated invalid response (excessive dashes or too long), using fallback');
                  llmExplain = "Analysis completed. Please see the data table below for details.";

                  // Append manual table as fallback
                  if (responseData.projectsData?.format === "table" && responseData.projectsData?.rows?.length > 0) {
                    const tableData = responseData.projectsData as z.infer<typeof TableDataSchema>;
                    const tableFormat = toMarkdownTable(tableData);
                    llmExplain += `\n\n${tableFormat}`;
                  }
                }

                // ✅ FIX: Validate LLM response - detect garbage numeric patterns (safety net for prompt fix)
                const GARBAGE_NUMERIC_PATTERN = /(?:\d+\+){10,}\d+/;  // 10+ consecutive "number+" patterns

                if (GARBAGE_NUMERIC_PATTERN.test(llmExplain)) {
                  console.warn('[StepGenerateResponse] LLM generated garbage numeric pattern (e.g., "0+0+0..."), using fallback');
                  llmExplain = "Analysis completed. Please see the data table below for details.";

                  // Append manual table as fallback
                  if (responseData.projectsData?.format === "table" && responseData.projectsData?.rows?.length > 0) {
                    const tableData = responseData.projectsData as z.infer<typeof TableDataSchema>;
                    const tableFormat = toMarkdownTable(tableData);
                    llmExplain += `\n\n${tableFormat}`;
                  }
                }
              } catch (llmError) {
                console.error("LLM explanation generation failed:", llmError);
                llmExplain = "Analysis unavailable - please refer to the data above.";

                // Fallback: Append manual table if LLM fails and table data is available
                if (responseData.projectsData?.format === "table" && responseData.projectsData?.rows?.length > 0) {
                  const tableData = responseData.projectsData as z.infer<typeof TableDataSchema>;
                  const tableFormat = toMarkdownTable(tableData);
                  llmExplain += `\n\n${tableFormat}`;
                  console.log('[StepGenerateResponse] Fallback: appended manual table after LLM failure');
                }
              }

              rawTableData = null;
              if (
                responseData.projectsData?.format &&
                responseData.projectsData.format === "table"
              ) {
                const tableData = responseData.projectsData as z.infer<typeof TableDataSchema>;

                // ✅ REMOVED: Manual table generation - LLM handles ALL table formatting
                // LLM generates markdown table in llmExplain based on context
                // No hardcoded limits - LLM decides what to show

                // ✅ KEEP UNCHANGED: Extract full data for toolData/charts
                if (tableData.headers && tableData.rows && tableData.rows.length > 0) {
                  rawTableData = extractRawTableData(tableData);  // Full table for frontend
                }
              }

              // LLM response (llmExplain) already contains complete formatted response with headers
              // The new OUTPUT_STRUCTURE_STANDARD includes all headers and formatting
              statusFormatted += `\n\n${llmExplain}`;

            return {
              toolName: response.tool_name,
              toolData: responseData,
              individualResponse: statusFormatted,
              chartData: rawTableData,
            };
          } else {
            // ═══════════════════════════════════════════════════════════════════════
            // CRITICAL FIX: Error early return for standard responses too
            // ═══════════════════════════════════════════════════════════════════════
            if (responseData.status === "error") {
              console.log(`[StepGenerateResponse] Standard path - Tool ${response.tool_name} error: ${responseData.errorMsg}`);

              const categorizedError = categorizeServerError(
                responseData.errorMsg,
                response.tool_name
              );

              return {
                toolName: response.tool_name,
                toolData: responseData,
                individualResponse: formatErrorResponse(
                  categorizedError,
                  responseData.projectName_fromUser
                ),
                chartData: null,
              };
            }

            // SUCCESS PATH: Continue with existing logic...
            statusFormatted = "";
            rawTableData = null;

            if (
              responseData.projectsData?.format &&
              responseData.projectsData.format === "table"
            ) {
              const tableData = responseData.projectsData as z.infer<typeof TableDataSchema>;

              // ✅ FIX #2: Use LLM to generate context-aware summary table (consistent with detailed response)
              try {
                const tableRowCount = tableData.rows?.length || 0;

                // ✅ Smart severity sorting: prioritize critical items before truncation
                const truncatedTable = tableRowCount > MAX_ROWS_FOR_LLM
                  ? { ...tableData, rows: sortAndTruncateBySeverity(tableData.rows, tableData.headers || [], MAX_ROWS_FOR_LLM) }
                  : tableData;

                const userPrompt = `
                  Analyze this data and provide a concise summary with key findings:

                  TABLE DATA (${tableRowCount} rows total${tableRowCount > MAX_ROWS_FOR_LLM ? `, showing first ${MAX_ROWS_FOR_LLM}` : ''}):
                  ${JSON.stringify(truncatedTable, null, 2)}
                  ${(truncatedTable as any)?.aggregations ? `\n\nAGGREGATED DATA (complete — use this for per-OS, per-department, and version distribution answers):\n${JSON.stringify((truncatedTable as any).aggregations, null, 2)}` : ''}

                  User Question: "${userQuestion}"
                `;

                const systemPrompt = `
You are a data analyst. Provide a brief summary of the data with key insights.

${OUTPUT_STRUCTURE_STANDARD}

${TABLE_FORMATTING_CONTEXTUAL}
`;

                // Get feedback context if available
                const feedbackSystemPrompt = runtimeContext.get("feedbackSystemPrompt") || "";

                const llmTableResponse = await LLMCall(
                  userPrompt,
                  getQnAAgent(runtimeContext.get("selectedModel")),
                  feedbackSystemPrompt + systemPrompt,
                );

                statusFormatted += `\n\n${llmTableResponse}`;
              } catch (error) {
                // Fallback to manual markdown table on LLM failure
                console.warn("=> LLM table generation failed, using fallback:", error);
                const tableFormat = toMarkdownTable(tableData);
                statusFormatted += `\n\n${tableFormat}`;
              }

              // Generate raw table data for frontend (Rasa compatible) - UNCHANGED
              if (tableData.headers && tableData.rows && tableData.rows.length > 0) {
                rawTableData = extractRawTableData(tableData);
              }
            }

            return {
              toolName: response.tool_name,
              toolData: responseData,
              individualResponse: statusFormatted,
              chartData: rawTableData,
            };
          }
        }
      }),
    );

    // ==========================================================================
    // MULTI-TOOL CONSOLIDATION: Prevent duplicate project headers
    // When multiple tools (e.g., Jira + SonarQube) return data for the SAME
    // project, consolidate into ONE status section with combined analysis.
    // This fixes the bug where "quality posture of X" shows duplicate headers.
    // ==========================================================================
    const consolidatedToolDataArr = consolidateSameProjectResponses(toolDataArr);

    // Aggregate all individual responses (now consolidated)
    const allResponses = consolidatedToolDataArr
      .map((item) => item?.individualResponse)
      .join("\n\n");

    // Collect and TRANSFORM chart data to schema-compliant format
    // Use consolidated array to avoid duplicate charts for same project
    const allChartData = consolidatedToolDataArr
      .map((item) => {
        if (!item?.chartData) return null;

        // Transform raw table data to ChartVisualization (schema-compliant)
        return transformToChartSchema(item.chartData, {
          toolName: item.toolName,
          projectName: item.toolData?.projectName_fromUser,
          userQuery: userQuestion
        });
      })
      .filter((chartData) => chartData !== null);

    // Return the final answer and toolData array (using consolidated results)
    return {
      individualResponse: allResponses,
      // Use consolidated array to match the response structure
      toolData: consolidatedToolDataArr.map(({ toolName, toolData }) => ({
        toolName,
        toolData,
      })),
      chartData: allChartData.length > 0 ? allChartData : null,
      queryDecomposed: queryDecomposed,  // Pass through for final step optimization
    };
    } finally {
      latencyTracker?.markStepEnd("individualResponse");
    }
  },
});

// =============================================================================
// SUMMARY TABLE GENERATION HELPERS
// =============================================================================

/**
 * Extracts the key metric from tool data for summary table display.
 * Maps tool names to their primary metrics (e.g., critical bugs, latency).
 *
 * @param toolName - Internal tool name (e.g., "jira_jira_query_natural_language")
 * @param toolData - Tool response data containing metrics
 * @returns Object with metricLabel and metricValue for display
 */
function extractKeyMetricForSummary(toolName: string, toolData: any): {metricLabel: string, metricValue: string | number} {
  const normalizedName = toolName.replace(/^demo_/i, '');

  // Jira bugs
  if (normalizedName.includes('jira')) {
    const critical = toolData?.issueCount?.total_count_dict?.Critical || 0;
    const blocker = toolData?.issueCount?.total_count_dict?.Blocker || 0;
    const high = toolData?.issueCount?.total_count_dict?.High || 0;
    const major = toolData?.issueCount?.total_count_dict?.Major || 0;
    return {
      metricLabel: 'Critical/Blocker',
      metricValue: critical + blocker
    };
  }

  // Snyk vulnerabilities
  if (normalizedName.includes('snyk')) {
    const critical = toolData?.issueCount?.total_count_dict?.CRITICAL || 0;
    return {
      metricLabel: 'Critical Vulns',
      metricValue: critical
    };
  }

  // Datadog performance
  if (normalizedName.includes('datadog')) {
    const latency = toolData?.summary_metrics?.average_latency_ms;
    return {
      metricLabel: 'Avg Latency (ms)',
      metricValue: latency ? Math.round(latency) : 'N/A'
    };
  }

  // SonarQube quality
  if (normalizedName.includes('sonar')) {
    const reliability = toolData?.projectsData?.reliability_rating;
    return {
      metricLabel: 'Reliability',
      metricValue: reliability || 'N/A'
    };
  }

  // Fallback
  return {
    metricLabel: 'Status',
    metricValue: 'See details'
  };
}

/**
 * Builds a comparison table for a single project with multiple tools.
 * Creates a markdown table showing key metrics from each tool side-by-side.
 *
 * @param toolData - Consolidated tool data containing _individualToolData array
 * @returns Markdown table string or empty string if no data
 */
function buildToolComparisonTable(toolData: any): string {
  // Extract individual tool data
  const individualData = toolData?._individualToolData;
  if (!individualData || !Array.isArray(individualData) || individualData.length === 0) {
    return "";
  }

  console.log(`[buildToolComparisonTable] Building table with ${individualData.length} tool(s)`);

  // Build table rows
  const rows = individualData.map(item => {
    const toolLabel = getToolLabelForConsolidation(item.toolName);
    const statusBubble = getStatusBubbleForConsolidation(item.status);
    const { metricLabel, metricValue } = extractKeyMetricForSummary(item.toolName, item.toolData);

    // Capitalize status for display (red -> Red)
    const statusDisplay = item.status.charAt(0).toUpperCase() + item.status.slice(1);

    return `| ${toolLabel} | ${metricLabel} | ${metricValue} | ${statusBubble} ${statusDisplay} |`;
  });

  // Build complete table
  const table = [
    '| Tool | Metric | Value | Status |',
    '|------|--------|-------|--------|',
    ...rows
  ].join('\n');

  return table;
}

/**
 * Main orchestrator for summary table generation.
 * Detects query type (single project vs. multi-project) and routes to appropriate builder.
 *
 * @param combinedToolData - Array of tool data items from workflow
 * @returns Markdown table string or empty string if no table needed
 */
function buildSummaryTable(combinedToolData: any[]): string {
  if (combinedToolData.length === 0) {
    return "";
  }

  // Check if single project with multiple tools
  const firstItem = combinedToolData[0];
  if (firstItem?.toolData?._individualToolData && firstItem.toolData._individualToolData.length > 1) {
    // Single project, multiple tools - build comparison table
    console.log(`[buildSummaryTable] Detected single project with ${firstItem.toolData._individualToolData.length} tools`);
    return buildToolComparisonTable(firstItem.toolData);
  }

  // Multi-project comparison or single tool (future enhancement)
  // For now, skip table generation - no comparison needed
  console.log(`[buildSummaryTable] Skipping table generation (single tool or multi-project)`);
  return "";
}

// =============================================================================
// END OF SUMMARY TABLE GENERATION HELPERS
// =============================================================================

export const StepFinalAggregatedResponse = createStep({
  id: "StepFinalAggregatedResponse",
  description: "Generates a final aggregated response from all tool responses.",
  inputSchema: z.object({
    questionType: UserQuestionTypeEnum,
    question: z.string(),
    combinedResponses: z.string(),
    combinedToolData: z.array(
      z.object({ toolName: z.string(), toolData: z.any() }),
    ),
    combinedChartData: z.any().nullable().optional(),
    // ✅ FIX BUG #3: Accept msgHist for conversation context in final aggregation
    msgHist: z.array(z.object({
      question: z.string(),
      answer: z.string(),
      toolDataArray: z.array(z.object({ toolName: z.string(), toolData: z.any() })).nullable().optional(),
    })).nullable().optional(),
    // ✅ Accept cardContext for card session awareness in final aggregation
    cardContext: z.array(z.any()).nullable().optional(),
    // ✅ queryDecomposed flag: Skip redundant LLM call for SQL Agent comparisons (Datadog/Snyk)
    // - false: SQL Agent handled multi-project natively, response already contains comparison
    // - true: Query was decomposed into separate calls, needs synthesis LLM call
    queryDecomposed: z.boolean().optional(),
  }),
  outputSchema: WorkflowResponseSchema,
  execute: async ({ inputData, writer, runtimeContext }) => {
    const {
      questionType,
      question,
      combinedResponses,
      combinedToolData,
      combinedChartData,
      msgHist,
      cardContext,
      queryDecomposed,
    } = inputData;
    const latencyTracker = getLatencyTracker(runtimeContext);

    latencyTracker?.markStepStart("finalAnswer");

    // ✅ FIX BUG #3: Format conversation history with tool information
    let conversationContext = "";
    if (msgHist && msgHist.length > 0) {
      conversationContext = msgHist
        .map((msg) => {
          let formatted = `Human: ${msg.question}\nAI: ${msg.answer}`;
          // Include tool names so LLM can see which tools were used previously
          if (msg.toolDataArray && msg.toolDataArray.length > 0) {
            const toolNames = msg.toolDataArray.map(t => t.toolName).join(", ");
            formatted += `\n[Tools used: ${toolNames}]`;
          }
          return formatted;
        })
        .join("\n\n");
      conversationContext = `CONVERSATION HISTORY (for reference):\n${conversationContext}\n\n`;
      console.log(`[StepFinalAggregatedResponse] Including conversation context: ${msgHist.length} previous messages`);
    }

    // ✅ Format card context for session awareness
    let cardContextInfo = "";
    if (cardContext && Array.isArray(cardContext) && cardContext.length > 0) {
      const cardSummary = cardContext
        .filter(card => card && (card.cardType || card.data || card.content))
        .map(card => `- ${card.cardType || 'Unknown Card'} (${card.projectName || 'N/A'})`)
        .join('\n');
      if (cardSummary) {
        cardContextInfo = `\n\nCARDS IN SESSION:\n${cardSummary}\n`;
        console.log(`[StepFinalAggregatedResponse] Including card context: ${cardContext.length} cards`);
      }
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // SPECIAL CASE: "What projects are available?" - No tools needed
    // When no tools returned data AND user is asking about available projects,
    // return the project list directly from projectMapping.json
    // ═══════════════════════════════════════════════════════════════════════════
    const questionLower = question.toLowerCase();
    const isAskingForProjects = (
      (questionLower.includes('project') || questionLower.includes('application') || questionLower.includes('app')) &&
      (questionLower.includes('available') || questionLower.includes('list') || questionLower.includes('what') || questionLower.includes('which') || questionLower.includes('show'))
    );

    if (combinedToolData.length === 0 && isAskingForProjects) {
      console.log('[StepFinalAggregatedResponse] Detected "available projects" query with no tool data - returning project list');

      const projectMapping = getProjectMapping();
      const projectNames = Object.keys(projectMapping);

      // Group projects by category/type if possible
      const projectList = projectNames
        .filter(name => !name.startsWith('_')) // Exclude internal keys
        .sort()
        .map(name => {
          const config = projectMapping[name] as any;
          const services: string[] = [];
          if (config.snyk) services.push('Snyk');
          if (config.jira) services.push('Jira');
          if (config.sonarqube) services.push('SonarQube');
          if (config.datadog_apm || config.datadog_rum) services.push('Datadog');
          if (config.servicenow) services.push('ServiceNow');
          if (config.statuspage) services.push('Statuspage');
          if (config.qualys) services.push('Qualys');

          const displayName = formatDisplayName(name);
          return `| ${displayName} | ${services.join(', ') || 'N/A'} |`;
        });

      const projectListResponse = `### Available Projects

Here are the **${projectNames.length} projects** currently configured in the system:

| Project Name | Available Services |
|--------------|-------------------|
${projectList.join('\n')}

**How to use:**
- Ask about a specific project: "What are the Snyk vulnerabilities for **CMDM**?"
- Compare projects: "Compare performance of **CPTK** vs **SFDC**"
- Check bugs: "Show me the Jira bugs for **Payment Portal**"

**Tip:** You can use project names, abbreviations, or common aliases (e.g., "CPTK", "Chairperson Toolkit", or "bookfairs-cptk" all work).
`;

      latencyTracker?.markStepEnd("finalAnswer");

      return {
        finalResponse: projectListResponse,
        latencyRecod: latencyTracker?.getStepBreakdownLegacy() ?? getDefaultLatencyBreakdown(),
        toolDataArray: [],
        userQuesType: questionType,
        chartData: null,
      };
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // TEAM COMPARISON: Handle sprint/team comparison queries
    // When no tool data is returned but question is about sprint comparison,
    // fetch data from TeamComparisonService and generate insights response
    // ═══════════════════════════════════════════════════════════════════════════
    if (combinedToolData.length === 0 && !combinedResponses) {
      const { isTeamComparison, teamNames, topN, isDashboard } = detectTeamComparisonQuery(question);

      if (isTeamComparison) {
        console.log(`[StepFinalAggregatedResponse] Team comparison query detected - fetching from TeamComparisonService`);
        console.log(`[StepFinalAggregatedResponse] Team names: ${teamNames.join(', ')}, topN: ${topN}, isDashboard: ${isDashboard}`);

        try {
          const teamComparisonService = getTeamComparisonService();
          let comparisonResult;

          if (teamNames.length >= 2) {
            // Compare specific teams
            console.log(`[StepFinalAggregatedResponse] Comparing specific teams: ${teamNames.join(', ')}`);
            comparisonResult = await teamComparisonService.compareTeams(teamNames);
          } else if (topN > 0) {
            // Get top N teams
            console.log(`[StepFinalAggregatedResponse] Getting top ${topN} teams`);
            const teams = await teamComparisonService.getTopTeams(topN);
            comparisonResult = teamComparisonService.buildComparisonResult(teams);
          } else if (isDashboard) {
            // Get all teams for dashboard view
            console.log(`[StepFinalAggregatedResponse] Getting all teams for dashboard`);
            const teams = await teamComparisonService.getAllTeams();
            comparisonResult = teamComparisonService.buildComparisonResult(teams);
          } else {
            // Default: get top 3 teams for general comparison
            console.log(`[StepFinalAggregatedResponse] Getting top 3 teams for comparison`);
            const teams = await teamComparisonService.getTopTeams(3);
            comparisonResult = teamComparisonService.buildComparisonResult(teams);
          }

          // Generate LLM-powered insights
          const modelName = (runtimeContext.get("selectedModel") as SupportedModel) || "gpt-5.4-mini";
          console.log(`[StepFinalAggregatedResponse] Generating LLM insights with model: ${modelName}`);

          const llmInsights = await generateLLMInsightsForTeamComparison(
            comparisonResult.teams,
            modelName
          );

          // Generate text response from LLM insights
          const displayTeamNames = comparisonResult.teams.map(t => t.application_name || t.team_name);
          const textResponse = generateTeamComparisonTextResponse(
            llmInsights,
            displayTeamNames,
            comparisonResult.summary
          );

          console.log(`[StepFinalAggregatedResponse] Generated team comparison response with ${llmInsights.length} LLM insights for ${comparisonResult.teams.length} teams`);

          latencyTracker?.markStepEnd("finalAnswer");

          return {
            finalResponse: textResponse,
            latencyRecod: latencyTracker?.getStepBreakdownLegacy() ?? getDefaultLatencyBreakdown(),
            toolDataArray: [{
              toolName: "team_comparison",
              toolData: {
                teams: comparisonResult.teams,
                insights: comparisonResult.insights,
                summary: comparisonResult.summary,
              }
            }],
            userQuesType: questionType,
            chartData: null, // Chart data is handled by cardsApi on frontend
          };
        } catch (teamCompError: any) {
          console.error(`[StepFinalAggregatedResponse] Team comparison error: ${teamCompError.message}`);
          // Fall through to normal fallback error message
        }
      }
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // FALLBACK: Empty tool responses for other queries
    // ═══════════════════════════════════════════════════════════════════════════
    if (combinedToolData.length === 0 && !combinedResponses) {
      console.log('[StepFinalAggregatedResponse] No tool data and no responses - returning helpful error');

      const noDataResponse = `### Unable to Process Query

I wasn't able to find the right tool to answer your question: "${question}"

**What you can try:**
- **Be more specific**: Include a project name (e.g., "Show bugs for **CMDM**")
- **Check available projects**: Ask "What projects are available?"
- **Rephrase your question**: Try different keywords like "vulnerabilities", "latency", "bugs", "performance"

**Example queries:**
- "What is the P95 latency for SFDC?"
- "Show me Snyk vulnerabilities for CPTK"
- "Compare bugs between CMDM and Payment Portal"
`;

      latencyTracker?.markStepEnd("finalAnswer");

      return {
        finalResponse: noDataResponse,
        latencyRecod: latencyTracker?.getStepBreakdownLegacy() ?? getDefaultLatencyBreakdown(),
        toolDataArray: [],
        userQuesType: questionType,
        chartData: null,
      };
    }

    if (questionType === "comparison") {
      // ═══════════════════════════════════════════════════════════════════════════
      // OPTIMIZATION: Skip redundant LLM call for SQL Agent comparisons
      //
      // When queryDecomposed === false:
      // - SQL Agent (Datadog/Snyk/SonarQube) handled multi-project query natively
      // - Response already contains comparison data
      // - StepGenerateResponse already generated explanation
      // - NO synthesis LLM call needed (saves ~2-4s)
      //
      // When queryDecomposed === true:
      // - Query was decomposed into separate tool calls (Jira, ServiceNow, etc.)
      // - Multiple responses need synthesis into coherent comparison
      // - Extra LLM call IS needed
      // ═══════════════════════════════════════════════════════════════════════════
      if (queryDecomposed === false) {
        latencyTracker?.markStepEnd("finalAnswer");

        return {
          finalResponse: combinedResponses,
          latencyRecod: latencyTracker?.getStepBreakdownLegacy() ?? getDefaultLatencyBreakdown(),
          toolDataArray: combinedToolData,
          userQuesType: questionType,
          chartData: combinedChartData,
        };
      }

      // ═══════════════════════════════════════════════════════════════════════════
      // DECOMPOSED PATH: Multiple tool responses need synthesis
      // ═══════════════════════════════════════════════════════════════════════════
      // Generate summary table if multiple tools returned data
      let summaryTable = "";
      if (combinedToolData.length > 0) {
        summaryTable = buildSummaryTable(combinedToolData);
        if (summaryTable) {
          summaryTable = `\n\n### Summary Table\n\n${summaryTable}\n\n`;
        }
      }

      const user_prompt = `${conversationContext}${cardContextInfo}
═══════════════════════════════════════════════════════════════════════════════
USER_QUESTION (Tune your response to answer THIS question):
${question}
═══════════════════════════════════════════════════════════════════════════════

${summaryTable}TOOL_RESPONSES:
${combinedResponses}
`;

      // FIX #7: Add try-catch for LLM streaming to handle failures gracefully
      let respOutput = "";
      try {
        const systemPrompt = `${PROMPT_APP_ANALYSIS}

CRITICAL REMINDER:
The user asked: "${question}"
Frame your ENTIRE comparison analysis as a direct answer to this question.
Include ALL details and evidence - do NOT skip anything.

${TABLE_FORMATTING_CONTEXTUAL}`;

        const streamResult = await getQnAAgent(
          runtimeContext.get("selectedModel"),
        ).stream([
          {
            role: "system",
            content: systemPrompt,
          },
          {
            role: "user",
            content: user_prompt,
          },
        ], {
          modelSettings: { maxOutputTokens: 16384 },  // Increased from 4096 to allow detailed analysis with root cause + impact + recommendations
        });

        // FIX #8.2: Await full text instead of manual streaming
        // REASON: writer parameter is undefined in streamVNext(), causing crashes
        // SOLUTION: Return full text, let agentsApi.ts handle HTTP streaming
        respOutput = await streamResult.text;
      } catch (error) {
        console.error('[StepFinalAggregatedResponse] LLM streaming failed for comparison:', error);
        respOutput = "I encountered an error while generating the comparison analysis. Please try again.";
      }

      latencyTracker?.markStepEnd("finalAnswer");

      return {
        finalResponse: respOutput,
        latencyRecod: latencyTracker?.getStepBreakdownLegacy() ?? getDefaultLatencyBreakdown(),
        toolDataArray: combinedToolData,
        userQuesType: questionType,
        chartData: combinedChartData,
      };

    // ═══════════════════════════════════════════════════════════════════════════════
    // DETAILED RESPONSE PATH (Primary path - handles bypass + single-tool + all non-comparison)
    // ═══════════════════════════════════════════════════════════════════════════════
    } else {
      // -- DETAILED RESPONSE

      latencyTracker?.markStepEnd("finalAnswer");

      return {
        finalResponse: combinedResponses,
        latencyRecod: latencyTracker?.getStepBreakdownLegacy() ?? getDefaultLatencyBreakdown(),
        toolDataArray: combinedToolData,
        userQuesType: questionType,
        chartData: combinedChartData,
      };
    }
  },
});
