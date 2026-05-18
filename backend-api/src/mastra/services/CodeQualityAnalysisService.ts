/**
 * CodeQualityAnalysisService - Analyzes code quality metrics using LLM
 *
 * This service:
 * 1. Fetches code quality metrics from CodeQualityMetricsClient
 * 2. Converts the data to a pandas-compatible JSON structure (for DataFrame conversion)
 * 3. Sends the data to an LLM for pattern analysis and remediation recommendations
 */

import { generateText } from "ai";
import { getModelForAgent } from "../agents/agents";
import type { SupportedModel } from "../api/apiSchema";
import {
  CodeQualityMetricsClient,
  type CodeQualityMetricsResult,
  type CodeQualitySprintRow,
} from "../databases/CodeQualityMetricsClient";
// ✅ FIX CRITICAL-3: Import timeout wrapper
import { withTimeout, TimeoutError } from "../utils/timeoutWrapper";

// =============================================================================
// TYPE DEFINITIONS
// =============================================================================

// =============================================================================
// RECOMMENDATION TYPES (for Explore Scenario feature)
// =============================================================================

export interface RecommendationMetric {
  label: string;
  value: string;
}

export interface RecommendationScenario {
  title: string;
  timeline: string;
  current: Record<string, string | number>;
  projected: Record<string, string | number>;
  projectionData: {
    labels: string[];  // e.g., ["Sprint 45", "Sprint +1", "Sprint +2", "Sprint +3"]
    current: number[];
    projected: number[];
  };
  investment: RecommendationMetric[];
  improvements: RecommendationMetric[];
  businessImpact: {
    roi: string;
    savings: string;
    benefit: string;
    metric: string;
    metricValue: string;
  };
}

export interface InsightRecommendation {
  title: string;
  impact: "HIGH" | "MEDIUM" | "LOW";
  details: string;
  metrics: RecommendationMetric[];
  scenario: RecommendationScenario;
}

// Pandas-compatible flat structure for code quality data
export interface CodeQualityDataFrame {
  // Application context
  application_name: string;
  sprint_count: number;

  // Current sprint summary
  current_sprint_name: string;
  current_sprint_end_date: string;
  current_coverage: number | null;
  current_blocker_vulns: number;
  current_critical_vulns: number;
  current_high_vulns: number;
  current_others_vulns: number;
  current_blocker_critical_total: number;
  current_total_vulns: number;

  // Previous sprint comparison
  previous_sprint_name: string;
  previous_coverage: number | null;
  previous_blocker_vulns: number;
  previous_critical_vulns: number;
  previous_high_vulns: number;
  previous_others_vulns: number;
  previous_blocker_critical_total: number;
  previous_total_vulns: number;

  // Coverage metrics
  coverage_trend: "up" | "down" | "stable";
  coverage_change_percent: number;
  avg_coverage_last_3_sprints: number;
  min_coverage: number;
  max_coverage: number;

  // Vulnerability trends
  blocker_critical_trend: "up" | "down" | "stable";
  blocker_critical_change_count: number;
  blocker_critical_change_percent: number;
  total_vulns_trend: "up" | "down" | "stable";
  total_vulns_change_count: number;
  total_vulns_change_percent: number;

  // Aggregated metrics across sprints
  avg_blocker_critical_per_sprint: number;
  avg_total_vulns_per_sprint: number;
  total_blocker_vulns_all_sprints: number;
  total_critical_vulns_all_sprints: number;
  total_high_vulns_all_sprints: number;

  // Sprint-over-sprint velocity
  blocker_critical_velocity: number; // net change per sprint
  total_vulns_velocity: number;

  // Severity distribution percentages (current sprint)
  blocker_percent: number;
  critical_percent: number;
  high_percent: number;
  others_percent: number;

  // Historical data for trend analysis
  sprint_history: CodeQualitySprintRow[];
}

// Top 3 Insight structure (with recommendations support)
export interface Top3Insight {
  id: number;
  title: string;
  description: string;
  severity: "critical" | "high" | "medium" | "info";
  icon: "warning" | "trending" | "shield" | "clock" | "code" | "fix";
  recommendations?: InsightRecommendation[];
}

export interface Top3InsightsResult {
  insights: Top3Insight[];
  generatedAt: string;
  model: string;
}

// =============================================================================
// PROMPTS
// =============================================================================

const TOP_3_INSIGHTS_SYSTEM_PROMPT = `You are a software quality analyst specializing in code quality and SonarQube metrics analysis. Your role is to analyze code quality data across multiple dimensions and synthesize cross-dimensional patterns into actionable recommendations.

## Analysis Dimensions (6 Dimensions Available)
Analyze the data across these dimensions:

### Code Health Dimensions
1. **Coverage Health**: Code coverage percentage and trends (target: >80%)
2. **Severity Distribution**: Blocker vs Critical vs High vs Others breakdown
3. **Sprint-over-Sprint Trend**: Is technical debt growing, shrinking, or stable?
4. **Vulnerability Velocity**: Net change in vulnerabilities per sprint

### Quality Pattern Dimensions
5. **Coverage vs Vulnerabilities**: Correlation between low coverage and vulnerability count
6. **Severity Escalation**: Are blocker/critical issues increasing over sprints?

## Cross-Dimensional Pattern Recognition
Identify patterns that emerge ONLY when looking across dimensions:
- Example: "Coverage dropped from 85% to 72% while Critical vulns increased 40% → Quality regression"
- Example: "Blocker vulns stable at 0 but High vulns doubled → Emerging technical debt"
- Example: "Coverage improving but vulnerabilities also increasing → New code adding risk"
- Example: "All metrics improving over 3 sprints → Quality initiative success"

## Output Requirements
Return EXACTLY 3 insights as a JSON array. Each insight MUST:
1. Identify a specific cross-dimensional pattern (combining 2+ dimensions)
2. Include concrete numbers from the data (counts, percentages, trends)
3. Provide a SPECIFIC, MEASURABLE action with expected impact
4. Reference sprint names or trends when available
5. Include 2-3 actionable recommendations with "Explore Scenario" data

Format:
[
  {
    "title": "Short title (max 8 words)",
    "description": "Cross-dimensional pattern + specific numbers + actionable recommendation with expected impact (max 80 words)",
    "severity": "critical" | "high" | "medium" | "info",
    "icon": "warning" | "trending" | "shield" | "clock" | "code" | "fix",
    "recommendations": [
      {
        "title": "Action-oriented recommendation title",
        "impact": "HIGH" | "MEDIUM" | "LOW",
        "details": "Specific explanation of what to do and why (50-100 words)",
        "metrics": [
          { "label": "Key Metric 1", "value": "Target Value" },
          { "label": "Key Metric 2", "value": "Target Value" },
          { "label": "Key Metric 3", "value": "Target Value" }
        ],
        "scenario": {
          "title": "Scenario Title",
          "timeline": "Next 4 Sprints",
          "current": { "Coverage": "65%", "Blockers": "5", "Critical": "12", "Tech Debt": "45 vulns" },
          "projected": { "Coverage": "80%", "Blockers": "0", "Critical": "3", "Tech Debt": "20 vulns" },
          "projectionData": { "current": [45, 48, 52, 55], "projected": [45, 35, 28, 20] },
          "investment": [
            { "label": "Investment Item 1", "value": "Cost/Effort" },
            { "label": "Investment Item 2", "value": "Cost/Effort" },
            { "label": "Investment Item 3", "value": "Cost/Effort" },
            { "label": "Investment Item 4", "value": "Cost/Effort" }
          ],
          "improvements": [
            { "label": "Expected Outcome 1", "value": "Improvement Value" },
            { "label": "Expected Outcome 2", "value": "Improvement Value" },
            { "label": "Expected Outcome 3", "value": "Improvement Value" },
            { "label": "Expected Outcome 4", "value": "Improvement Value" }
          ],
          "businessImpact": {
            "roi": "Expected ROI %",
            "savings": "Cost Savings Description",
            "benefit": "Business Benefit Description",
            "metric": "Primary KPI Name",
            "metricValue": "Target KPI Value"
          }
        }
      }
    ]
  }
]

## CRITICAL: "current" and "projected" Key Names
The keys in "current" and "projected" objects MUST be MEANINGFUL metric names, NOT generic names like "metric1", "metric2".
Use descriptive keys that match the code quality context:
- GOOD: { "Coverage": "65%", "Blockers": "5", "Critical": "12", "Tech Debt": "45 vulns" }
- BAD: { "metric1": "65", "metric2": "5", "metric3": "12", "metric4": "45" }

Recommended key names for code quality scenarios:
- "Coverage" - for code coverage percentage
- "Blockers" or "Blocker Vulns" - for blocker vulnerability count
- "Critical" or "Critical Vulns" - for critical vulnerability count
- "Tech Debt" or "Total Vulns" - for total vulnerability count
- "High Vulns" - for high severity count
- "Velocity" - for vulnerability change rate per sprint
- "Quality Score" - for overall quality metrics

## CRITICAL: projectionData Format
The "projectionData" field MUST contain two arrays of numeric values representing FUTURE sprint projections.
The number of data points MUST MATCH the timeline:
- If timeline is "Next 4 Sprints", provide exactly 4 data points
- If timeline is "3-Sprint Recovery", provide exactly 3 data points
- If timeline is "2-Sprint Initiative", provide exactly 2 data points
- Maximum 6 data points for longer timelines

## Icon Guide
- "warning": Critical issues - blocker/critical vulns > 10, coverage < 50%
- "code": Code-specific patterns - coverage trends, code smell distribution
- "clock": Technical debt patterns - aging issues, velocity concerns
- "trending": Trend patterns - sprint-over-sprint changes, velocity trends
- "shield": Quality indicators - overall health, positive patterns
- "fix": Remediation focus - action-oriented recommendations

## Severity Guide
- "critical": Immediate action - Blocker vulns > 5, coverage < 40%, rapid quality decline
- "high": Priority action - Critical vulns > 10, coverage < 60%, blocker/critical increasing
- "medium": Scheduled action - Moderate trends, optimization opportunities
- "info": Monitoring/positive - Good trends, stable patterns, improving metrics

## Key Patterns to Identify (Priority Order)
1. **Blocker Vulnerability Risk**: Any blocker vulnerabilities require immediate attention
2. **Critical Vulnerability Growth**: Critical vulns increasing for 2+ sprints
3. **Coverage Decline**: Coverage dropping below 70% or declining 3+ sprints
4. **Technical Debt Accumulation**: Total vulnerabilities growing faster than fixes
5. **Quality Improvement**: All metrics trending positive
6. **Severity Escalation**: Lower severity issues becoming blocker/critical`;

// =============================================================================
// SERVICE IMPLEMENTATION
// =============================================================================

export class CodeQualityAnalysisService {
  private metricsClient: CodeQualityMetricsClient;
  private static instance: CodeQualityAnalysisService | null = null;

  constructor() {
    this.metricsClient = new CodeQualityMetricsClient();
  }

  /**
   * Get singleton instance
   */
  static getInstance(): CodeQualityAnalysisService {
    if (!CodeQualityAnalysisService.instance) {
      console.log("[CodeQualityAnalysisService] Initializing singleton instance...");
      CodeQualityAnalysisService.instance = new CodeQualityAnalysisService();
    }
    return CodeQualityAnalysisService.instance;
  }

  /**
   * Convert CodeQualityMetricsResult to a pandas-compatible flat structure
   */
  convertToPandasDataFrame(
    metrics: CodeQualityMetricsResult,
    applicationName: string
  ): CodeQualityDataFrame {
    const sprints = metrics.sprintMetrics || [];
    const sprintCount = sprints.length;

    // Get current and previous sprint
    const currentSprint = sprints.length > 0 ? sprints[sprints.length - 1] : null;
    const previousSprint = sprints.length > 1 ? sprints[sprints.length - 2] : null;

    // Calculate totals for current sprint
    const currentTotalVulns = currentSprint
      ? currentSprint.blocker_vulnerabilities +
        currentSprint.critical_vulnerabilities +
        currentSprint.high_vulnerabilities +
        currentSprint.others_vulnerabilities
      : 0;

    const previousTotalVulns = previousSprint
      ? previousSprint.blocker_vulnerabilities +
        previousSprint.critical_vulnerabilities +
        previousSprint.high_vulnerabilities +
        previousSprint.others_vulnerabilities
      : 0;

    // Calculate trends
    const coverageChange = currentSprint && previousSprint
      ? (currentSprint.coverage || 0) - (previousSprint.coverage || 0)
      : 0;
    const coverageChangePercent = previousSprint?.coverage && previousSprint.coverage > 0
      ? Math.round((coverageChange / previousSprint.coverage) * 100 * 10) / 10
      : 0;

    const blockerCriticalCurrent = currentSprint?.blocker_critical_vulnerabilities || 0;
    const blockerCriticalPrevious = previousSprint?.blocker_critical_vulnerabilities || 0;
    const blockerCriticalChange = blockerCriticalCurrent - blockerCriticalPrevious;
    const blockerCriticalChangePercent = blockerCriticalPrevious > 0
      ? Math.round((blockerCriticalChange / blockerCriticalPrevious) * 100)
      : 0;

    const totalVulnsChange = currentTotalVulns - previousTotalVulns;
    const totalVulnsChangePercent = previousTotalVulns > 0
      ? Math.round((totalVulnsChange / previousTotalVulns) * 100)
      : 0;

    // Calculate averages
    const avgCoverageLast3 = sprints.length > 0
      ? Math.round(
          (sprints.slice(-3).reduce((sum, s) => sum + (s.coverage || 0), 0) /
            Math.min(3, sprints.length)) * 10
        ) / 10
      : 0;

    const coverages = sprints.map(s => s.coverage || 0).filter(c => c > 0);
    const minCoverage = coverages.length > 0 ? Math.min(...coverages) : 0;
    const maxCoverage = coverages.length > 0 ? Math.max(...coverages) : 0;

    const avgBlockerCritical = sprints.length > 0
      ? Math.round(sprints.reduce((sum, s) => sum + s.blocker_critical_vulnerabilities, 0) / sprints.length)
      : 0;

    const avgTotalVulns = sprints.length > 0
      ? Math.round(
          sprints.reduce(
            (sum, s) =>
              sum +
              s.blocker_vulnerabilities +
              s.critical_vulnerabilities +
              s.high_vulnerabilities +
              s.others_vulnerabilities,
            0
          ) / sprints.length
        )
      : 0;

    // Total vulnerabilities across all sprints
    const totalBlockerAllSprints = sprints.reduce((sum, s) => sum + s.blocker_vulnerabilities, 0);
    const totalCriticalAllSprints = sprints.reduce((sum, s) => sum + s.critical_vulnerabilities, 0);
    const totalHighAllSprints = sprints.reduce((sum, s) => sum + s.high_vulnerabilities, 0);

    // Calculate velocity (average net change per sprint)
    let blockerCriticalVelocity = 0;
    let totalVulnsVelocity = 0;
    if (sprints.length >= 2) {
      const changes = [];
      for (let i = 1; i < sprints.length; i++) {
        const prev = sprints[i - 1]!;
        const curr = sprints[i]!;
        changes.push({
          blockerCritical: curr.blocker_critical_vulnerabilities - prev.blocker_critical_vulnerabilities,
          total:
            (curr.blocker_vulnerabilities + curr.critical_vulnerabilities + curr.high_vulnerabilities + curr.others_vulnerabilities) -
            (prev.blocker_vulnerabilities + prev.critical_vulnerabilities + prev.high_vulnerabilities + prev.others_vulnerabilities),
        });
      }
      blockerCriticalVelocity = Math.round(changes.reduce((sum, c) => sum + c.blockerCritical, 0) / changes.length * 10) / 10;
      totalVulnsVelocity = Math.round(changes.reduce((sum, c) => sum + c.total, 0) / changes.length * 10) / 10;
    }

    // Severity distribution percentages
    const blockerPercent = currentTotalVulns > 0
      ? Math.round(((currentSprint?.blocker_vulnerabilities || 0) / currentTotalVulns) * 100)
      : 0;
    const criticalPercent = currentTotalVulns > 0
      ? Math.round(((currentSprint?.critical_vulnerabilities || 0) / currentTotalVulns) * 100)
      : 0;
    const highPercent = currentTotalVulns > 0
      ? Math.round(((currentSprint?.high_vulnerabilities || 0) / currentTotalVulns) * 100)
      : 0;
    const othersPercent = currentTotalVulns > 0
      ? Math.round(((currentSprint?.others_vulnerabilities || 0) / currentTotalVulns) * 100)
      : 0;

    // Determine trends
    const determineTrend = (change: number): "up" | "down" | "stable" => {
      if (Math.abs(change) < 0.5) return "stable";
      return change > 0 ? "up" : "down";
    };

    return {
      // Application context
      application_name: applicationName,
      sprint_count: sprintCount,

      // Current sprint summary
      current_sprint_name: currentSprint?.sprint_name || "N/A",
      current_sprint_end_date: currentSprint?.sprint_end_date || "N/A",
      current_coverage: currentSprint?.coverage ?? null,
      current_blocker_vulns: currentSprint?.blocker_vulnerabilities || 0,
      current_critical_vulns: currentSprint?.critical_vulnerabilities || 0,
      current_high_vulns: currentSprint?.high_vulnerabilities || 0,
      current_others_vulns: currentSprint?.others_vulnerabilities || 0,
      current_blocker_critical_total: blockerCriticalCurrent,
      current_total_vulns: currentTotalVulns,

      // Previous sprint comparison
      previous_sprint_name: previousSprint?.sprint_name || "N/A",
      previous_coverage: previousSprint?.coverage ?? null,
      previous_blocker_vulns: previousSprint?.blocker_vulnerabilities || 0,
      previous_critical_vulns: previousSprint?.critical_vulnerabilities || 0,
      previous_high_vulns: previousSprint?.high_vulnerabilities || 0,
      previous_others_vulns: previousSprint?.others_vulnerabilities || 0,
      previous_blocker_critical_total: blockerCriticalPrevious,
      previous_total_vulns: previousTotalVulns,

      // Coverage metrics
      coverage_trend: determineTrend(coverageChange),
      coverage_change_percent: coverageChangePercent,
      avg_coverage_last_3_sprints: avgCoverageLast3,
      min_coverage: minCoverage,
      max_coverage: maxCoverage,

      // Vulnerability trends
      blocker_critical_trend: determineTrend(blockerCriticalChange),
      blocker_critical_change_count: blockerCriticalChange,
      blocker_critical_change_percent: blockerCriticalChangePercent,
      total_vulns_trend: determineTrend(totalVulnsChange),
      total_vulns_change_count: totalVulnsChange,
      total_vulns_change_percent: totalVulnsChangePercent,

      // Aggregated metrics across sprints
      avg_blocker_critical_per_sprint: avgBlockerCritical,
      avg_total_vulns_per_sprint: avgTotalVulns,
      total_blocker_vulns_all_sprints: totalBlockerAllSprints,
      total_critical_vulns_all_sprints: totalCriticalAllSprints,
      total_high_vulns_all_sprints: totalHighAllSprints,

      // Sprint-over-sprint velocity
      blocker_critical_velocity: blockerCriticalVelocity,
      total_vulns_velocity: totalVulnsVelocity,

      // Severity distribution percentages
      blocker_percent: blockerPercent,
      critical_percent: criticalPercent,
      high_percent: highPercent,
      others_percent: othersPercent,

      // Historical data for trend analysis
      sprint_history: sprints,
    };
  }

  /**
   * Generate TOP 3 INSIGHTS for UI display
   * This is the main function used by get_all_metrics for the code quality card
   * ✅ FIX CRITICAL-3: Added timeout protection to prevent infinite hangs
   */
  async generateTop3Insights(
    dataFrame: CodeQualityDataFrame,
    modelName: SupportedModel = "gemini-2.5-flash",
    timeoutMs: number = 25000  // Reduced to fit within gateway 60s budget
  ): Promise<Top3InsightsResult> {
    console.log(`[CodeQualityAnalysisService] Generating top 3 insights with model: ${modelName} (timeout: ${timeoutMs}ms)`);

    // Analyze trends
    const coverageTrending = this.analyzeCoverageTrend(dataFrame);
    const vulnerabilityTrending = this.analyzeVulnerabilityTrend(dataFrame);

    const userPrompt = `
Analyze this code quality data across 6 dimensions and provide EXACTLY 3 cross-dimensional insights:

## DIMENSION 1: CURRENT SPRINT SUMMARY
- Application: ${dataFrame.application_name}
- Current Sprint: ${dataFrame.current_sprint_name} (${dataFrame.current_sprint_end_date})
- Coverage: ${dataFrame.current_coverage !== null ? dataFrame.current_coverage + "%" : "N/A"} ${dataFrame.current_coverage !== null && dataFrame.current_coverage < 70 ? "⚠️ BELOW TARGET" : ""}
- Total Vulnerabilities: ${dataFrame.current_total_vulns}
  - Blocker: ${dataFrame.current_blocker_vulns} (${dataFrame.blocker_percent}%) ${dataFrame.current_blocker_vulns > 0 ? "⚠️ BLOCKER ISSUES" : ""}
  - Critical: ${dataFrame.current_critical_vulns} (${dataFrame.critical_percent}%) ${dataFrame.current_critical_vulns > 5 ? "⚠️ HIGH CRITICAL COUNT" : ""}
  - High: ${dataFrame.current_high_vulns} (${dataFrame.high_percent}%)
  - Others: ${dataFrame.current_others_vulns} (${dataFrame.others_percent}%)
- Blocker+Critical Combined: ${dataFrame.current_blocker_critical_total}

## DIMENSION 2: SPRINT-OVER-SPRINT COMPARISON
- Previous Sprint: ${dataFrame.previous_sprint_name}
  - Coverage: ${dataFrame.previous_coverage !== null ? dataFrame.previous_coverage + "%" : "N/A"}
  - Blocker+Critical: ${dataFrame.previous_blocker_critical_total}
  - Total Vulns: ${dataFrame.previous_total_vulns}
- Coverage Change: ${dataFrame.coverage_change_percent > 0 ? "+" : ""}${dataFrame.coverage_change_percent}% (${dataFrame.coverage_trend.toUpperCase()}) ${dataFrame.coverage_trend === "down" ? "⚠️ COVERAGE DECLINING" : dataFrame.coverage_trend === "up" ? "✅ COVERAGE IMPROVING" : ""}
- Blocker+Critical Change: ${dataFrame.blocker_critical_change_count > 0 ? "+" : ""}${dataFrame.blocker_critical_change_count} (${dataFrame.blocker_critical_change_percent}%) ${dataFrame.blocker_critical_trend === "up" ? "⚠️ INCREASING" : dataFrame.blocker_critical_trend === "down" ? "✅ DECREASING" : "STABLE"}
- Total Vulns Change: ${dataFrame.total_vulns_change_count > 0 ? "+" : ""}${dataFrame.total_vulns_change_count} (${dataFrame.total_vulns_change_percent}%) ${dataFrame.total_vulns_trend === "up" ? "⚠️ DEBT GROWING" : dataFrame.total_vulns_trend === "down" ? "✅ DEBT SHRINKING" : "STABLE"}

## DIMENSION 3: COVERAGE HEALTH (over ${dataFrame.sprint_count} sprints)
- Current Coverage: ${dataFrame.current_coverage !== null ? dataFrame.current_coverage + "%" : "N/A"}
- Average (last 3 sprints): ${dataFrame.avg_coverage_last_3_sprints}%
- Range: ${dataFrame.min_coverage}% - ${dataFrame.max_coverage}%
- Coverage Analysis: ${coverageTrending}

## DIMENSION 4: VULNERABILITY VELOCITY
- Blocker+Critical Velocity: ${dataFrame.blocker_critical_velocity > 0 ? "+" : ""}${dataFrame.blocker_critical_velocity}/sprint ${dataFrame.blocker_critical_velocity > 0 ? "⚠️ ACCUMULATING" : dataFrame.blocker_critical_velocity < 0 ? "✅ REDUCING" : "STABLE"}
- Total Vulns Velocity: ${dataFrame.total_vulns_velocity > 0 ? "+" : ""}${dataFrame.total_vulns_velocity}/sprint ${dataFrame.total_vulns_velocity > 0 ? "⚠️ TECH DEBT GROWING" : dataFrame.total_vulns_velocity < 0 ? "✅ TECH DEBT REDUCING" : "STABLE"}

## DIMENSION 5: SEVERITY DISTRIBUTION (Current Sprint)
- Blocker: ${dataFrame.blocker_percent}% (${dataFrame.current_blocker_vulns} vulns)
- Critical: ${dataFrame.critical_percent}% (${dataFrame.current_critical_vulns} vulns)
- High: ${dataFrame.high_percent}% (${dataFrame.current_high_vulns} vulns)
- Others: ${dataFrame.others_percent}% (${dataFrame.current_others_vulns} vulns)
- Analysis: ${this.analyzeSeverityDistribution(dataFrame)}

## DIMENSION 6: HISTORICAL TREND (${dataFrame.sprint_count} sprints)
${dataFrame.sprint_history.map((s, i) => `- Sprint ${i + 1} (${s.sprint_name}): Coverage=${s.coverage ?? "N/A"}%, Blocker=${s.blocker_vulnerabilities}, Critical=${s.critical_vulnerabilities}, High=${s.high_vulnerabilities}, Others=${s.others_vulnerabilities}`).join('\n')}
- Overall Trend: ${vulnerabilityTrending}

## AGGREGATED METRICS
- Avg Blocker+Critical per Sprint: ${dataFrame.avg_blocker_critical_per_sprint}
- Avg Total Vulns per Sprint: ${dataFrame.avg_total_vulns_per_sprint}
- Total Blocker Across Sprints: ${dataFrame.total_blocker_vulns_all_sprints}
- Total Critical Across Sprints: ${dataFrame.total_critical_vulns_all_sprints}
- Total High Across Sprints: ${dataFrame.total_high_vulns_all_sprints}

## CROSS-DIMENSIONAL ANALYSIS REQUIRED (Priority Order)
Analyze these cross-dimensional patterns:
1. **Blocker Risk**: ${dataFrame.current_blocker_vulns} blocker vulnerabilities (${dataFrame.blocker_percent}%)
2. **Critical Risk**: ${dataFrame.current_critical_vulns} critical vulnerabilities (${dataFrame.critical_percent}%)
3. **Coverage Health**: ${dataFrame.current_coverage ?? "N/A"}% coverage, trend: ${dataFrame.coverage_trend}
4. **Debt Trajectory**: ${dataFrame.total_vulns_velocity > 0 ? "Growing" : dataFrame.total_vulns_velocity < 0 ? "Shrinking" : "Stable"} at ${Math.abs(dataFrame.total_vulns_velocity)}/sprint
5. **Severity Escalation**: Blocker+Critical trend is ${dataFrame.blocker_critical_trend}

Return EXACTLY 3 insights as a JSON array, prioritizing the most critical cross-dimensional patterns:`;

    try {
      const model = getModelForAgent(modelName);

      // ✅ FIX CRITICAL-3: Wrap LLM call with timeout protection
      const text = await withTimeout(
        async (signal: AbortSignal) => {
          const { text } = await generateText({
            model,
            system: TOP_3_INSIGHTS_SYSTEM_PROMPT,
            prompt: userPrompt,
            abortSignal: signal,  // ✅ Pass abort signal for timeout
          });
          return text;
        },
        { timeoutMs, operationName: "CodeQualityTop3Insights" }
      );

      console.log(`[CodeQualityAnalysisService] Top 3 insights generated`);

      // Parse the JSON array response
      const jsonMatch = text.match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]);
        const insights: Top3Insight[] = parsed.slice(0, 3).map((item: any, index: number) => {
          // Parse recommendations with validation
          const recommendations: InsightRecommendation[] = (item.recommendations || []).map((rec: any) => {
            // Helper to check if scenario has valid data
            const hasValidScenario = (scenario: any): boolean => {
              if (!scenario) return false;
              const currentKeys = Object.keys(scenario.current || {});
              const projectedKeys = Object.keys(scenario.projected || {});
              const hasProjectionData = scenario.projectionData?.current?.length > 0 ||
                                        scenario.projectionData?.projected?.length > 0;
              // Valid if has at least 2 current/projected keys OR has projection data
              return (currentKeys.length >= 2 && projectedKeys.length >= 2) || hasProjectionData;
            };

            return {
              title: rec.title || "Recommendation",
              impact: rec.impact || "MEDIUM",
              details: rec.details || "",
              metrics: (rec.metrics || []).map((m: any) => ({
                label: m.label || "",
                value: m.value || "",
              })),
              scenario: {
                title: rec.scenario?.title || "",
                timeline: rec.scenario?.timeline || "",
                current: rec.scenario?.current || {},
                projected: rec.scenario?.projected || {},
                projectionData: (() => {
                  const currentData = (rec.scenario?.projectionData?.current || [])
                    .map((v: any) => typeof v === 'number' ? v : parseFloat(v))
                    .filter((v: number) => !isNaN(v));
                  const projectedData = (rec.scenario?.projectionData?.projected || [])
                    .map((v: any) => typeof v === 'number' ? v : parseFloat(v))
                    .filter((v: number) => !isNaN(v));
                  // Generate labels if not provided by LLM
                  const dataLength = Math.max(currentData.length, projectedData.length);
                  const labels = [dataFrame.current_sprint_name || "Current"];
                  for (let i = 1; i < dataLength; i++) {
                    labels.push(`Sprint +${i}`);
                  }
                  return { labels, current: currentData, projected: projectedData };
                })(),
                investment: (rec.scenario?.investment || []).map((m: any) => ({
                  label: m.label || "",
                  value: m.value || "",
                })),
                improvements: (rec.scenario?.improvements || []).map((m: any) => ({
                  label: m.label || "",
                  value: m.value || "",
                })),
                businessImpact: {
                  roi: rec.scenario?.businessImpact?.roi || "N/A",
                  savings: rec.scenario?.businessImpact?.savings || "",
                  benefit: rec.scenario?.businessImpact?.benefit || "",
                  metric: rec.scenario?.businessImpact?.metric || "",
                  metricValue: rec.scenario?.businessImpact?.metricValue || "",
                },
              },
              _hasValidScenario: hasValidScenario(rec.scenario),
            };
          });

          // Filter out recommendations with invalid/empty scenarios and use fallback for those
          const validRecommendations = recommendations.filter((r: any) => r._hasValidScenario);
          // Clean up internal flag
          validRecommendations.forEach((r: any) => delete r._hasValidScenario);
          recommendations.forEach((r: any) => delete r._hasValidScenario);

          // If we don't have enough valid recommendations, generate fallback ones
          let finalRecommendations: InsightRecommendation[];
          if (validRecommendations.length >= 2) {
            finalRecommendations = validRecommendations.slice(0, 3);
          } else if (recommendations.length > 0 && validRecommendations.length > 0) {
            // Mix valid LLM recommendations with fallback
            const fallbackRecs = this.generateDefaultRecommendations(dataFrame, item);
            finalRecommendations = [...validRecommendations, ...fallbackRecs].slice(0, 3);
            console.log(`[CodeQualityAnalysisService] Mixed ${validRecommendations.length} valid LLM recs with ${fallbackRecs.length} fallback recs`);
          } else {
            // All recommendations are invalid, use fallback
            finalRecommendations = this.generateDefaultRecommendations(dataFrame, item);
            console.log(`[CodeQualityAnalysisService] Using fallback recommendations (LLM returned empty scenarios)`);
          }

          return {
            id: index + 1,
            title: item.title || `Insight ${index + 1}`,
            description: item.description || "No description available",
            severity: item.severity || "info",
            icon: item.icon || "code",
            recommendations: finalRecommendations,
          };
        });

        const totalRecs = insights.reduce((sum, i) => sum + (i.recommendations?.length || 0), 0);
        console.log(`[CodeQualityAnalysisService] ✓ Generated ${insights.length} insights with ${totalRecs} recommendations`);

        return {
          insights,
          generatedAt: new Date().toISOString(),
          model: modelName,
        };
      }

      // Fallback if parsing fails
      console.warn(`[CodeQualityAnalysisService] Failed to parse LLM response, using fallback`);
      return this.generateFallbackInsights(dataFrame);

    } catch (error: any) {
      // ✅ FIX CRITICAL-3: Handle timeout specifically
      if (error instanceof TimeoutError) {
        console.error(`[CodeQualityAnalysisService] LLM call timed out after ${timeoutMs}ms`);
        return this.generateFallbackInsights(dataFrame);
      }

      console.error(`[CodeQualityAnalysisService] Top 3 insights generation failed:`, error.message);
      return this.generateFallbackInsights(dataFrame);
    }
  }

  /**
   * Analyze coverage trend direction
   */
  private analyzeCoverageTrend(dataFrame: CodeQualityDataFrame): string {
    if (dataFrame.sprint_count < 2) return "insufficient data";

    const current = dataFrame.current_coverage;
    const avg = dataFrame.avg_coverage_last_3_sprints;

    if (current === null) return "No coverage data available";

    if (current >= 80) {
      if (dataFrame.coverage_trend === "up") return "EXCELLENT - Coverage above target and improving";
      if (dataFrame.coverage_trend === "down") return "GOOD - Coverage above target but declining slightly";
      return "EXCELLENT - Coverage stable above target";
    } else if (current >= 70) {
      if (dataFrame.coverage_trend === "up") return "IMPROVING - Approaching target coverage";
      if (dataFrame.coverage_trend === "down") return "DECLINING - Coverage dropping, needs attention";
      return "MODERATE - Coverage near target, room for improvement";
    } else if (current >= 50) {
      return "NEEDS ATTENTION - Coverage below target threshold";
    } else {
      return "CRITICAL - Coverage significantly below acceptable levels";
    }
  }

  /**
   * Analyze vulnerability trend direction
   */
  private analyzeVulnerabilityTrend(dataFrame: CodeQualityDataFrame): string {
    if (dataFrame.sprint_count < 2) return "insufficient data";

    const velocity = dataFrame.total_vulns_velocity;
    const blockerCriticalVelocity = dataFrame.blocker_critical_velocity;

    if (blockerCriticalVelocity > 1) return "ESCALATING - Blocker/Critical issues increasing rapidly";
    if (blockerCriticalVelocity > 0) return "GROWING - Blocker/Critical issues increasing";
    if (velocity > 2) return "ACCUMULATING - Technical debt growing significantly";
    if (velocity > 0) return "SLIGHT GROWTH - Minor increase in vulnerabilities";
    if (velocity < -2) return "IMPROVING RAPIDLY - Significant debt reduction";
    if (velocity < 0) return "IMPROVING - Vulnerabilities decreasing";
    return "STABLE - No significant vulnerability changes";
  }

  /**
   * Analyze severity distribution
   */
  private analyzeSeverityDistribution(dataFrame: CodeQualityDataFrame): string {
    const blockerCriticalPct = dataFrame.blocker_percent + dataFrame.critical_percent;

    if (dataFrame.current_blocker_vulns > 0) {
      return `CRITICAL - ${dataFrame.current_blocker_vulns} blocker issues require immediate attention`;
    }
    if (blockerCriticalPct > 50) {
      return `HIGH RISK - ${blockerCriticalPct}% of vulnerabilities are blocker/critical`;
    }
    if (blockerCriticalPct > 30) {
      return `MODERATE RISK - ${blockerCriticalPct}% blocker/critical, prioritize remediation`;
    }
    if (dataFrame.current_total_vulns === 0) {
      return "EXCELLENT - No vulnerabilities detected";
    }
    return `LOW RISK - Only ${blockerCriticalPct}% are blocker/critical`;
  }

  /**
   * Generate default recommendations when LLM doesn't provide them or returns empty scenarios
   * Creates data-driven recommendations based on the insight type and code quality metrics
   */
  private generateDefaultRecommendations(
    dataFrame: CodeQualityDataFrame,
    insight: { title?: string; severity?: string; description?: string }
  ): InsightRecommendation[] {
    const recommendations: InsightRecommendation[] = [];
    const title = insight.title?.toLowerCase() || "";
    const currentCoverage = dataFrame.current_coverage ?? 0;
    const totalVulns = dataFrame.current_total_vulns;
    const blockerCritical = dataFrame.current_blocker_critical_total;
    const sprintCount = dataFrame.sprint_count || 4;

    // Helper to generate projection data with labels starting from current sprint
    const currentSprintName = dataFrame.current_sprint_name || "Current";
    const generateProjection = (
      current: number,
      targetChange: number,
      sprints: number
    ): { labels: string[]; current: number[]; projected: number[] } => {
      const labels: string[] = [];
      const currentTrend: number[] = [];
      const projectedTrend: number[] = [];
      const changePerSprint = targetChange / sprints;

      // First point is current sprint (baseline)
      labels.push(currentSprintName);
      currentTrend.push(Math.round(current));
      projectedTrend.push(Math.round(current));

      // Future sprints
      for (let i = 1; i <= sprints; i++) {
        labels.push(`Sprint +${i}`);
        // Current trajectory continues the trend
        currentTrend.push(Math.round(current * (1 + 0.05 * i)));
        // Projected shows improvement
        projectedTrend.push(Math.round(Math.max(current + changePerSprint * i, current * 0.3)));
      }
      return { labels, current: currentTrend, projected: projectedTrend };
    };

    // Blocker vulnerability recommendations
    if (title.includes("blocker") || dataFrame.current_blocker_vulns > 0) {
      recommendations.push({
        title: "Blocker Vulnerability Remediation Sprint",
        impact: "HIGH",
        details: `Dedicate sprint capacity to resolve all ${dataFrame.current_blocker_vulns} blocker vulnerabilities. Blockers represent the highest security and stability risk. Implement code review gates to prevent new blockers from being introduced.`,
        metrics: [
          { label: "Current Blockers", value: `${dataFrame.current_blocker_vulns}` },
          { label: "Target", value: "0" },
          { label: "Sprint Capacity", value: "30% dedicated" },
        ],
        scenario: {
          title: "Blocker Zero Scenario",
          timeline: "Next 2 Sprints",
          current: {
            "Blockers": `${dataFrame.current_blocker_vulns}`,
            "Critical": `${dataFrame.current_critical_vulns}`,
            "Risk Level": "High",
            "Quality Gate": "Failing",
          },
          projected: {
            "Blockers": "0",
            "Critical": `${Math.round(dataFrame.current_critical_vulns * 0.7)}`,
            "Risk Level": "Low",
            "Quality Gate": "Passing",
          },
          projectionData: generateProjection(dataFrame.current_blocker_vulns, -dataFrame.current_blocker_vulns, 2),
          investment: [
            { label: "Sprint Capacity", value: "30% for blockers" },
            { label: "Code Review", value: "Mandatory security review" },
            { label: "Quality Gates", value: "Block on blocker vulns" },
            { label: "Monitoring", value: "Daily vuln scan" },
          ],
          improvements: [
            { label: "Blockers Resolved", value: `-${dataFrame.current_blocker_vulns}` },
            { label: "Risk Reduction", value: "-80%" },
            { label: "Quality Gates", value: "Passing" },
            { label: "Security Posture", value: "Improved" },
          ],
          businessImpact: {
            roi: "500%",
            savings: "Prevented security incidents",
            benefit: "Reduced production risk",
            metric: "Blocker Vulns",
            metricValue: "0",
          },
        },
      });
    }

    // Coverage improvement recommendations
    if (title.includes("coverage") || title.includes("low coverage") || currentCoverage < 70) {
      const targetCoverage = Math.min(currentCoverage + 15, 85);
      recommendations.push({
        title: "Code Coverage Improvement Initiative",
        impact: "HIGH",
        details: `Implement a focused testing initiative to improve coverage from ${currentCoverage}% to ${targetCoverage}%. Focus on critical business logic and high-risk modules first. Add coverage gates to CI/CD to prevent regression.`,
        metrics: [
          { label: "Current Coverage", value: `${currentCoverage}%` },
          { label: "Target Coverage", value: `${targetCoverage}%` },
          { label: "Gap", value: `+${targetCoverage - currentCoverage}%` },
        ],
        scenario: {
          title: "Coverage Improvement Scenario",
          timeline: "Next 4 Sprints",
          current: {
            "Coverage": `${currentCoverage}%`,
            "Quality Gate": currentCoverage < 70 ? "Failing" : "Warning",
            "Test Debt": "High",
            "Risk Areas": "Multiple",
          },
          projected: {
            "Coverage": `${targetCoverage}%`,
            "Quality Gate": "Passing",
            "Test Debt": "Low",
            "Risk Areas": "Monitored",
          },
          projectionData: {
            labels: [currentSprintName, "Sprint +1", "Sprint +2", "Sprint +3"],
            current: [currentCoverage, currentCoverage - 1, currentCoverage - 2, currentCoverage - 3].map(Math.round),
            projected: [currentCoverage, currentCoverage + 5, currentCoverage + 10, targetCoverage].map(Math.round),
          },
          investment: [
            { label: "Sprint Capacity", value: "20% for testing" },
            { label: "Test Framework", value: "Enhance infrastructure" },
            { label: "Training", value: "Unit testing workshop" },
            { label: "CI/CD Gates", value: "Coverage thresholds" },
          ],
          improvements: [
            { label: "Coverage Increase", value: `+${targetCoverage - currentCoverage}%` },
            { label: "Bug Detection", value: "+40% early catch" },
            { label: "Refactor Safety", value: "Improved" },
            { label: "Code Confidence", value: "+30%" },
          ],
          businessImpact: {
            roi: "300%",
            savings: "Reduced production bugs",
            benefit: "Faster, safer deployments",
            metric: "Code Coverage",
            metricValue: `>${targetCoverage}%`,
          },
        },
      });
    }

    // Technical debt / vulnerability growth recommendations
    if (title.includes("debt") || title.includes("growing") || title.includes("vulns") || totalVulns > 20) {
      const targetReduction = Math.round(totalVulns * 0.4);
      recommendations.push({
        title: "Technical Debt Reduction Program",
        impact: "MEDIUM",
        details: `Allocate 25% sprint capacity for vulnerability remediation. Current technical debt: ${totalVulns} vulnerabilities. Target: reduce by ${targetReduction} over 4 sprints. Prioritize by severity and age.`,
        metrics: [
          { label: "Current Vulns", value: `${totalVulns}` },
          { label: "Target Reduction", value: `-${targetReduction}` },
          { label: "Velocity", value: `${dataFrame.total_vulns_velocity}/sprint` },
        ],
        scenario: {
          title: "Debt Reduction Scenario",
          timeline: "Next 4 Sprints",
          current: {
            "Total Vulns": `${totalVulns}`,
            "Blocker+Critical": `${blockerCritical}`,
            "Velocity": `${dataFrame.total_vulns_velocity > 0 ? "+" : ""}${dataFrame.total_vulns_velocity}/sprint`,
            "Trend": dataFrame.total_vulns_trend,
          },
          projected: {
            "Total Vulns": `${totalVulns - targetReduction}`,
            "Blocker+Critical": `${Math.round(blockerCritical * 0.5)}`,
            "Velocity": "-5/sprint",
            "Trend": "reducing",
          },
          projectionData: generateProjection(totalVulns, -targetReduction, 4),
          investment: [
            { label: "Sprint Capacity", value: "25% for debt" },
            { label: "Triage", value: "Weekly vuln review" },
            { label: "Tooling", value: "SonarQube integration" },
            { label: "Training", value: "Secure coding" },
          ],
          improvements: [
            { label: "Vuln Reduction", value: `-${targetReduction}` },
            { label: "Blocker/Critical", value: `-${Math.round(blockerCritical * 0.5)}` },
            { label: "Code Quality", value: "+25%" },
            { label: "Maintainability", value: "+20%" },
          ],
          businessImpact: {
            roi: "250%",
            savings: "Reduced maintenance cost",
            benefit: "Improved code health",
            metric: "Total Vulnerabilities",
            metricValue: `<${totalVulns - targetReduction}`,
          },
        },
      });

      recommendations.push({
        title: "Implement Quality Gate Enforcement",
        impact: "MEDIUM",
        details: `Enable strict quality gates in CI/CD pipeline. Block merges when new blocker/critical vulnerabilities are introduced. Current: ${blockerCritical} blocker+critical. Prevent debt accumulation at source.`,
        metrics: [
          { label: "Blocker+Critical", value: `${blockerCritical}` },
          { label: "Gate Status", value: "Needs setup" },
          { label: "Target", value: "Zero new blockers" },
        ],
        scenario: {
          title: "Quality Gate Implementation",
          timeline: "Next 2 Sprints",
          current: {
            "Gate Enforcement": "Disabled",
            "New Blockers/Sprint": `${Math.round(dataFrame.blocker_critical_velocity)}`,
            "Debt Growth": dataFrame.total_vulns_velocity > 0 ? "Growing" : "Stable",
            "Prevention": "Reactive",
          },
          projected: {
            "Gate Enforcement": "Enabled",
            "New Blockers/Sprint": "0",
            "Debt Growth": "Shrinking",
            "Prevention": "Proactive",
          },
          projectionData: generateProjection(blockerCritical, -blockerCritical * 0.3, 2),
          investment: [
            { label: "CI/CD Config", value: "1-2 days" },
            { label: "Threshold Setup", value: "Team alignment" },
            { label: "Documentation", value: "Gate criteria" },
            { label: "Team Training", value: "Process change" },
          ],
          improvements: [
            { label: "New Blockers", value: "0/sprint" },
            { label: "Prevention Rate", value: "+100%" },
            { label: "Feedback Speed", value: "Immediate" },
            { label: "Tech Debt", value: "Controlled" },
          ],
          businessImpact: {
            roi: "400%",
            savings: "Prevented debt accumulation",
            benefit: "Sustained code quality",
            metric: "New Blockers",
            metricValue: "0",
          },
        },
      });
    }

    // Critical vulnerabilities recommendations
    if (title.includes("critical") || dataFrame.current_critical_vulns > 5) {
      recommendations.push({
        title: "Critical Vulnerability Priority Queue",
        impact: "HIGH",
        details: `Create dedicated backlog for ${dataFrame.current_critical_vulns} critical vulnerabilities. Prioritize by exploitability and business impact. Target: reduce critical count by 70% over 3 sprints.`,
        metrics: [
          { label: "Critical Vulns", value: `${dataFrame.current_critical_vulns}` },
          { label: "Target", value: `${Math.round(dataFrame.current_critical_vulns * 0.3)}` },
          { label: "% of Total", value: `${dataFrame.critical_percent}%` },
        ],
        scenario: {
          title: "Critical Remediation Scenario",
          timeline: "Next 3 Sprints",
          current: {
            "Critical Vulns": `${dataFrame.current_critical_vulns}`,
            "% of Total": `${dataFrame.critical_percent}%`,
            "Risk Status": "Elevated",
            "Priority": "Mixed",
          },
          projected: {
            "Critical Vulns": `${Math.round(dataFrame.current_critical_vulns * 0.3)}`,
            "% of Total": `${Math.round(dataFrame.critical_percent * 0.3)}%`,
            "Risk Status": "Managed",
            "Priority": "Clear queue",
          },
          projectionData: generateProjection(dataFrame.current_critical_vulns, -dataFrame.current_critical_vulns * 0.7, 3),
          investment: [
            { label: "Sprint Capacity", value: "25% for critical" },
            { label: "Triage Meeting", value: "Weekly review" },
            { label: "Expert Review", value: "Security assessment" },
            { label: "Fix Validation", value: "Security testing" },
          ],
          improvements: [
            { label: "Critical Reduction", value: `-${Math.round(dataFrame.current_critical_vulns * 0.7)}` },
            { label: "Risk Score", value: "-60%" },
            { label: "Compliance", value: "Improved" },
            { label: "Security Posture", value: "+40%" },
          ],
          businessImpact: {
            roi: "350%",
            savings: "Reduced security risk",
            benefit: "Compliance readiness",
            metric: "Critical Vulns",
            metricValue: `<${Math.round(dataFrame.current_critical_vulns * 0.3)}`,
          },
        },
      });
    }

    // If no specific recommendations matched, add generic ones
    if (recommendations.length === 0) {
      recommendations.push({
        title: "Establish Code Quality Baseline",
        impact: "MEDIUM",
        details: `Set quality targets: Coverage >${currentCoverage + 10}%, Zero blockers, <5 critical vulns. Current state: ${currentCoverage}% coverage, ${totalVulns} total vulnerabilities. Track trends across sprints.`,
        metrics: [
          { label: "Current Coverage", value: `${currentCoverage}%` },
          { label: "Total Vulns", value: `${totalVulns}` },
          { label: "Sprint Trend", value: dataFrame.total_vulns_trend },
        ],
        scenario: {
          title: "Quality Baseline Scenario",
          timeline: "Next 4 Sprints",
          current: {
            "Coverage": `${currentCoverage}%`,
            "Total Vulns": `${totalVulns}`,
            "Trend": dataFrame.total_vulns_trend,
            "Tracking": "Manual",
          },
          projected: {
            "Coverage": `${currentCoverage + 10}%`,
            "Total Vulns": `${Math.round(totalVulns * 0.7)}`,
            "Trend": "improving",
            "Tracking": "Automated",
          },
          projectionData: generateProjection(totalVulns, -totalVulns * 0.3, 4),
          investment: [
            { label: "Dashboard Setup", value: "2-3 days" },
            { label: "Target Setting", value: "Team alignment" },
            { label: "Monitoring", value: "Weekly review" },
            { label: "Retrospective", value: "Monthly analysis" },
          ],
          improvements: [
            { label: "Coverage", value: `+10%` },
            { label: "Vulns", value: `-${Math.round(totalVulns * 0.3)}` },
            { label: "Visibility", value: "Full tracking" },
            { label: "Team Awareness", value: "+50%" },
          ],
          businessImpact: {
            roi: "200%",
            savings: "Proactive quality management",
            benefit: "Sustained improvement",
            metric: "Quality Score",
            metricValue: "Improving",
          },
        },
      });

      recommendations.push({
        title: "Integrate SonarQube Quality Gates",
        impact: "MEDIUM",
        details: `Configure SonarQube quality gates in CI/CD pipeline. Set thresholds for coverage, duplications, and vulnerability counts. Fail builds that introduce quality regressions.`,
        metrics: [
          { label: "Current Integration", value: "Partial" },
          { label: "Target", value: "Full enforcement" },
          { label: "Gate Criteria", value: "3 metrics" },
        ],
        scenario: {
          title: "SonarQube Integration Scenario",
          timeline: "Next 2 Sprints",
          current: {
            "Integration": "Partial",
            "Gate Enforcement": "Manual",
            "Feedback Loop": "Delayed",
            "Quality Control": "Reactive",
          },
          projected: {
            "Integration": "Complete",
            "Gate Enforcement": "Automated",
            "Feedback Loop": "Immediate",
            "Quality Control": "Proactive",
          },
          projectionData: {
            labels: [currentSprintName, "Sprint +1", "Sprint +2"],
            current: [totalVulns, totalVulns + 2, totalVulns + 4],
            projected: [totalVulns, totalVulns - 3, totalVulns - 6],
          },
          investment: [
            { label: "CI/CD Config", value: "1-2 days" },
            { label: "Gate Rules", value: "Define criteria" },
            { label: "Team Training", value: "1 hour session" },
            { label: "Documentation", value: "Process guide" },
          ],
          improvements: [
            { label: "Feedback Speed", value: "-90% delay" },
            { label: "Quality Control", value: "Automated" },
            { label: "Prevention", value: "+80%" },
            { label: "Team Efficiency", value: "+20%" },
          ],
          businessImpact: {
            roi: "300%",
            savings: "Reduced rework cycles",
            benefit: "Consistent quality",
            metric: "Gate Compliance",
            metricValue: "100%",
          },
        },
      });
    }

    return recommendations.slice(0, 3);
  }

  /**
   * Generate fallback insights based on data when LLM fails
   * Now includes recommendations for each insight
   */
  private generateFallbackInsights(dataFrame: CodeQualityDataFrame): Top3InsightsResult {
    // Build base insights without recommendations first
    const baseInsights: Array<Omit<Top3Insight, 'recommendations'>> = [];

    // Insight 1: Coverage Health or Blocker Risk
    if (dataFrame.current_blocker_vulns > 0) {
      baseInsights.push({
        id: 1,
        title: `${dataFrame.current_blocker_vulns} Blocker Vulnerabilities`,
        description: `${dataFrame.current_blocker_vulns} blocker severity issues in ${dataFrame.current_sprint_name} require immediate remediation. These represent the highest risk to your codebase. Action: Assign owners and resolve all blocker issues within the next sprint.`,
        severity: "critical",
        icon: "warning",
      });
    } else if (dataFrame.current_coverage !== null && dataFrame.current_coverage < 70) {
      baseInsights.push({
        id: 1,
        title: `Low Coverage: ${dataFrame.current_coverage}%`,
        description: `Code coverage at ${dataFrame.current_coverage}% is below the recommended 70% threshold. Average over last 3 sprints: ${dataFrame.avg_coverage_last_3_sprints}%. Action: Focus on adding tests for critical business logic modules to improve coverage by 10%.`,
        severity: dataFrame.current_coverage < 50 ? "critical" : "high",
        icon: "code",
      });
    } else {
      baseInsights.push({
        id: 1,
        title: `Coverage at ${dataFrame.current_coverage ?? "N/A"}%`,
        description: `Code coverage is ${dataFrame.current_coverage !== null && dataFrame.current_coverage >= 80 ? "above" : "near"} target. ${dataFrame.current_blocker_critical_total} blocker/critical vulnerabilities. Continue maintaining quality standards while addressing remaining issues.`,
        severity: "info",
        icon: "shield",
      });
    }

    // Insight 2: Vulnerability Trend
    if (dataFrame.total_vulns_velocity > 0) {
      baseInsights.push({
        id: 2,
        title: `Technical Debt Growing`,
        description: `Vulnerabilities increasing by ~${Math.abs(dataFrame.total_vulns_velocity)}/sprint. Current: ${dataFrame.current_total_vulns} total (${dataFrame.current_blocker_critical_total} blocker/critical). Previous: ${dataFrame.previous_total_vulns}. Action: Allocate 20% of sprint capacity for debt reduction.`,
        severity: dataFrame.total_vulns_velocity > 2 ? "high" : "medium",
        icon: "trending",
      });
    } else if (dataFrame.total_vulns_velocity < 0) {
      baseInsights.push({
        id: 2,
        title: `Technical Debt Reducing`,
        description: `Vulnerabilities decreasing by ~${Math.abs(dataFrame.total_vulns_velocity)}/sprint. Down from ${dataFrame.previous_total_vulns} to ${dataFrame.current_total_vulns}. Blocker/Critical: ${dataFrame.current_blocker_critical_total}. Continue current remediation pace.`,
        severity: "info",
        icon: "trending",
      });
    } else {
      baseInsights.push({
        id: 2,
        title: "Stable Vulnerability Count",
        description: `Vulnerabilities holding steady at ${dataFrame.current_total_vulns}. ${dataFrame.current_blocker_critical_total} are blocker/critical severity. Focus on preventing new issues while addressing high-priority items.`,
        severity: "medium",
        icon: "shield",
      });
    }

    // Insight 3: Severity Distribution or Improvement Opportunity
    if (dataFrame.current_critical_vulns > 5) {
      baseInsights.push({
        id: 3,
        title: `${dataFrame.current_critical_vulns} Critical Vulnerabilities`,
        description: `${dataFrame.current_critical_vulns} critical issues (${dataFrame.critical_percent}% of total) need priority remediation. Combined with ${dataFrame.current_blocker_vulns} blockers = ${dataFrame.current_blocker_critical_total} high-priority items. Action: Create dedicated sprint backlog items for critical fixes.`,
        severity: "high",
        icon: "fix",
      });
    } else if (dataFrame.coverage_trend === "down" && dataFrame.coverage_change_percent < -5) {
      baseInsights.push({
        id: 3,
        title: "Coverage Declining",
        description: `Coverage dropped ${Math.abs(dataFrame.coverage_change_percent)}% from ${dataFrame.previous_sprint_name}. From ${dataFrame.previous_coverage ?? "N/A"}% to ${dataFrame.current_coverage ?? "N/A"}%. Action: Review recent commits for untested code and add coverage gates to CI/CD.`,
        severity: "medium",
        icon: "clock",
      });
    } else {
      baseInsights.push({
        id: 3,
        title: "Quality Metrics Summary",
        description: `${dataFrame.sprint_count} sprints analyzed. Avg vulnerabilities: ${dataFrame.avg_total_vulns_per_sprint}/sprint. Total blocker/critical across period: ${dataFrame.total_blocker_vulns_all_sprints + dataFrame.total_critical_vulns_all_sprints}. Monitor trends and maintain quality gates.`,
        severity: "info",
        icon: "shield",
      });
    }

    // Add recommendations to each insight
    const insights: Top3Insight[] = baseInsights.map((insight) => ({
      ...insight,
      recommendations: this.generateDefaultRecommendations(dataFrame, insight),
    }));

    const totalRecs = insights.reduce((sum, i) => sum + (i.recommendations?.length || 0), 0);
    console.log(`[CodeQualityAnalysisService] Fallback: Generated ${insights.length} insights with ${totalRecs} recommendations`);

    return {
      insights,
      generatedAt: new Date().toISOString(),
      model: "fallback",
    };
  }

  /**
   * Main function: Fetch metrics, convert to DataFrame, and generate insights
   */
  async analyzeCodeQuality(
    applicationName: string,
    numSprints: number = 6,
    modelName: SupportedModel = "gemini-2.5-flash"
  ): Promise<{
    dataFrame: CodeQualityDataFrame;
    top3Insights: Top3InsightsResult;
    metrics: CodeQualityMetricsResult;
  }> {
    console.log(`[CodeQualityAnalysisService] Starting analysis for: ${applicationName}`);
    const startTime = Date.now();

    try {
      // Step 1: Fetch code quality metrics
      console.log(`[CodeQualityAnalysisService] Step 1: Fetching metrics...`);
      const metrics = await this.metricsClient.getCodeQualityMetrics(applicationName, numSprints);

      if (metrics.error) {
        throw new Error(`Failed to fetch metrics: ${metrics.error}`);
      }

      // Step 2: Convert to pandas-compatible DataFrame
      console.log(`[CodeQualityAnalysisService] Step 2: Converting to DataFrame...`);
      const dataFrame = this.convertToPandasDataFrame(metrics, applicationName);

      // Step 3: Generate top 3 insights
      console.log(`[CodeQualityAnalysisService] Step 3: Generating insights with LLM (${modelName})...`);
      const top3Insights = await this.generateTop3Insights(dataFrame, modelName);

      const totalTime = Date.now() - startTime;
      console.log(`[CodeQualityAnalysisService] Analysis completed in ${totalTime}ms`);

      return {
        dataFrame,
        top3Insights,
        metrics,
      };
    } catch (error: any) {
      console.error(`[CodeQualityAnalysisService] Analysis failed:`, error.message);
      throw error;
    }
  }

  /**
   * Get just the DataFrame without LLM analysis (for external processing)
   */
  async getCodeQualityDataFrame(
    applicationName: string,
    numSprints: number = 6
  ): Promise<CodeQualityDataFrame> {
    const metrics = await this.metricsClient.getCodeQualityMetrics(applicationName, numSprints);

    if (metrics.error) {
      throw new Error(`Failed to fetch metrics: ${metrics.error}`);
    }

    return this.convertToPandasDataFrame(metrics, applicationName);
  }

  /**
   * Cleanup resources (close database connections)
   * ✅ FIX CRITICAL-2: Add cleanup method for graceful shutdown
   */
  async cleanup(): Promise<void> {
    console.log("[CodeQualityAnalysisService] Cleaning up resources...");
    if (this.metricsClient) {
      await this.metricsClient.close();
    }
    CodeQualityAnalysisService.instance = null;
  }

  /**
   * Static cleanup method for singleton
   */
  static async cleanupAll(): Promise<void> {
    if (CodeQualityAnalysisService.instance) {
      await CodeQualityAnalysisService.instance.cleanup();
    }
  }
}

// Export singleton getter
export const getCodeQualityAnalysisService = (): CodeQualityAnalysisService => {
  return CodeQualityAnalysisService.getInstance();
};
