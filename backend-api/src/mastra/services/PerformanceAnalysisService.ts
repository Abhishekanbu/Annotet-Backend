/**
 * PerformanceAnalysisService - Analyzes Datadog performance metrics using LLM
 *
 * This service:
 * 1. Fetches performance metrics from DatadogPerformanceClient
 * 2. Converts the data to a pandas-compatible JSON structure (for DataFrame conversion)
 * 3. Sends the data to an LLM for pattern analysis and recommendations
 */

import { generateText } from "ai";
import { getModelForAgent } from "../agents/agents";
import type { SupportedModel } from "../api/apiSchema";
import { DatadogPerformanceClient } from "../databases/DatadogPerformanceClient";
import { PERF_THRESHOLDS } from "../constants/thresholds";
// ✅ FIX CRITICAL-3: Import timeout wrapper
import { withTimeout, TimeoutError } from "../utils/timeoutWrapper";

// =============================================================================
// TYPE DEFINITIONS
// =============================================================================

// Interface for daily performance data point
interface DailyPerformanceRow {
  date: string;
  avg_latency_ms: string;
  average_load_ms: string;
}

// Pandas-compatible flat structure for performance data
export interface PerformanceDataFrame {
  // Application context
  application_name: string;
  data_days: number;

  // Current metrics summary (latest day)
  latest_date: string;
  latest_avg_latency_ms: number | null;
  latest_page_load_ms: number | null;

  // Previous period comparison (7 days ago)
  previous_date: string;
  previous_avg_latency_ms: number | null;
  previous_page_load_ms: number | null;

  // Latency trends
  latency_trend: "up" | "down" | "stable";
  latency_change_ms: number;
  latency_change_percent: number;
  page_load_trend: "up" | "down" | "stable";
  page_load_change_ms: number;
  page_load_change_percent: number;

  // Aggregated metrics
  avg_latency_last_7_days: number;
  avg_latency_last_30_days: number;
  avg_page_load_last_7_days: number;
  avg_page_load_last_30_days: number;

  // Min/Max/P95 metrics
  min_latency_ms: number;
  max_latency_ms: number;
  p95_latency_ms: number;
  min_page_load_ms: number;
  max_page_load_ms: number;
  p95_page_load_ms: number;

  // Status indicators
  status: "Green" | "Yellow" | "Red" | "Unknown";
  status_explanation: string;

  // Performance health scores
  latency_health_score: number; // 0-100
  page_load_health_score: number; // 0-100
  overall_health_score: number; // 0-100

  // Anomaly detection
  latency_anomaly_days: number; // Days with latency > 2x average
  page_load_anomaly_days: number;

  // Weekly trend analysis
  week_over_week_latency_change: number;
  week_over_week_page_load_change: number;

  // Historical data for trend analysis
  daily_metrics: Array<{
    date: string;
    avg_latency_ms: number | null;
    avg_page_load_ms: number | null;
  }>;

  // Data availability flags - indicates which metrics are available for this application
  has_latency_data: boolean;
  has_page_load_data: boolean;
  data_type: "latency_only" | "page_load_only" | "both" | "none";
}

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
    labels: string[];  // e.g., ["Current", "Week +1", "Week +2", "Week +3"]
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

// Top 3 Insight structure (with recommendations support)
export interface Top3Insight {
  id: number;
  title: string;
  description: string;
  severity: "critical" | "high" | "medium" | "info";
  icon: "warning" | "trending" | "shield" | "clock" | "speed" | "fix";
  recommendations?: InsightRecommendation[];
}

export interface Top3InsightsResult {
  insights: Top3Insight[];
  generatedAt: string;
  model: string;
}

// Session context for insights generation
export interface SessionContext {
  user_email: string;
  session_id: string;
  userQuestion?: string; // The current user question for dynamic insights
}

// =============================================================================
// CONFIGURABLE THRESHOLDS FOR VARIANCE DETECTION
// =============================================================================

/**
 * Thresholds for detecting meaningful performance patterns
 * These can be customized per application or use case
 */
export interface PerformanceVarianceThresholds {
  // Single day spike threshold (flag if single day variance exceeds this)
  singleDaySpikePercent: number;  // Default: 20%

  // Cumulative 7-day threshold (flag if cumulative change over 7 days exceeds this)
  cumulativeWeeklyPercent: number;  // Default: 10%

  // Week-over-week threshold (flag if WoW change exceeds this)
  weekOverWeekPercent: number;  // Default: 20%

  // Consecutive days threshold (flag if N consecutive days have gradual increase)
  consecutiveDaysCount: number;  // Default: 3 days
  consecutiveDaysMinPercent: number;  // Default: 10% total across consecutive days

  // Sustained increase threshold (flag if many days show small but consistent increase)
  sustainedIncreaseDays: number;  // Default: 10 days
  sustainedIncreaseMinPercent: number;  // Default: 6% cumulative
}

/**
 * Default thresholds - can be overridden when calling the service
 */
export const DEFAULT_VARIANCE_THRESHOLDS: PerformanceVarianceThresholds = {
  singleDaySpikePercent: 20,
  cumulativeWeeklyPercent: 10,
  weekOverWeekPercent: 20,
  consecutiveDaysCount: 3,
  consecutiveDaysMinPercent: 10,
  sustainedIncreaseDays: 10,
  sustainedIncreaseMinPercent: 6,
};

/**
 * Detected performance pattern with severity and details
 */
export interface DetectedPattern {
  type: "single_day_spike" | "cumulative_weekly" | "week_over_week" | "consecutive_days" | "sustained_increase" | "stable";
  severity: "critical" | "high" | "medium" | "info";
  metricType: "latency" | "page_load";
  description: string;
  changePercent: number;
  period: string;  // e.g., "Jan 10-17", "last 7 days", etc.
  shouldFlag: boolean;  // Whether this pattern meets threshold to be flagged
}

// =============================================================================
// QUESTION INTENT CLASSIFICATION FOR PERFORMANCE
// =============================================================================

/**
 * Types of questions users might ask about performance/operational metrics
 */
export type PerformanceQuestionIntent =
  | "latency"         // Questions about response time, latency
  | "page_load"       // Questions about frontend page load times
  | "trends"          // Questions about performance trends over time
  | "anomalies"       // Questions about spikes, incidents, outages
  | "health"          // Questions about overall health scores
  | "comparison"      // Questions comparing periods or metrics
  | "critical"        // Questions about critical issues, degradation
  | "improvement"     // Questions about what to improve, optimize
  | "general";        // General overview questions

/**
 * Classify user question to determine what type of insights to prioritize
 */
export function classifyPerformanceQuestionIntent(question: string): PerformanceQuestionIntent {
  const q = question.toLowerCase();

  // Latency-related keywords
  if (q.includes("latency") || q.includes("response time") || q.includes("backend") ||
      q.includes("api") || q.includes("slow response") || q.includes("p95") ||
      q.includes("p99") || q.includes("percentile")) {
    return "latency";
  }

  // Page load / frontend keywords
  if (q.includes("page load") || q.includes("frontend") || q.includes("load time") ||
      q.includes("user experience") || q.includes("ux") || q.includes("browser") ||
      q.includes("render") || q.includes("first paint") || q.includes("dom")) {
    return "page_load";
  }

  // Trend keywords
  if (q.includes("trend") || q.includes("over time") || q.includes("week") ||
      q.includes("month") || q.includes("day") || q.includes("history") ||
      q.includes("improve") || q.includes("degrad") || q.includes("getting")) {
    return "trends";
  }

  // Anomaly/spike keywords
  if (q.includes("spike") || q.includes("anomal") || q.includes("incident") ||
      q.includes("outage") || q.includes("unusual") || q.includes("peak") ||
      q.includes("surge") || q.includes("spike")) {
    return "anomalies";
  }

  // Health score keywords
  if (q.includes("health") || q.includes("score") || q.includes("status") ||
      q.includes("overall") || q.includes("rating") || q.includes("grade")) {
    return "health";
  }

  // Comparison keywords
  if (q.includes("compar") || q.includes("versus") || q.includes("vs") ||
      q.includes("differ") || q.includes("better") || q.includes("worse") ||
      q.includes("before") || q.includes("after")) {
    return "comparison";
  }

  // Critical issues keywords
  if (q.includes("critical") || q.includes("urgent") || q.includes("problem") ||
      q.includes("issue") || q.includes("red") || q.includes("alert") ||
      q.includes("warning") || q.includes("bad")) {
    return "critical";
  }

  // Improvement/optimization keywords
  if (q.includes("improve") || q.includes("optimi") || q.includes("fix") ||
      q.includes("recommend") || q.includes("action") || q.includes("what should") ||
      q.includes("how to") || q.includes("reduce")) {
    return "improvement";
  }

  return "general";
}

// =============================================================================
// PROMPTS
// =============================================================================

const TOP_3_INSIGHTS_SYSTEM_PROMPT_BASE = `You are a performance engineering analyst specializing in application performance monitoring (APM) and Real User Monitoring (RUM). Your role is to analyze Datadog performance data and synthesize patterns into actionable recommendations.

## CRITICAL INSTRUCTION - DATA AVAILABILITY
You will be told which metrics are available for this application:
- "latency_only": Only backend service latency data is available. DO NOT mention page load, frontend, RUM, or user experience metrics.
- "page_load_only": Only frontend page load data is available. DO NOT mention backend latency, API response times, or service metrics.
- "both": Both latency and page load data are available. Analyze both and compare them.

IMPORTANT: Never mention or speculate about metrics that are marked as unavailable. If an application only has latency data, all insights should focus exclusively on backend performance. If it only has page load data, focus exclusively on frontend/user experience.

## Output Requirements
Return EXACTLY 3 insights as a JSON array. Each insight MUST include:
1. Only reference metrics that are actually available
2. Include concrete numbers from the data (ms, percentages, trends)
3. Provide a SPECIFIC, MEASURABLE action with expected impact
4. Reference time periods or dates when available
5. Include 2-3 actionable recommendations with "Explore Scenario" data

Format:
[
  {
    "title": "Short title (max 8 words)",
    "description": "Pattern analysis + specific numbers + actionable recommendation with expected impact (max 80 words)",
    "severity": "critical" | "high" | "medium" | "info",
    "icon": "warning" | "trending" | "shield" | "clock" | "speed" | "fix",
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
          "timeline": "Next 4 Weeks",
          "current": { "Latency": "850ms", "P95": "1200ms", "Health Score": "65/100", "Anomaly Days": "5" },
          "projected": { "Latency": "400ms", "P95": "600ms", "Health Score": "85/100", "Anomaly Days": "1" },
          "projectionData": { "current": [850, 870, 890, 910], "projected": [850, 700, 550, 400] },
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
Use descriptive keys that match the performance context:
- GOOD: { "Latency": "850ms", "P95": "1200ms", "Health Score": "65/100", "Anomaly Days": "5" }
- BAD: { "metric1": "850", "metric2": "1200", "metric3": "65", "metric4": "5" }

Recommended key names for performance scenarios:
- "Latency" or "Avg Latency" - for average latency in ms
- "P95" or "P95 Latency" - for 95th percentile latency
- "Page Load" or "Avg Page Load" - for page load times
- "Health Score" - for health score out of 100
- "Anomaly Days" - for count of anomaly days
- "Response Time" - for response time metrics
- "Error Rate" - for error percentages

## CRITICAL: projectionData Format
The "projectionData" field MUST contain two arrays of numeric values representing FUTURE projections.
The number of data points MUST MATCH the timeline:
- If timeline is "Next 4 Weeks", provide exactly 4 data points
- If timeline is "3-Week Sprint", provide exactly 3 data points
- If timeline is "2-Week Initiative", provide exactly 2 data points
- Maximum 6 data points for longer timelines

## Icon Guide
- "warning": Critical issues - metrics exceeding thresholds, health score < 50
- "speed": Performance-specific patterns - latency or page load trends
- "clock": Timing patterns - response time trends, slowdowns
- "trending": Trend patterns - week-over-week changes, degradation
- "shield": Health indicators - system health, positive patterns
- "fix": Remediation focus - action-oriented recommendations

## Severity Guide (APM: Red >500ms, Yellow >300ms | RUM: Red >4000ms, Yellow >2500ms)
- "critical": Immediate action - APM latency > 500ms or RUM page load > 4000ms, health score < 40, anomalies > 5 days
- "high": Priority action - APM > 300ms or RUM > 2500ms, degrading trend, health score < 60
- "medium": Scheduled action - Moderate trends, optimization opportunities
- "info": Monitoring/positive - Good trends, stable patterns, improving metrics`;

/**
 * Get contextual system prompt based on available data
 */
function getContextualSystemPrompt(dataType: "latency_only" | "page_load_only" | "both" | "none"): string {
  let dataContext = "";
  let patternsToIdentify = "";

  switch (dataType) {
    case "latency_only":
      dataContext = `
## DATA AVAILABLE: LATENCY ONLY (Backend/Service Metrics)
This application has ONLY backend latency data. DO NOT mention:
- Page load times
- Frontend performance
- RUM (Real User Monitoring)
- User experience metrics
- Browser rendering

Focus ALL insights on:
- Backend service response times
- API latency
- P95 latency
- Service health
- Backend trends and anomalies`;
      patternsToIdentify = `
## Key Patterns to Identify (Priority Order)
1. **Critical Latency Degradation**: APM P95 latency > ${PERF_THRESHOLDS.apm.red}ms (Red threshold) or rapid increase
2. **P95 Spikes**: P95 latency significantly higher than average
3. **Trend Analysis**: Is backend performance improving or degrading?
4. **Anomaly Spikes**: Days with latency > 2x baseline
5. **Health Score**: Backend health score trends
6. **Positive Momentum**: Consistent latency improvement`;
      break;

    case "page_load_only":
      dataContext = `
## DATA AVAILABLE: PAGE LOAD ONLY (Frontend/RUM Metrics)
This application has ONLY frontend page load data. DO NOT mention:
- Backend latency
- API response times
- Service latency
- Backend health

Focus ALL insights on:
- Page load times
- Frontend performance
- User experience
- Browser rendering
- Frontend trends and anomalies`;
      patternsToIdentify = `
## Key Patterns to Identify (Priority Order)
1. **Critical Page Load Issues**: RUM page load > ${PERF_THRESHOLDS.rum.red}ms (Red threshold) affecting user experience
2. **P95 Page Load**: P95 significantly higher than average
3. **Trend Analysis**: Is frontend performance improving or degrading?
4. **Anomaly Spikes**: Days with page load > 2x baseline
5. **Health Score**: Frontend health score trends
6. **Positive Momentum**: Consistent page load improvement`;
      break;

    case "both":
      dataContext = `
## DATA AVAILABLE: BOTH LATENCY AND PAGE LOAD
This application has both backend latency and frontend page load data.
Analyze BOTH and identify cross-dimensional patterns:
- Compare backend vs frontend performance
- Identify if issues are backend-only, frontend-only, or both
- Look for correlations between latency and page load`;
      patternsToIdentify = `
## Key Patterns to Identify (Priority Order)
1. **Critical Performance Degradation**: APM > ${PERF_THRESHOLDS.apm.red}ms or RUM > ${PERF_THRESHOLDS.rum.red}ms
2. **Backend vs Frontend Gap**: One significantly worse than the other
3. **Trend Reversal**: Performance was improving but now degrading
4. **Correlated Spikes**: Both metrics spiking on same days (infrastructure issue)
5. **Health Score Drop**: Overall health declining week-over-week
6. **Positive Momentum**: Consistent improvement across both metrics`;
      break;

    default:
      dataContext = `
## DATA AVAILABLE: NONE
No performance data is available for this application.`;
      patternsToIdentify = "";
  }

  return TOP_3_INSIGHTS_SYSTEM_PROMPT_BASE + dataContext + patternsToIdentify;
}

// =============================================================================
// SERVICE IMPLEMENTATION
// =============================================================================

export class PerformanceAnalysisService {
  private datadogClient: DatadogPerformanceClient;
  private static instance: PerformanceAnalysisService | null = null;

  constructor() {
    this.datadogClient = new DatadogPerformanceClient();
  }

  /**
   * Get singleton instance
   */
  static getInstance(): PerformanceAnalysisService {
    if (!PerformanceAnalysisService.instance) {
      console.log("[PerformanceAnalysisService] Initializing singleton instance...");
      PerformanceAnalysisService.instance = new PerformanceAnalysisService();
    }
    return PerformanceAnalysisService.instance;
  }

  /**
   * Convert Datadog performance data to a pandas-compatible flat structure
   */
  async convertToPandasDataFrame(
    applicationName: string,
    days: number = 60
  ): Promise<PerformanceDataFrame> {
    console.log(`[PerformanceAnalysisService] Fetching performance data for ${applicationName}...`);

    // Fetch daily latency trend from Datadog
    const trendResult = await this.datadogClient.getDailyLatencyTrend(applicationName, days);
    const rows = trendResult.rows;

    // Convert rows to typed metrics
    const dailyMetrics = rows.map(row => ({
      date: row.date,
      avg_latency_ms: row.avg_latency_ms ? parseFloat(row.avg_latency_ms) : null,
      avg_page_load_ms: row.average_load_ms ? parseFloat(row.average_load_ms) : null,
    }));

    // Sort by date descending (most recent first)
    dailyMetrics.sort((a, b) => b.date.localeCompare(a.date));

    // Get latest and previous period data
    const latest = dailyMetrics[0] || { date: "N/A", avg_latency_ms: null, avg_page_load_ms: null };
    const previous = dailyMetrics[7] || dailyMetrics[dailyMetrics.length - 1] || { date: "N/A", avg_latency_ms: null, avg_page_load_ms: null };

    // Calculate trends
    const latencyChange = (latest.avg_latency_ms ?? 0) - (previous.avg_latency_ms ?? 0);
    const latencyChangePercent = previous.avg_latency_ms && previous.avg_latency_ms > 0
      ? Math.round((latencyChange / previous.avg_latency_ms) * 100 * 10) / 10
      : 0;

    const pageLoadChange = (latest.avg_page_load_ms ?? 0) - (previous.avg_page_load_ms ?? 0);
    const pageLoadChangePercent = previous.avg_page_load_ms && previous.avg_page_load_ms > 0
      ? Math.round((pageLoadChange / previous.avg_page_load_ms) * 100 * 10) / 10
      : 0;

    // Calculate averages
    const last7Days = dailyMetrics.slice(0, 7);
    const last30Days = dailyMetrics.slice(0, 30);

    const avgLatency7 = this.calculateAverage(last7Days.map(d => d.avg_latency_ms));
    const avgLatency30 = this.calculateAverage(last30Days.map(d => d.avg_latency_ms));
    const avgPageLoad7 = this.calculateAverage(last7Days.map(d => d.avg_page_load_ms));
    const avgPageLoad30 = this.calculateAverage(last30Days.map(d => d.avg_page_load_ms));

    // Calculate min/max/p95
    const validLatencies = dailyMetrics.map(d => d.avg_latency_ms).filter((v): v is number => v !== null && v > 0);
    const validPageLoads = dailyMetrics.map(d => d.avg_page_load_ms).filter((v): v is number => v !== null && v > 0);

    const minLatency = validLatencies.length > 0 ? Math.min(...validLatencies) : 0;
    const maxLatency = validLatencies.length > 0 ? Math.max(...validLatencies) : 0;
    const p95Latency = this.calculatePercentile(validLatencies, 95);

    const minPageLoad = validPageLoads.length > 0 ? Math.min(...validPageLoads) : 0;
    const maxPageLoad = validPageLoads.length > 0 ? Math.max(...validPageLoads) : 0;
    const p95PageLoad = this.calculatePercentile(validPageLoads, 95);

    // Determine data availability FIRST - needed for status determination
    const hasLatencyData = validLatencies.length > 0 && avgLatency7 > 0;
    const hasPageLoadData = validPageLoads.length > 0 && avgPageLoad7 > 0;
    const dataType: "latency_only" | "page_load_only" | "both" | "none" =
      hasLatencyData && hasPageLoadData ? "both" :
      hasLatencyData ? "latency_only" :
      hasPageLoadData ? "page_load_only" : "none";

    // Determine status - CONTEXTUAL based on available data
    const { status, explanation } = this.determineStatus(avgLatency7, p95Latency, avgPageLoad7, p95PageLoad, dataType);

    // Calculate health scores
    const latencyHealthScore = this.calculateHealthScore(avgLatency7, 500, 4000);
    const pageLoadHealthScore = this.calculateHealthScore(avgPageLoad7, 1000, 5000);
    const overallHealthScore = Math.round((latencyHealthScore + pageLoadHealthScore) / 2);

    // Count anomaly days (> 2x average)
    const latencyAnomalyDays = validLatencies.filter(v => v > avgLatency30 * 2).length;
    const pageLoadAnomalyDays = validPageLoads.filter(v => v > avgPageLoad30 * 2).length;

    // Week-over-week change
    const thisWeek = this.calculateAverage(dailyMetrics.slice(0, 7).map(d => d.avg_latency_ms));
    const lastWeek = this.calculateAverage(dailyMetrics.slice(7, 14).map(d => d.avg_latency_ms));
    const weekOverWeekLatency = lastWeek > 0 ? Math.round(((thisWeek - lastWeek) / lastWeek) * 100 * 10) / 10 : 0;

    const thisWeekPageLoad = this.calculateAverage(dailyMetrics.slice(0, 7).map(d => d.avg_page_load_ms));
    const lastWeekPageLoad = this.calculateAverage(dailyMetrics.slice(7, 14).map(d => d.avg_page_load_ms));
    const weekOverWeekPageLoad = lastWeekPageLoad > 0 ? Math.round(((thisWeekPageLoad - lastWeekPageLoad) / lastWeekPageLoad) * 100 * 10) / 10 : 0;

    // Determine trends
    const determineTrend = (change: number): "up" | "down" | "stable" => {
      if (Math.abs(change) < 5) return "stable";
      return change > 0 ? "up" : "down";
    };

    // Note: hasLatencyData, hasPageLoadData, dataType already calculated above for status determination

    return {
      // Application context
      application_name: applicationName,
      data_days: days,

      // Current metrics
      latest_date: latest.date,
      latest_avg_latency_ms: latest.avg_latency_ms,
      latest_page_load_ms: latest.avg_page_load_ms,

      // Previous period
      previous_date: previous.date,
      previous_avg_latency_ms: previous.avg_latency_ms,
      previous_page_load_ms: previous.avg_page_load_ms,

      // Trends
      latency_trend: determineTrend(latencyChangePercent),
      latency_change_ms: Math.round(latencyChange * 100) / 100,
      latency_change_percent: latencyChangePercent,
      page_load_trend: determineTrend(pageLoadChangePercent),
      page_load_change_ms: Math.round(pageLoadChange * 100) / 100,
      page_load_change_percent: pageLoadChangePercent,

      // Aggregated metrics
      avg_latency_last_7_days: Math.round(avgLatency7 * 100) / 100,
      avg_latency_last_30_days: Math.round(avgLatency30 * 100) / 100,
      avg_page_load_last_7_days: Math.round(avgPageLoad7 * 100) / 100,
      avg_page_load_last_30_days: Math.round(avgPageLoad30 * 100) / 100,

      // Min/Max/P95
      min_latency_ms: Math.round(minLatency * 100) / 100,
      max_latency_ms: Math.round(maxLatency * 100) / 100,
      p95_latency_ms: Math.round(p95Latency * 100) / 100,
      min_page_load_ms: Math.round(minPageLoad * 100) / 100,
      max_page_load_ms: Math.round(maxPageLoad * 100) / 100,
      p95_page_load_ms: Math.round(p95PageLoad * 100) / 100,

      // Status
      status,
      status_explanation: explanation,

      // Health scores
      latency_health_score: latencyHealthScore,
      page_load_health_score: pageLoadHealthScore,
      overall_health_score: overallHealthScore,

      // Anomalies
      latency_anomaly_days: latencyAnomalyDays,
      page_load_anomaly_days: pageLoadAnomalyDays,

      // Week-over-week
      week_over_week_latency_change: weekOverWeekLatency,
      week_over_week_page_load_change: weekOverWeekPageLoad,

      // Historical data
      daily_metrics: dailyMetrics,

      // Data availability flags
      has_latency_data: hasLatencyData,
      has_page_load_data: hasPageLoadData,
      data_type: dataType,
    };
  }

  /**
   * Calculate average of numeric values
   */
  private calculateAverage(values: (number | null)[]): number {
    const valid = values.filter((v): v is number => v !== null && v > 0);
    if (valid.length === 0) return 0;
    return valid.reduce((a, b) => a + b, 0) / valid.length;
  }

  /**
   * Calculate percentile of numeric values
   */
  private calculatePercentile(values: number[], percentile: number): number {
    if (values.length === 0) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const index = Math.ceil((percentile / 100) * sorted.length) - 1;
    return sorted[Math.max(0, index)] ?? 0;
  }

  /**
   * Determine performance status - CONTEXTUAL based on available data
   * Uses centralized PERF_THRESHOLDS to match card status and server-side thresholds
   *
   * APM Thresholds: Red > 500ms, Yellow > 300ms (from PERF_THRESHOLDS.apm)
   * RUM Thresholds: Red > 4000ms, Yellow > 2500ms (from PERF_THRESHOLDS.rum)
   */
  private determineStatus(
    avgLatency: number,
    p95Latency: number,
    avgPageLoad: number,
    p95PageLoad: number,
    dataType: "latency_only" | "page_load_only" | "both" | "none"
  ): { status: "Green" | "Yellow" | "Red" | "Unknown"; explanation: string } {

    // No data available
    if (dataType === "none") {
      return { status: "Unknown", explanation: "No performance data available" };
    }

    // Use the primary metric (P95 if available, avg as fallback) for threshold checks
    const effectiveLatency = p95Latency > 0 ? p95Latency : avgLatency;
    const effectivePageLoad = p95PageLoad > 0 ? p95PageLoad : avgPageLoad;

    // LATENCY ONLY - check APM thresholds
    if (dataType === "latency_only") {
      if (effectiveLatency > PERF_THRESHOLDS.apm.red) {
        return { status: "Red", explanation: `Critical: P95 latency ${Math.round(p95Latency)}ms (avg ${Math.round(avgLatency)}ms) exceeds >${PERF_THRESHOLDS.apm.red}ms threshold` };
      }
      if (effectiveLatency > PERF_THRESHOLDS.apm.yellow) {
        return { status: "Yellow", explanation: `Warning: P95 latency ${Math.round(p95Latency)}ms (avg ${Math.round(avgLatency)}ms) exceeds >${PERF_THRESHOLDS.apm.yellow}ms threshold` };
      }
      return { status: "Green", explanation: `Good: P95 latency ${Math.round(p95Latency)}ms (avg ${Math.round(avgLatency)}ms) within acceptable range (≤${PERF_THRESHOLDS.apm.yellow}ms)` };
    }

    // PAGE LOAD ONLY - check RUM thresholds
    if (dataType === "page_load_only") {
      if (effectivePageLoad > PERF_THRESHOLDS.rum.red) {
        return { status: "Red", explanation: `Critical: P95 page load ${Math.round(p95PageLoad)}ms (avg ${Math.round(avgPageLoad)}ms) exceeds >${PERF_THRESHOLDS.rum.red}ms threshold` };
      }
      if (effectivePageLoad > PERF_THRESHOLDS.rum.yellow) {
        return { status: "Yellow", explanation: `Warning: P95 page load ${Math.round(p95PageLoad)}ms (avg ${Math.round(avgPageLoad)}ms) exceeds >${PERF_THRESHOLDS.rum.yellow}ms threshold` };
      }
      return { status: "Green", explanation: `Good: P95 page load ${Math.round(p95PageLoad)}ms (avg ${Math.round(avgPageLoad)}ms) within acceptable range (≤${PERF_THRESHOLDS.rum.yellow}ms)` };
    }

    // BOTH - check both metrics, worst status wins
    const latencyRed = effectiveLatency > PERF_THRESHOLDS.apm.red;
    const latencyYellow = effectiveLatency > PERF_THRESHOLDS.apm.yellow;
    const pageLoadRed = effectivePageLoad > PERF_THRESHOLDS.rum.red;
    const pageLoadYellow = effectivePageLoad > PERF_THRESHOLDS.rum.yellow;

    if (latencyRed || pageLoadRed) {
      const issues: string[] = [];
      if (latencyRed) issues.push(`latency ${Math.round(avgLatency)}ms (P95: ${Math.round(p95Latency)}ms, threshold: >${PERF_THRESHOLDS.apm.red}ms)`);
      if (pageLoadRed) issues.push(`page load ${Math.round(avgPageLoad)}ms (P95: ${Math.round(p95PageLoad)}ms, threshold: >${PERF_THRESHOLDS.rum.red}ms)`);
      return { status: "Red", explanation: `Critical: ${issues.join(", ")}` };
    }

    if (latencyYellow || pageLoadYellow) {
      const issues: string[] = [];
      if (latencyYellow) issues.push(`latency ${Math.round(avgLatency)}ms (P95: ${Math.round(p95Latency)}ms)`);
      if (pageLoadYellow) issues.push(`page load ${Math.round(avgPageLoad)}ms (P95: ${Math.round(p95PageLoad)}ms)`);
      return { status: "Yellow", explanation: `Warning: ${issues.join(", ")} elevated` };
    }

    return { status: "Green", explanation: `Good: Latency ${Math.round(avgLatency)}ms, Page load ${Math.round(avgPageLoad)}ms within acceptable range` };
  }

  /**
   * Calculate health score (0-100) based on metric value
   */
  private calculateHealthScore(value: number, idealMax: number, criticalMax: number): number {
    if (value <= 0) return 0;
    if (value <= idealMax) return 100;
    if (value >= criticalMax) return 0;

    // Linear interpolation between ideal and critical
    const range = criticalMax - idealMax;
    const excess = value - idealMax;
    return Math.round(100 - (excess / range) * 100);
  }

  // =============================================================================
  // PATTERN DETECTION METHODS - Focus on meaningful patterns, not day-to-day noise
  // =============================================================================

  /**
   * Detect meaningful performance patterns based on configurable thresholds
   * Rules:
   * 1. Single day spike > 20% → Flag immediately
   * 2. Cumulative 7-day change > 10% → Flag
   * 3. Week-over-week change > 20% → Flag
   * 4. 2-3 consecutive days increasing 10%+ total → Flag
   * 5. 10+ consecutive days with small increases totaling 6%+ → Flag
   *
   * Small day-to-day changes (< 20%) are IGNORED unless part of a larger pattern
   */
  detectPerformancePatterns(
    dataFrame: PerformanceDataFrame,
    thresholds: PerformanceVarianceThresholds = DEFAULT_VARIANCE_THRESHOLDS
  ): DetectedPattern[] {
    const patterns: DetectedPattern[] = [];
    const { daily_metrics, has_latency_data, has_page_load_data } = dataFrame;

    // Need at least 2 days of data
    if (daily_metrics.length < 2) {
      return patterns;
    }

    // Analyze latency patterns
    if (has_latency_data) {
      const latencyPatterns = this.analyzeMetricPatterns(
        daily_metrics.map(d => ({ date: d.date, value: d.avg_latency_ms })),
        "latency",
        thresholds
      );
      patterns.push(...latencyPatterns);
    }

    // Analyze page load patterns
    if (has_page_load_data) {
      const pageLoadPatterns = this.analyzeMetricPatterns(
        daily_metrics.map(d => ({ date: d.date, value: d.avg_page_load_ms })),
        "page_load",
        thresholds
      );
      patterns.push(...pageLoadPatterns);
    }

    return patterns;
  }

  /**
   * Analyze patterns for a single metric (latency or page_load)
   */
  private analyzeMetricPatterns(
    data: Array<{ date: string; value: number | null }>,
    metricType: "latency" | "page_load",
    thresholds: PerformanceVarianceThresholds
  ): DetectedPattern[] {
    const patterns: DetectedPattern[] = [];

    // Filter out null values and sort by date (most recent first)
    const validData = data
      .filter(d => d.value !== null && d.value > 0)
      .sort((a, b) => b.date.localeCompare(a.date)) as Array<{ date: string; value: number }>;

    if (validData.length < 2) return patterns;

    // 1. Check for single day spike (today vs yesterday)
    const singleDayPattern = this.detectSingleDaySpike(validData, metricType, thresholds);
    if (singleDayPattern) patterns.push(singleDayPattern);

    // 2. Check for cumulative 7-day change
    const cumulativePattern = this.detectCumulativeWeeklyChange(validData, metricType, thresholds);
    if (cumulativePattern) patterns.push(cumulativePattern);

    // 3. Check for week-over-week change
    const wowPattern = this.detectWeekOverWeekChange(validData, metricType, thresholds);
    if (wowPattern) patterns.push(wowPattern);

    // 4. Check for consecutive days of gradual increase
    const consecutivePattern = this.detectConsecutiveDaysIncrease(validData, metricType, thresholds);
    if (consecutivePattern) patterns.push(consecutivePattern);

    // 5. Check for sustained small increases over many days
    const sustainedPattern = this.detectSustainedIncrease(validData, metricType, thresholds);
    if (sustainedPattern) patterns.push(sustainedPattern);

    // If no patterns detected, return stable pattern
    if (patterns.length === 0 || !patterns.some(p => p.shouldFlag)) {
      patterns.push({
        type: "stable",
        severity: "info",
        metricType,
        description: `${metricType === "latency" ? "Latency" : "Page load"} is stable with no significant variance patterns detected.`,
        changePercent: 0,
        period: "last 7 days",
        shouldFlag: false,
      });
    }

    return patterns;
  }

  /**
   * Rule 1: Detect single day spike > threshold (default 20%)
   */
  private detectSingleDaySpike(
    data: Array<{ date: string; value: number }>,
    metricType: "latency" | "page_load",
    thresholds: PerformanceVarianceThresholds
  ): DetectedPattern | null {
    if (data.length < 2) return null;

    const today = data[0]!;
    const yesterday = data[1]!;
    const changePercent = ((today.value - yesterday.value) / yesterday.value) * 100;

    const shouldFlag = Math.abs(changePercent) >= thresholds.singleDaySpikePercent;

    if (!shouldFlag) return null;  // Don't report small day-to-day changes

    return {
      type: "single_day_spike",
      severity: changePercent > 30 ? "critical" : changePercent > 20 ? "high" : "medium",
      metricType,
      description: `${metricType === "latency" ? "Latency" : "Page load"} ${changePercent > 0 ? "spiked" : "dropped"} ${Math.abs(changePercent).toFixed(1)}% in a single day (${yesterday.date} → ${today.date}): ${Math.round(yesterday.value)}ms → ${Math.round(today.value)}ms.`,
      changePercent: Math.round(changePercent * 10) / 10,
      period: `${yesterday.date} to ${today.date}`,
      shouldFlag,
    };
  }

  /**
   * Rule 2: Detect cumulative 7-day change > threshold (default 10%)
   */
  private detectCumulativeWeeklyChange(
    data: Array<{ date: string; value: number }>,
    metricType: "latency" | "page_load",
    thresholds: PerformanceVarianceThresholds
  ): DetectedPattern | null {
    if (data.length < 7) return null;

    const current = data[0]!;
    const weekAgo = data[6]!;
    const changePercent = ((current.value - weekAgo.value) / weekAgo.value) * 100;

    const shouldFlag = Math.abs(changePercent) >= thresholds.cumulativeWeeklyPercent;

    if (!shouldFlag) return null;

    return {
      type: "cumulative_weekly",
      severity: changePercent > 20 ? "high" : changePercent > 10 ? "medium" : "info",
      metricType,
      description: `${metricType === "latency" ? "Latency" : "Page load"} ${changePercent > 0 ? "increased" : "decreased"} ${Math.abs(changePercent).toFixed(1)}% over the past 7 days (${weekAgo.date} → ${current.date}): ${Math.round(weekAgo.value)}ms → ${Math.round(current.value)}ms.`,
      changePercent: Math.round(changePercent * 10) / 10,
      period: `${weekAgo.date} to ${current.date}`,
      shouldFlag,
    };
  }

  /**
   * Rule 3: Detect week-over-week change > threshold (default 20%)
   */
  private detectWeekOverWeekChange(
    data: Array<{ date: string; value: number }>,
    metricType: "latency" | "page_load",
    thresholds: PerformanceVarianceThresholds
  ): DetectedPattern | null {
    if (data.length < 14) return null;

    // Calculate this week's average (days 0-6)
    const thisWeek = data.slice(0, 7);
    const thisWeekAvg = thisWeek.reduce((sum, d) => sum + d.value, 0) / thisWeek.length;

    // Calculate last week's average (days 7-13)
    const lastWeek = data.slice(7, 14);
    const lastWeekAvg = lastWeek.reduce((sum, d) => sum + d.value, 0) / lastWeek.length;

    const changePercent = ((thisWeekAvg - lastWeekAvg) / lastWeekAvg) * 100;

    const shouldFlag = Math.abs(changePercent) >= thresholds.weekOverWeekPercent;

    if (!shouldFlag) return null;

    return {
      type: "week_over_week",
      severity: changePercent > 30 ? "critical" : changePercent > 20 ? "high" : "medium",
      metricType,
      description: `Week-over-week ${metricType === "latency" ? "latency" : "page load"} ${changePercent > 0 ? "increased" : "decreased"} ${Math.abs(changePercent).toFixed(1)}%: ${Math.round(lastWeekAvg)}ms avg → ${Math.round(thisWeekAvg)}ms avg.`,
      changePercent: Math.round(changePercent * 10) / 10,
      period: "week-over-week comparison",
      shouldFlag,
    };
  }

  /**
   * Rule 4: Detect 2-3 consecutive days of gradual increase totaling > threshold (default 10%)
   */
  private detectConsecutiveDaysIncrease(
    data: Array<{ date: string; value: number }>,
    metricType: "latency" | "page_load",
    thresholds: PerformanceVarianceThresholds
  ): DetectedPattern | null {
    const daysToCheck = thresholds.consecutiveDaysCount;
    if (data.length < daysToCheck + 1) return null;

    // Check if last N days show consecutive increases
    let consecutiveIncreases = 0;
    let totalChange = 0;
    const startValue = data[daysToCheck]!.value;

    for (let i = daysToCheck - 1; i >= 0; i--) {
      const current = data[i]!.value;
      const previous = data[i + 1]!.value;

      if (current > previous) {
        consecutiveIncreases++;
        totalChange = ((current - startValue) / startValue) * 100;
      } else {
        break;  // Chain broken
      }
    }

    const shouldFlag = consecutiveIncreases >= daysToCheck &&
                       totalChange >= thresholds.consecutiveDaysMinPercent;

    if (!shouldFlag) return null;

    return {
      type: "consecutive_days",
      severity: totalChange > 20 ? "high" : "medium",
      metricType,
      description: `${metricType === "latency" ? "Latency" : "Page load"} has increased for ${consecutiveIncreases} consecutive days, totaling +${totalChange.toFixed(1)}% (${Math.round(startValue)}ms → ${Math.round(data[0]!.value)}ms). This gradual degradation pattern warrants investigation.`,
      changePercent: Math.round(totalChange * 10) / 10,
      period: `last ${consecutiveIncreases} days`,
      shouldFlag,
    };
  }

  /**
   * Rule 5: Detect sustained small increases over many days (default: 10 days, 6% cumulative)
   */
  private detectSustainedIncrease(
    data: Array<{ date: string; value: number }>,
    metricType: "latency" | "page_load",
    thresholds: PerformanceVarianceThresholds
  ): DetectedPattern | null {
    const daysToCheck = thresholds.sustainedIncreaseDays;
    if (data.length < daysToCheck) return null;

    // Count days with increases and calculate cumulative change
    let increaseDays = 0;
    const startValue = data[daysToCheck - 1]!.value;
    const endValue = data[0]!.value;

    for (let i = 0; i < daysToCheck - 1; i++) {
      if (data[i]!.value > data[i + 1]!.value) {
        increaseDays++;
      }
    }

    const cumulativeChange = ((endValue - startValue) / startValue) * 100;

    // Flag if majority of days show increase AND cumulative change meets threshold
    const shouldFlag = increaseDays >= Math.floor(daysToCheck * 0.6) &&
                       cumulativeChange >= thresholds.sustainedIncreaseMinPercent;

    if (!shouldFlag) return null;

    return {
      type: "sustained_increase",
      severity: cumulativeChange > 15 ? "high" : "medium",
      metricType,
      description: `${metricType === "latency" ? "Latency" : "Page load"} shows sustained upward trend: ${increaseDays} of ${daysToCheck} days with increases, cumulative +${cumulativeChange.toFixed(1)}% (${Math.round(startValue)}ms → ${Math.round(endValue)}ms). This slow creep pattern can compound over time.`,
      changePercent: Math.round(cumulativeChange * 10) / 10,
      period: `last ${daysToCheck} days`,
      shouldFlag,
    };
  }

  /**
   * Detect TOP 3 weekly latency/page_load spikes for detailed week-by-week analysis
   * Returns the 3 weeks with the highest variance/spikes
   */
  detectTop3WeeklySpikes(
    dataFrame: PerformanceDataFrame,
    metricType: "latency" | "page_load" = "latency"
  ): Array<{
    weekNumber: number;
    weekRange: string;
    avgValue: number;
    peakValue: number;
    changeFromPrevWeek: number;
    severity: "critical" | "high" | "medium" | "info";
  }> {
    const { daily_metrics } = dataFrame;

    // Get the appropriate metric values
    const data = daily_metrics
      .map(d => ({
        date: d.date,
        value: metricType === "latency" ? d.avg_latency_ms : d.avg_page_load_ms
      }))
      .filter(d => d.value !== null && d.value > 0)
      .sort((a, b) => b.date.localeCompare(a.date)) as Array<{ date: string; value: number }>;

    if (data.length < 7) return [];

    // Calculate weekly averages and find spikes
    const weeks: Array<{
      weekNumber: number;
      weekRange: string;
      avgValue: number;
      peakValue: number;
      changeFromPrevWeek: number;
      days: Array<{ date: string; value: number }>;
    }> = [];

    // Group data into weeks (7-day chunks)
    const numWeeks = Math.min(Math.floor(data.length / 7), 8); // Max 8 weeks

    for (let w = 0; w < numWeeks; w++) {
      const weekData = data.slice(w * 7, (w + 1) * 7);
      if (weekData.length < 7) continue;

      const avgValue = weekData.reduce((sum, d) => sum + d.value, 0) / weekData.length;
      const peakValue = Math.max(...weekData.map(d => d.value));
      const weekRange = `${weekData[weekData.length - 1]!.date} to ${weekData[0]!.date}`;

      // Log detailed daily values for debugging
      console.log(`[WeeklySpikes] Week ${w + 1} (${weekRange}): Daily values = [${weekData.map(d => `${d.date}:${d.value.toFixed(1)}ms`).join(', ')}]`);
      console.log(`[WeeklySpikes] Week ${w + 1}: Avg=${avgValue.toFixed(2)}ms, Peak=${peakValue.toFixed(2)}ms`);

      weeks.push({
        weekNumber: w + 1,
        weekRange,
        avgValue: Math.round(avgValue * 100) / 100,
        peakValue: Math.round(peakValue * 100) / 100,
        changeFromPrevWeek: 0, // Will calculate after
        days: weekData,
      });
    }

    // Calculate week-over-week changes
    for (let i = 0; i < weeks.length - 1; i++) {
      const currentWeek = weeks[i]!;
      const prevWeek = weeks[i + 1]!;
      currentWeek.changeFromPrevWeek = prevWeek.avgValue > 0
        ? Math.round(((currentWeek.avgValue - prevWeek.avgValue) / prevWeek.avgValue) * 100 * 10) / 10
        : 0;
    }

    // Sort by absolute change to find top 3 spikes
    const sortedBySpike = [...weeks]
      .filter(w => w.changeFromPrevWeek !== 0)
      .sort((a, b) => Math.abs(b.changeFromPrevWeek) - Math.abs(a.changeFromPrevWeek));

    // Return top 3 with severity
    return sortedBySpike.slice(0, 3).map(w => ({
      weekNumber: w.weekNumber,
      weekRange: w.weekRange,
      avgValue: w.avgValue,
      peakValue: w.peakValue,
      changeFromPrevWeek: w.changeFromPrevWeek,
      severity: Math.abs(w.changeFromPrevWeek) > 30 ? "critical" as const :
                Math.abs(w.changeFromPrevWeek) > 20 ? "high" as const :
                Math.abs(w.changeFromPrevWeek) > 10 ? "medium" as const : "info" as const,
    }));
  }

  /**
   * Detect TOP 3 daily spikes across all historical data
   * Returns days with the highest day-over-day % change
   */
  detectTop3DailySpikes(
    dataFrame: PerformanceDataFrame,
    metricType: "latency" | "page_load" = "latency",
    minChangePercent: number = 15  // Minimum % change to be considered a spike
  ): Array<{
    date: string;
    prevDate: string;
    value: number;
    prevValue: number;
    changePercent: number;
    severity: "critical" | "high" | "medium" | "info";
  }> {
    const { daily_metrics } = dataFrame;

    // Get the appropriate metric values
    const data = daily_metrics
      .map(d => ({
        date: d.date,
        value: metricType === "latency" ? d.avg_latency_ms : d.avg_page_load_ms
      }))
      .filter(d => d.value !== null && d.value > 0)
      .sort((a, b) => b.date.localeCompare(a.date)) as Array<{ date: string; value: number }>;

    if (data.length < 2) return [];

    // Calculate day-over-day changes for all days
    const dailyChanges: Array<{
      date: string;
      prevDate: string;
      value: number;
      prevValue: number;
      changePercent: number;
    }> = [];

    for (let i = 0; i < data.length - 1; i++) {
      const current = data[i]!;
      const prev = data[i + 1]!;
      const changePercent = ((current.value - prev.value) / prev.value) * 100;

      // Only include significant changes
      if (Math.abs(changePercent) >= minChangePercent) {
        dailyChanges.push({
          date: current.date,
          prevDate: prev.date,
          value: Math.round(current.value * 100) / 100,
          prevValue: Math.round(prev.value * 100) / 100,
          changePercent: Math.round(changePercent * 10) / 10,
        });
      }
    }

    // Sort by absolute change and take top 3
    const sortedByChange = dailyChanges
      .sort((a, b) => Math.abs(b.changePercent) - Math.abs(a.changePercent))
      .slice(0, 3);

    // Log for debugging
    console.log(`[DailySpikes] Found ${dailyChanges.length} daily spikes >= ${minChangePercent}%, top 3:`,
      sortedByChange.map(s => `${s.prevDate}→${s.date}: ${s.changePercent > 0 ? '+' : ''}${s.changePercent}%`).join(', '));

    return sortedByChange.map(s => ({
      ...s,
      severity: Math.abs(s.changePercent) > 50 ? "critical" as const :
                Math.abs(s.changePercent) > 30 ? "high" as const :
                Math.abs(s.changePercent) > 20 ? "medium" as const : "info" as const,
    }));
  }

  /**
   * Detect TOP 3 historical cumulative changes across all 7-day windows
   * This finds periods where latency/page_load drifted significantly over 7 days
   * (not just the most recent week, but ALL historical 7-day windows)
   */
  detectTop3HistoricalCumulativeChanges(
    dataFrame: PerformanceDataFrame,
    metricType: "latency" | "page_load" = "latency",
    minChangePercent: number = 10  // Minimum % change to be considered significant drift
  ): Array<{
    startDate: string;
    endDate: string;
    startValue: number;
    endValue: number;
    changePercent: number;
    severity: "critical" | "high" | "medium" | "info";
  }> {
    const { daily_metrics } = dataFrame;

    // Get the appropriate metric values
    const data = daily_metrics
      .map(d => ({
        date: d.date,
        value: metricType === "latency" ? d.avg_latency_ms : d.avg_page_load_ms
      }))
      .filter(d => d.value !== null && d.value > 0)
      .sort((a, b) => b.date.localeCompare(a.date)) as Array<{ date: string; value: number }>;

    if (data.length < 7) return [];

    // Calculate cumulative changes for each 7-day window
    const cumulativeChanges: Array<{
      startDate: string;
      endDate: string;
      startValue: number;
      endValue: number;
      changePercent: number;
    }> = [];

    // Slide through all possible 7-day windows (step by 7 days to avoid overlap)
    const numWindows = Math.floor(data.length / 7);

    for (let w = 0; w < numWindows; w++) {
      const windowStart = w * 7;
      const windowEnd = windowStart + 6;

      if (windowEnd >= data.length) break;

      const endDay = data[windowStart]!;   // Most recent day in window
      const startDay = data[windowEnd]!;   // Oldest day in window

      const changePercent = ((endDay.value - startDay.value) / startDay.value) * 100;

      // Only include significant changes
      if (Math.abs(changePercent) >= minChangePercent) {
        cumulativeChanges.push({
          startDate: startDay.date,
          endDate: endDay.date,
          startValue: Math.round(startDay.value * 100) / 100,
          endValue: Math.round(endDay.value * 100) / 100,
          changePercent: Math.round(changePercent * 10) / 10,
        });
      }
    }

    // Sort by absolute change and take top 3
    const sortedByChange = cumulativeChanges
      .sort((a, b) => Math.abs(b.changePercent) - Math.abs(a.changePercent))
      .slice(0, 3);

    // Log for debugging
    console.log(`[HistoricalCumulative] Found ${cumulativeChanges.length} 7-day windows with >= ${minChangePercent}% drift, top 3:`,
      sortedByChange.map(s => `${s.startDate}→${s.endDate}: ${s.changePercent > 0 ? '+' : ''}${s.changePercent}%`).join(', '));

    return sortedByChange.map(s => ({
      ...s,
      severity: Math.abs(s.changePercent) > 30 ? "critical" as const :
                Math.abs(s.changePercent) > 20 ? "high" as const :
                Math.abs(s.changePercent) > 15 ? "medium" as const : "info" as const,
    }));
  }

  /**
   * Get intent-specific instructions for the LLM prompt based on question type
   * This tailors the insights to answer the user's specific question
   */
  private getPerformanceIntentInstructions(
    intent: PerformanceQuestionIntent,
    df: PerformanceDataFrame
  ): string {
    switch (intent) {
      case "latency":
        return `
## FOCUS: LATENCY / RESPONSE TIME (User asked about backend latency)
Generate 3 insights focused on:
1. Current latency status: ${df.avg_latency_last_7_days}ms avg
2. Latency trend: ${df.latency_trend} (${df.latency_change_percent}% change)
3. Backend performance recommendations

Key data points to emphasize:
- 7-day avg: ${df.avg_latency_last_7_days}ms, 30-day avg: ${df.avg_latency_last_30_days}ms
- Range: ${df.min_latency_ms}ms - ${df.max_latency_ms}ms
- Week-over-week: ${df.week_over_week_latency_change}%
`;

      case "page_load":
        return `
## FOCUS: PAGE LOAD / FRONTEND PERFORMANCE (User asked about page load times)
Generate 3 insights focused on:
1. Current page load: ${df.avg_page_load_last_7_days}ms avg
2. Frontend performance trend: ${df.page_load_trend}
3. User experience impact and optimization recommendations

Key data points to emphasize:
- 7-day avg: ${df.avg_page_load_last_7_days}ms, 30-day avg: ${df.avg_page_load_last_30_days}ms
- Page load health score: ${df.page_load_health_score}/100
- Anomaly days: ${df.page_load_anomaly_days}
`;

      case "trends":
        return `
## FOCUS: PERFORMANCE TRENDS (User asked about trends over time)
Generate 3 insights focused on:
1. Is performance improving or degrading?
2. Week-over-week comparison
3. Historical pattern analysis

Key data points to emphasize:
- Latency trend: ${df.latency_trend} (${df.latency_change_percent}%)
- Page load trend: ${df.page_load_trend} (${df.page_load_change_percent}%)
- Week-over-week latency: ${df.week_over_week_latency_change}%
- Week-over-week page load: ${df.week_over_week_page_load_change}%
- 7-day vs 30-day comparison
`;

      case "anomalies":
        return `
## FOCUS: ANOMALIES & SPIKES (User asked about performance spikes/incidents)
Generate 3 insights focused on:
1. Number of anomaly days detected
2. Spike patterns and causes
3. Recommendations to prevent future spikes

Key data points to emphasize:
- Latency anomaly days: ${df.latency_anomaly_days} (>2x average)
- Page load anomaly days: ${df.page_load_anomaly_days}
- Max latency observed: ${df.max_latency_ms}ms
- Max page load observed: ${df.max_page_load_ms}ms
`;

      case "health":
        return `
## FOCUS: HEALTH SCORES (User asked about overall health status)
Generate 3 insights focused on:
1. Overall health score breakdown
2. Which metrics are dragging down the score
3. Actions to improve health score

Key data points to emphasize:
- Overall health: ${df.overall_health_score}/100
- Latency health: ${df.latency_health_score}/100
- Page load health: ${df.page_load_health_score}/100
- Status: ${df.status}
`;

      case "comparison":
        return `
## FOCUS: COMPARISON ANALYSIS (User asked about comparing metrics)
Generate 3 insights focused on:
1. Current vs previous period comparison
2. Latency vs page load comparison
3. 7-day vs 30-day averages

Key data points to emphasize:
- Latest: ${df.latest_avg_latency_ms}ms latency, ${df.latest_page_load_ms}ms page load
- Previous: ${df.previous_avg_latency_ms}ms latency, ${df.previous_page_load_ms}ms page load
- Change: ${df.latency_change_ms}ms latency, ${df.page_load_change_ms}ms page load
`;

      case "critical":
        return `
## FOCUS: CRITICAL ISSUES (User asked about problems/critical issues)
Generate 3 insights focused on:
1. Any critical performance issues (status=${df.status})
2. Metrics exceeding thresholds
3. Urgent action items

Key data points to emphasize:
- Status: ${df.status} - ${df.status_explanation}
- Health score: ${df.overall_health_score}/100
- Max latency observed: ${df.max_latency_ms}ms
- Anomaly days: ${df.latency_anomaly_days + df.page_load_anomaly_days} total
`;

      case "improvement":
        return `
## FOCUS: IMPROVEMENT RECOMMENDATIONS (User asked what to optimize)
Generate 3 insights focused on:
1. Top areas for improvement
2. Quick wins for performance optimization
3. Long-term optimization strategy

Key data points to emphasize:
- Weakest metric: ${df.latency_health_score < df.page_load_health_score ? 'Latency' : 'Page Load'}
- Current scores: Latency=${df.latency_health_score}/100, PageLoad=${df.page_load_health_score}/100
- Trend direction: Latency ${df.latency_trend}, Page Load ${df.page_load_trend}
`;

      default:
        return `
## FOCUS: GENERAL OVERVIEW
Generate 3 balanced insights covering:
1. Current performance status
2. Trends and patterns
3. Actionable recommendations
`;
    }
  }

  /**
   * Build contextual user prompt based on available data and detected patterns
   */
  private buildContextualUserPrompt(
    dataFrame: PerformanceDataFrame,
    userQuestionSection: string,
    insightFocusInstructions: string,
    detectedPatterns: DetectedPattern[] = [],
    thresholds: PerformanceVarianceThresholds = DEFAULT_VARIANCE_THRESHOLDS
  ): string {
    const { data_type, has_latency_data, has_page_load_data } = dataFrame;

    // Build latency section only if data is available
    const latencyCurrentSection = has_latency_data ? `
- Avg Latency: ${dataFrame.latest_avg_latency_ms !== null ? dataFrame.latest_avg_latency_ms + "ms" : "N/A"} ${dataFrame.latest_avg_latency_ms !== null && dataFrame.latest_avg_latency_ms > 2500 ? "⚠️ HIGH" : ""}` : "";

    const pageLoadCurrentSection = has_page_load_data ? `
- Page Load: ${dataFrame.latest_page_load_ms !== null ? dataFrame.latest_page_load_ms + "ms" : "N/A"} ${dataFrame.latest_page_load_ms !== null && dataFrame.latest_page_load_ms > 3000 ? "⚠️ SLOW" : ""}` : "";

    const latencyTrendSection = has_latency_data ? `
- Latency Trend: ${dataFrame.latency_trend.toUpperCase()} (${dataFrame.latency_change_percent > 0 ? "+" : ""}${dataFrame.latency_change_percent}%) ${dataFrame.latency_trend === "up" ? "⚠️ DEGRADING" : dataFrame.latency_trend === "down" ? "✅ IMPROVING" : "STABLE"}
- Latency Change: ${dataFrame.latency_change_ms > 0 ? "+" : ""}${dataFrame.latency_change_ms}ms` : "";

    const pageLoadTrendSection = has_page_load_data ? `
- Page Load Trend: ${dataFrame.page_load_trend.toUpperCase()} (${dataFrame.page_load_change_percent > 0 ? "+" : ""}${dataFrame.page_load_change_percent}%)
- Page Load Change: ${dataFrame.page_load_change_ms > 0 ? "+" : ""}${dataFrame.page_load_change_ms}ms` : "";

    const latencyAggregatedSection = has_latency_data ? `
- Avg Latency (7 days): ${dataFrame.avg_latency_last_7_days}ms
- Avg Latency (30 days): ${dataFrame.avg_latency_last_30_days}ms` : "";

    const pageLoadAggregatedSection = has_page_load_data ? `
- Avg Page Load (7 days): ${dataFrame.avg_page_load_last_7_days}ms
- Avg Page Load (30 days): ${dataFrame.avg_page_load_last_30_days}ms` : "";

    const latencyRangeSection = has_latency_data ? `
- Latency Range: ${dataFrame.min_latency_ms}ms - ${dataFrame.max_latency_ms}ms` : "";

    const pageLoadRangeSection = has_page_load_data ? `
- Page Load Range: ${dataFrame.min_page_load_ms}ms - ${dataFrame.max_page_load_ms}ms` : "";

    const latencyHealthSection = has_latency_data ? `
- Latency Health Score: ${dataFrame.latency_health_score}/100 ${dataFrame.latency_health_score < 60 ? "⚠️ NEEDS ATTENTION" : ""}` : "";

    const pageLoadHealthSection = has_page_load_data ? `
- Page Load Health Score: ${dataFrame.page_load_health_score}/100` : "";

    // Overall health score logic - only include relevant metric
    const overallHealthScore = has_latency_data && has_page_load_data
      ? dataFrame.overall_health_score
      : has_latency_data ? dataFrame.latency_health_score : dataFrame.page_load_health_score;

    const latencyAnomalySection = has_latency_data ? `
- Latency Anomaly Days: ${dataFrame.latency_anomaly_days} days with >2x avg ${dataFrame.latency_anomaly_days > 5 ? "⚠️ FREQUENT SPIKES" : ""}
- Week-over-Week Latency: ${dataFrame.week_over_week_latency_change > 0 ? "+" : ""}${dataFrame.week_over_week_latency_change}% ${dataFrame.week_over_week_latency_change > 20 ? "⚠️ SIGNIFICANT INCREASE" : dataFrame.week_over_week_latency_change < -20 ? "✅ SIGNIFICANT IMPROVEMENT" : ""}` : "";

    const pageLoadAnomalySection = has_page_load_data ? `
- Page Load Anomaly Days: ${dataFrame.page_load_anomaly_days} days with >2x avg
- Week-over-Week Page Load: ${dataFrame.week_over_week_page_load_change > 0 ? "+" : ""}${dataFrame.week_over_week_page_load_change}%` : "";

    // Get TOP 3 WEEKLY SPIKES for detailed week-by-week analysis
    let top3WeeklySpikesSection = "";
    if (has_latency_data) {
      const latencySpikes = this.detectTop3WeeklySpikes(dataFrame, "latency");
      console.log(`[PerformanceAnalysisService] Detected ${latencySpikes.length} weekly latency spikes:`, JSON.stringify(latencySpikes));
      if (latencySpikes.length > 0) {
        const spikeDescriptions = latencySpikes.map((s, i) =>
          `${i + 1}. **(${s.weekRange})**: Avg=${s.avgValue}ms, Peak=${s.peakValue}ms, Change from previous week=${s.changeFromPrevWeek > 0 ? "+" : ""}${s.changeFromPrevWeek}% [${s.severity.toUpperCase()}]`
        ).join('\n');
        top3WeeklySpikesSection += `

## 📊 TOP 3 WEEKLY LATENCY SPIKES (MUST INCLUDE IN INSIGHTS)
These are the weeks with the most significant latency changes. Reference these specific date ranges in your insights (DO NOT use "Week 1", "Week 7" etc - use actual dates):
${spikeDescriptions}

**CRITICAL**: At least ONE insight MUST mention a specific date range from above (e.g., "During ${latencySpikes[0]?.weekRange}, latency spiked ${latencySpikes[0]?.changeFromPrevWeek}%..."). DO NOT say "Week 1" or "Week 7" - always use the full date range like "${latencySpikes[0]?.weekRange}"`;
      } else {
        // If no weekly spikes detected, show weekly summary instead
        top3WeeklySpikesSection += `

## 📊 WEEKLY SUMMARY
- Current week average latency: ${dataFrame.avg_latency_last_7_days}ms
- Week-over-week change: ${dataFrame.week_over_week_latency_change > 0 ? "+" : ""}${dataFrame.week_over_week_latency_change}%
- Data available for ${dataFrame.daily_metrics.length} days`;
      }
    }
    if (has_page_load_data) {
      const pageLoadSpikes = this.detectTop3WeeklySpikes(dataFrame, "page_load");
      console.log(`[PerformanceAnalysisService] Detected ${pageLoadSpikes.length} weekly page load spikes:`, JSON.stringify(pageLoadSpikes));
      if (pageLoadSpikes.length > 0) {
        const spikeDescriptions = pageLoadSpikes.map((s, i) =>
          `${i + 1}. **(${s.weekRange})**: Avg=${s.avgValue}ms, Peak=${s.peakValue}ms, Change from previous week=${s.changeFromPrevWeek > 0 ? "+" : ""}${s.changeFromPrevWeek}% [${s.severity.toUpperCase()}]`
        ).join('\n');
        top3WeeklySpikesSection += `

## 📊 TOP 3 WEEKLY PAGE LOAD SPIKES (MUST INCLUDE IN INSIGHTS)
These are the weeks with the most significant page load changes. Reference these specific date ranges (DO NOT use "Week 1", "Week 7" etc - use actual dates):
${spikeDescriptions}

**CRITICAL**: Use actual date ranges like "${pageLoadSpikes[0]?.weekRange}" in your insights, NOT "Week 1" or "Week 7"`;
      }
    }

    // Get TOP 3 DAILY SPIKES for sudden day-over-day changes
    let top3DailySpikesSection = "";
    if (has_latency_data) {
      const dailySpikes = this.detectTop3DailySpikes(dataFrame, "latency", 15);
      if (dailySpikes.length > 0) {
        const spikeDescriptions = dailySpikes.map((s, i) =>
          `${i + 1}. **${s.prevDate} → ${s.date}**: ${s.prevValue}ms → ${s.value}ms (${s.changePercent > 0 ? "+" : ""}${s.changePercent}%) [${s.severity.toUpperCase()}]`
        ).join('\n');
        top3DailySpikesSection += `

## ⚡ TOP 3 DAILY LATENCY SPIKES (SUDDEN DAY-OVER-DAY CHANGES)
These are individual days with the most significant sudden changes:
${spikeDescriptions}

Use these for Insight 2 if more dramatic than weekly patterns.`;
      }
    }
    if (has_page_load_data) {
      const dailySpikes = this.detectTop3DailySpikes(dataFrame, "page_load", 15);
      if (dailySpikes.length > 0) {
        const spikeDescriptions = dailySpikes.map((s, i) =>
          `${i + 1}. **${s.prevDate} → ${s.date}**: ${s.prevValue}ms → ${s.value}ms (${s.changePercent > 0 ? "+" : ""}${s.changePercent}%) [${s.severity.toUpperCase()}]`
        ).join('\n');
        top3DailySpikesSection += `

## ⚡ TOP 3 DAILY PAGE LOAD SPIKES (SUDDEN DAY-OVER-DAY CHANGES)
${spikeDescriptions}`;
      }
    }

    // Get TOP 3 HISTORICAL CUMULATIVE CHANGES (gradual drift across all 7-day windows)
    let top3HistoricalCumulativeSection = "";
    if (has_latency_data) {
      const cumulativeChanges = this.detectTop3HistoricalCumulativeChanges(dataFrame, "latency", 10);
      if (cumulativeChanges.length > 0) {
        const changeDescriptions = cumulativeChanges.map((c, i) =>
          `${i + 1}. **${c.startDate} → ${c.endDate}**: ${c.startValue}ms → ${c.endValue}ms (${c.changePercent > 0 ? "+" : ""}${c.changePercent}% over 7 days) [${c.severity.toUpperCase()}]`
        ).join('\n');
        top3HistoricalCumulativeSection += `

## 📈 TOP 3 HISTORICAL CUMULATIVE CHANGES (GRADUAL 7-DAY DRIFT)
These are 7-day periods with the most significant gradual drift (not sudden spikes):
${changeDescriptions}

Use these for Insight 2 or 3 to highlight periods of gradual performance degradation.`;
      }
    }
    if (has_page_load_data) {
      const cumulativeChanges = this.detectTop3HistoricalCumulativeChanges(dataFrame, "page_load", 10);
      if (cumulativeChanges.length > 0) {
        const changeDescriptions = cumulativeChanges.map((c, i) =>
          `${i + 1}. **${c.startDate} → ${c.endDate}**: ${c.startValue}ms → ${c.endValue}ms (${c.changePercent > 0 ? "+" : ""}${c.changePercent}% over 7 days) [${c.severity.toUpperCase()}]`
        ).join('\n');
        top3HistoricalCumulativeSection += `

## 📈 TOP 3 HISTORICAL PAGE LOAD CUMULATIVE CHANGES (GRADUAL 7-DAY DRIFT)
${changeDescriptions}`;
      }
    }

    // Historical trend based on available data
    const historicalTrend = dataFrame.daily_metrics.slice(0, 10).map((d) => {
      if (data_type === "latency_only") {
        return `- ${d.date}: Latency=${d.avg_latency_ms ?? "N/A"}ms`;
      } else if (data_type === "page_load_only") {
        return `- ${d.date}: PageLoad=${d.avg_page_load_ms ?? "N/A"}ms`;
      } else {
        return `- ${d.date}: Latency=${d.avg_latency_ms ?? "N/A"}ms, PageLoad=${d.avg_page_load_ms ?? "N/A"}ms`;
      }
    }).join('\n');

    // Analysis section based on available data
    let analysisSection = "";
    if (data_type === "latency_only") {
      analysisSection = `
## ANALYSIS REQUIRED (Backend/Service Focus)
Analyze these patterns:
1. **Performance Status**: ${dataFrame.status} with health score ${dataFrame.latency_health_score}/100
2. **Latency Health**: ${dataFrame.avg_latency_last_7_days}ms avg, trend=${dataFrame.latency_trend}
3. **Anomaly Pattern**: ${dataFrame.latency_anomaly_days} anomaly days detected
4. **Weekly Momentum**: Latency ${dataFrame.week_over_week_latency_change}%`;
    } else if (data_type === "page_load_only") {
      analysisSection = `
## ANALYSIS REQUIRED (Frontend/User Experience Focus)
Analyze these patterns:
1. **Performance Status**: ${dataFrame.status} with health score ${dataFrame.page_load_health_score}/100
2. **Page Load Health**: ${dataFrame.avg_page_load_last_7_days}ms avg, trend=${dataFrame.page_load_trend}
3. **Anomaly Pattern**: ${dataFrame.page_load_anomaly_days} anomaly days detected
4. **Weekly Momentum**: Page Load ${dataFrame.week_over_week_page_load_change}%`;
    } else {
      analysisSection = `
## CROSS-DIMENSIONAL ANALYSIS REQUIRED (Priority Order)
Analyze these cross-dimensional patterns:
1. **Performance Status**: ${dataFrame.status} with health score ${dataFrame.overall_health_score}
2. **Latency Health**: ${dataFrame.avg_latency_last_7_days}ms avg, trend=${dataFrame.latency_trend}
3. **Page Load Health**: ${dataFrame.avg_page_load_last_7_days}ms avg, trend=${dataFrame.page_load_trend}
4. **Anomaly Pattern**: ${dataFrame.latency_anomaly_days + dataFrame.page_load_anomaly_days} total anomaly days
5. **Weekly Momentum**: Latency ${dataFrame.week_over_week_latency_change}%, Page Load ${dataFrame.week_over_week_page_load_change}%`;
    }

    // Build detected patterns section - ONLY flagged significant patterns
    let detectedPatternsSection = "";
    if (detectedPatterns.length > 0) {
      const patternDescriptions = detectedPatterns.map((p, i) =>
        `${i + 1}. **[${p.severity.toUpperCase()}] ${p.type.replace(/_/g, " ").toUpperCase()}**: ${p.description}`
      ).join('\n');

      detectedPatternsSection = `

## ⚠️ DETECTED SIGNIFICANT PATTERNS (MUST ADDRESS IN INSIGHTS)
The following patterns exceed configured thresholds and MUST be included in your insights:
${patternDescriptions}

**Thresholds Used:**
- Single day spike: >${thresholds.singleDaySpikePercent}%
- Cumulative 7-day: >${thresholds.cumulativeWeeklyPercent}%
- Week-over-week: >${thresholds.weekOverWeekPercent}%
- Consecutive ${thresholds.consecutiveDaysCount} days: >${thresholds.consecutiveDaysMinPercent}% total
- Sustained ${thresholds.sustainedIncreaseDays} days: >${thresholds.sustainedIncreaseMinPercent}% cumulative

**IMPORTANT**: Do NOT report small day-to-day variances (e.g., 6% between yesterday and today) unless they are part of a larger pattern listed above. Focus ONLY on the significant patterns detected.`;
    } else {
      detectedPatternsSection = `

## ✅ NO SIGNIFICANT PATTERNS DETECTED
Performance is stable. No variance patterns exceed the configured thresholds:
- Single day spike threshold: ${thresholds.singleDaySpikePercent}%
- Cumulative 7-day threshold: ${thresholds.cumulativeWeeklyPercent}%
- Week-over-week threshold: ${thresholds.weekOverWeekPercent}%

**IMPORTANT**: Since no significant patterns were detected, focus insights on:
1. Overall health status and stability
2. Positive trends or maintaining good performance
3. Proactive recommendations for monitoring`;
    }

    return `
Analyze this performance data and provide EXACTLY 3 insights:

## DATA AVAILABILITY: ${data_type.toUpperCase()}
${data_type === "latency_only" ? "Only backend latency data is available. Focus exclusively on service/API performance." : ""}
${data_type === "page_load_only" ? "Only frontend page load data is available. Focus exclusively on user experience." : ""}
${data_type === "both" ? "Both backend latency and frontend page load data are available." : ""}
${userQuestionSection}
${insightFocusInstructions}

## CURRENT PERFORMANCE SUMMARY
- Application: ${dataFrame.application_name}
- Latest Date: ${dataFrame.latest_date}${latencyCurrentSection}${pageLoadCurrentSection}
- Status: ${dataFrame.status} - ${dataFrame.status_explanation}

## TREND ANALYSIS${latencyTrendSection}${pageLoadTrendSection}

## AGGREGATED METRICS${latencyAggregatedSection}${pageLoadAggregatedSection}

## PERFORMANCE RANGE${latencyRangeSection}${pageLoadRangeSection}

## HEALTH SCORES${latencyHealthSection}${pageLoadHealthSection}
- Overall Health Score: ${overallHealthScore}/100 ${overallHealthScore < 50 ? "⚠️ CRITICAL" : ""}

## ANOMALY & WEEKLY ANALYSIS${latencyAnomalySection}${pageLoadAnomalySection}
${top3WeeklySpikesSection}
${top3DailySpikesSection}
${top3HistoricalCumulativeSection}

## HISTORICAL TREND (Last 10 Days)
${historicalTrend}
${analysisSection}
${detectedPatternsSection}

## MANDATORY REQUIREMENTS FOR INSIGHTS:
1. **HISTORICAL ANOMALIES ONLY - CRITICAL**: ALL 3 insights MUST focus on historical data anomalies:
   - Insight 1: The MOST significant weekly spike (highest % change) - include date range, avg, peak values
   - Insight 2: A DIFFERENT type of pattern (e.g., daily spike, historical cumulative drift, or sustained increase) - NOT another weekly spike
   - Insight 3: Either a significant improvement period OR an actionable recommendation based on the anomalies found
   DO NOT create multiple insights about similar weekly spikes. Each insight must cover a DIFFERENT pattern type.

   **PATTERN TYPES AVAILABLE**:
   - Weekly spikes (week-over-week % change)
   - Daily spikes (sudden day-over-day % change)
   - Historical cumulative drift (gradual 7-day drift periods)
   - Improvement periods (negative % change = performance got better)

2. **DATE RANGES REQUIRED**: EVERY insight MUST include specific date ranges. NEVER say "Week 1" or "Week 7" - always use actual dates like "2025-11-12 to 2025-11-18".

3. **NO CURRENT STATUS**: Do NOT report current status or "last 7 days is healthy". Focus ONLY on historical spikes, anomalies, and patterns worth investigating.

4. **ONLY USE EXACT VALUES FROM DATA**: NEVER make up or estimate values. Use the exact Avg and Peak values provided.

5. **NO P95 REFERENCES**: Do not mention P95 latency. Only use "average latency" or "avg latency" terminology.

6. **VERIFY TREND DIRECTION**: If changeFromPrevWeek is NEGATIVE (e.g., -12%), that means IMPROVEMENT (decrease), not degradation.

Return EXACTLY 3 DIVERSE insights about historical anomalies as a JSON array, focusing ONLY on the available metrics (${data_type}):`;
  }

  /**
   * Generate TOP 3 INSIGHTS for UI display
   * Now supports DYNAMIC insights based on user question!
   * ✅ FIX CRITICAL-3: Added timeout protection to prevent infinite hangs
   * ✅ Now contextual based on available data (latency only, page load only, or both)
   * ✅ NEW: Uses pattern detection to focus on meaningful patterns, not day-to-day noise
   */
  async generateTop3Insights(
    dataFrame: PerformanceDataFrame,
    modelName: SupportedModel = "gemini-2.5-flash",
    userQuestion?: string,
    timeoutMs: number = 25000,  // Reduced to fit within gateway 60s budget
    thresholds: PerformanceVarianceThresholds = DEFAULT_VARIANCE_THRESHOLDS  // ✅ Configurable thresholds
  ): Promise<Top3InsightsResult> {
    const questionIntent = userQuestion ? classifyPerformanceQuestionIntent(userQuestion) : 'general';
    console.log(`[PerformanceAnalysisService] Generating DYNAMIC top 3 insights with model: ${modelName} (timeout: ${timeoutMs}ms)`);
    console.log(`[PerformanceAnalysisService] User question: "${userQuestion || 'none'}" → Intent: ${questionIntent}`);
    console.log(`[PerformanceAnalysisService] Data type: ${dataFrame.data_type} (latency: ${dataFrame.has_latency_data}, pageLoad: ${dataFrame.has_page_load_data})`);

    // ✅ NEW: Detect meaningful patterns based on configurable thresholds
    const detectedPatterns = this.detectPerformancePatterns(dataFrame, thresholds);
    const flaggedPatterns = detectedPatterns.filter(p => p.shouldFlag);
    console.log(`[PerformanceAnalysisService] Detected ${flaggedPatterns.length} significant patterns out of ${detectedPatterns.length} total`);

    // Build user question section if provided
    let userQuestionSection = '';
    let insightFocusInstructions = '';

    if (userQuestion) {
      userQuestionSection = `
## USER'S CURRENT QUESTION
"${userQuestion}"

IMPORTANT: Generate insights that DIRECTLY answer this question. The insights should be tailored to what the user is asking about.
`;

      // Build intent-specific instructions
      insightFocusInstructions = this.getPerformanceIntentInstructions(questionIntent, dataFrame);
    }

    // Build contextual user prompt based on available data AND detected patterns
    const userPrompt = this.buildContextualUserPrompt(dataFrame, userQuestionSection, insightFocusInstructions, flaggedPatterns, thresholds);

    // Get contextual system prompt based on data availability
    const systemPrompt = getContextualSystemPrompt(dataFrame.data_type);

    try {
      const model = getModelForAgent(modelName);

      // ✅ FIX CRITICAL-3: Wrap LLM call with timeout protection
      const text = await withTimeout(
        async (signal: AbortSignal) => {
          const { text } = await generateText({
            model,
            system: systemPrompt,
            prompt: userPrompt,
            abortSignal: signal,  // ✅ Pass abort signal for timeout
          });
          return text;
        },
        { timeoutMs, operationName: "PerformanceTop3Insights" }
      );

      console.log(`[PerformanceAnalysisService] Top 3 insights generated`);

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
                  // Generate labels if not provided by LLM (use "Current" + "Week +N" for performance)
                  const dataLength = Math.max(currentData.length, projectedData.length);
                  const labels = ["Current"];
                  for (let i = 1; i < dataLength; i++) {
                    labels.push(`Week +${i}`);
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
            console.log(`[PerformanceAnalysisService] Mixed ${validRecommendations.length} valid LLM recs with ${fallbackRecs.length} fallback recs`);
          } else {
            // All recommendations are invalid, use fallback
            finalRecommendations = this.generateDefaultRecommendations(dataFrame, item);
            console.log(`[PerformanceAnalysisService] Using fallback recommendations (LLM returned empty scenarios)`);
          }

          return {
            id: index + 1,
            title: item.title || `Insight ${index + 1}`,
            description: item.description || "No description available",
            severity: item.severity || "info",
            icon: item.icon || "speed",
            recommendations: finalRecommendations,
          };
        });

        const totalRecs = insights.reduce((sum, i) => sum + (i.recommendations?.length || 0), 0);
        console.log(`[PerformanceAnalysisService] ✓ Generated ${insights.length} insights with ${totalRecs} recommendations`);

        return {
          insights,
          generatedAt: new Date().toISOString(),
          model: modelName,
        };
      }

      // Fallback if parsing fails
      console.warn(`[PerformanceAnalysisService] Failed to parse LLM response, using fallback`);
      return this.generateFallbackInsights(dataFrame);

    } catch (error: any) {
      // ✅ FIX CRITICAL-3: Handle timeout specifically
      if (error instanceof TimeoutError) {
        console.error(`[PerformanceAnalysisService] LLM call timed out after ${timeoutMs}ms`);
        return this.generateFallbackInsights(dataFrame);
      }

      console.error(`[PerformanceAnalysisService] Top 3 insights generation failed:`, error.message);
      return this.generateFallbackInsights(dataFrame);
    }
  }

  /**
   * Generate default recommendations when LLM doesn't provide them or returns empty scenarios
   * Creates data-driven recommendations based on the insight type and performance metrics
   */
  private generateDefaultRecommendations(
    dataFrame: PerformanceDataFrame,
    insight: { title?: string; severity?: string; description?: string }
  ): InsightRecommendation[] {
    const recommendations: InsightRecommendation[] = [];
    const title = insight.title?.toLowerCase() || "";
    const severity = insight.severity || "medium";
    const { data_type, has_latency_data, has_page_load_data } = dataFrame;

    // Helper to generate projection data with labels
    const generateProjection = (
      current: number,
      targetReduction: number,
      weeks: number
    ): { labels: string[]; current: number[]; projected: number[] } => {
      const labels: string[] = [];
      const currentTrend: number[] = [];
      const projectedTrend: number[] = [];
      const reductionPerWeek = targetReduction / weeks;

      // First point is current (baseline)
      labels.push("Current");
      currentTrend.push(Math.round(current));
      projectedTrend.push(Math.round(current));

      // Future weeks
      for (let i = 1; i <= weeks; i++) {
        labels.push(`Week +${i}`);
        currentTrend.push(Math.round(current * (1 + 0.02 * i))); // Slight degradation trend
        projectedTrend.push(Math.round(Math.max(current - reductionPerWeek * i, current * 0.4)));
      }
      return { labels, current: currentTrend, projected: projectedTrend };
    };

    // Latency-focused recommendations
    if (has_latency_data && (title.includes("latency") || title.includes("backend") || title.includes("response") || data_type === "latency_only")) {
      const currentLatency = dataFrame.avg_latency_last_7_days;
      const targetLatency = Math.round(currentLatency * 0.5);
      const p95Latency = dataFrame.p95_latency_ms;

      recommendations.push({
        title: "Optimize Database Queries",
        impact: "HIGH",
        details: `Analyze and optimize slow database queries contributing to ${currentLatency}ms latency. Focus on N+1 queries, missing indexes, and query caching. Target 40-50% latency reduction.`,
        metrics: [
          { label: "Current Latency", value: `${currentLatency}ms` },
          { label: "Target Latency", value: `${targetLatency}ms` },
          { label: "P95 Latency", value: `${p95Latency}ms` },
        ],
        scenario: {
          title: "Database Optimization Impact",
          timeline: "Next 4 Weeks",
          current: {
            "Latency": `${currentLatency}ms`,
            "P95": `${p95Latency}ms`,
            "Health Score": `${dataFrame.latency_health_score}/100`,
            "Anomaly Days": `${dataFrame.latency_anomaly_days}`,
          },
          projected: {
            "Latency": `${targetLatency}ms`,
            "P95": `${Math.round(p95Latency * 0.6)}ms`,
            "Health Score": `${Math.min(dataFrame.latency_health_score + 25, 95)}/100`,
            "Anomaly Days": `${Math.max(dataFrame.latency_anomaly_days - 3, 0)}`,
          },
          projectionData: generateProjection(currentLatency, currentLatency - targetLatency, 4),
          investment: [
            { label: "Query Analysis", value: "1 week" },
            { label: "Index Optimization", value: "2-3 days" },
            { label: "Query Caching", value: "3-4 days" },
            { label: "Testing", value: "2-3 days" },
          ],
          improvements: [
            { label: "Latency Reduction", value: `-${currentLatency - targetLatency}ms` },
            { label: "P95 Improvement", value: `-${Math.round(p95Latency * 0.4)}ms` },
            { label: "Anomaly Reduction", value: `-${Math.min(3, dataFrame.latency_anomaly_days)} days` },
            { label: "Health Score", value: `+${Math.min(25, 95 - dataFrame.latency_health_score)} pts` },
          ],
          businessImpact: {
            roi: "180%",
            savings: "Reduced infrastructure costs",
            benefit: "Faster API response times",
            metric: "Avg Latency",
            metricValue: `<${targetLatency}ms`,
          },
        },
      });

      recommendations.push({
        title: "Implement Response Caching",
        impact: "MEDIUM",
        details: `Add caching layer for frequently accessed endpoints. With P95 at ${p95Latency}ms, caching can reduce repeated query overhead by 60-70% for cacheable responses.`,
        metrics: [
          { label: "P95 Latency", value: `${p95Latency}ms` },
          { label: "Target P95", value: `${Math.round(p95Latency * 0.5)}ms` },
          { label: "Cache Hit Target", value: "70-80%" },
        ],
        scenario: {
          title: "Caching Implementation",
          timeline: "Next 3 Weeks",
          current: {
            "P95": `${p95Latency}ms`,
            "Cache Hit": "0%",
            "Health Score": `${dataFrame.latency_health_score}/100`,
            "Response Time": `${currentLatency}ms`,
          },
          projected: {
            "P95": `${Math.round(p95Latency * 0.5)}ms`,
            "Cache Hit": "75%",
            "Health Score": `${Math.min(dataFrame.latency_health_score + 15, 90)}/100`,
            "Response Time": `${Math.round(currentLatency * 0.6)}ms`,
          },
          projectionData: generateProjection(p95Latency, p95Latency * 0.5, 3),
          investment: [
            { label: "Cache Setup", value: "2-3 days" },
            { label: "Integration", value: "3-4 days" },
            { label: "Cache Strategy", value: "2 days" },
            { label: "Monitoring", value: "1 day" },
          ],
          improvements: [
            { label: "P95 Reduction", value: `-${Math.round(p95Latency * 0.5)}ms` },
            { label: "Cache Efficiency", value: "75% hit rate" },
            { label: "Server Load", value: "-40%" },
            { label: "Cost Savings", value: "20-30%" },
          ],
          businessImpact: {
            roi: "150%",
            savings: "Reduced compute costs",
            benefit: "Consistent response times",
            metric: "P95 Latency",
            metricValue: `<${Math.round(p95Latency * 0.5)}ms`,
          },
        },
      });
    }

    // Page load focused recommendations
    if (has_page_load_data && (title.includes("page") || title.includes("frontend") || title.includes("load") || data_type === "page_load_only")) {
      const currentPageLoad = dataFrame.avg_page_load_last_7_days;
      const targetPageLoad = Math.round(currentPageLoad * 0.5);
      const p95PageLoad = dataFrame.p95_page_load_ms;

      recommendations.push({
        title: "Optimize Frontend Bundle",
        impact: "HIGH",
        details: `Reduce JavaScript bundle size and implement code splitting. Current page load ${currentPageLoad}ms can be improved by 40-50% through bundle optimization and lazy loading.`,
        metrics: [
          { label: "Current Page Load", value: `${currentPageLoad}ms` },
          { label: "Target Page Load", value: `${targetPageLoad}ms` },
          { label: "P95 Page Load", value: `${p95PageLoad}ms` },
        ],
        scenario: {
          title: "Frontend Optimization Impact",
          timeline: "Next 4 Weeks",
          current: {
            "Page Load": `${currentPageLoad}ms`,
            "P95": `${p95PageLoad}ms`,
            "Health Score": `${dataFrame.page_load_health_score}/100`,
            "Anomaly Days": `${dataFrame.page_load_anomaly_days}`,
          },
          projected: {
            "Page Load": `${targetPageLoad}ms`,
            "P95": `${Math.round(p95PageLoad * 0.6)}ms`,
            "Health Score": `${Math.min(dataFrame.page_load_health_score + 25, 95)}/100`,
            "Anomaly Days": `${Math.max(dataFrame.page_load_anomaly_days - 2, 0)}`,
          },
          projectionData: generateProjection(currentPageLoad, currentPageLoad - targetPageLoad, 4),
          investment: [
            { label: "Bundle Analysis", value: "1-2 days" },
            { label: "Code Splitting", value: "3-4 days" },
            { label: "Lazy Loading", value: "2-3 days" },
            { label: "Testing", value: "2 days" },
          ],
          improvements: [
            { label: "Page Load Reduction", value: `-${currentPageLoad - targetPageLoad}ms` },
            { label: "Bundle Size", value: "-40%" },
            { label: "User Experience", value: "Improved" },
            { label: "Core Web Vitals", value: "Better scores" },
          ],
          businessImpact: {
            roi: "200%",
            savings: "Better user retention",
            benefit: "Improved conversion rates",
            metric: "Page Load",
            metricValue: `<${targetPageLoad}ms`,
          },
        },
      });

      recommendations.push({
        title: "Implement CDN and Asset Caching",
        impact: "MEDIUM",
        details: `Deploy static assets to CDN and configure browser caching. P95 page load at ${p95PageLoad}ms indicates asset delivery can be significantly improved with proper caching headers.`,
        metrics: [
          { label: "P95 Page Load", value: `${p95PageLoad}ms` },
          { label: "Target P95", value: `${Math.round(p95PageLoad * 0.5)}ms` },
          { label: "Cache Coverage", value: "95% static assets" },
        ],
        scenario: {
          title: "CDN Implementation",
          timeline: "Next 2 Weeks",
          current: {
            "P95": `${p95PageLoad}ms`,
            "CDN Coverage": "0%",
            "Cache Hit": "Low",
            "Global Latency": "Variable",
          },
          projected: {
            "P95": `${Math.round(p95PageLoad * 0.5)}ms`,
            "CDN Coverage": "100%",
            "Cache Hit": "90%+",
            "Global Latency": "Consistent",
          },
          projectionData: generateProjection(p95PageLoad, p95PageLoad * 0.5, 2),
          investment: [
            { label: "CDN Setup", value: "1-2 days" },
            { label: "Cache Headers", value: "1 day" },
            { label: "Asset Migration", value: "2 days" },
            { label: "Monitoring", value: "1 day" },
          ],
          improvements: [
            { label: "P95 Reduction", value: `-${Math.round(p95PageLoad * 0.5)}ms` },
            { label: "Global Coverage", value: "Worldwide" },
            { label: "Bandwidth Costs", value: "-30%" },
            { label: "Origin Load", value: "-60%" },
          ],
          businessImpact: {
            roi: "250%",
            savings: "Reduced bandwidth costs",
            benefit: "Global performance consistency",
            metric: "P95 Page Load",
            metricValue: `<${Math.round(p95PageLoad * 0.5)}ms`,
          },
        },
      });
    }

    // If no specific recommendations generated, add generic performance recommendations
    if (recommendations.length === 0) {
      const healthScore = dataFrame.overall_health_score;
      recommendations.push({
        title: "Implement Performance Monitoring",
        impact: "MEDIUM",
        details: `Set up comprehensive APM monitoring to track performance metrics. Current health score ${healthScore}/100 needs better observability to identify optimization opportunities.`,
        metrics: [
          { label: "Health Score", value: `${healthScore}/100` },
          { label: "Target Score", value: `${Math.min(healthScore + 20, 95)}/100` },
          { label: "Coverage", value: "Full stack" },
        ],
        scenario: {
          title: "APM Implementation",
          timeline: "Next 3 Weeks",
          current: {
            "Health Score": `${healthScore}/100`,
            "Monitoring": "Basic",
            "Alert Coverage": "Limited",
            "Visibility": "Partial",
          },
          projected: {
            "Health Score": `${Math.min(healthScore + 20, 95)}/100`,
            "Monitoring": "Comprehensive",
            "Alert Coverage": "Full",
            "Visibility": "Complete",
          },
          projectionData: generateProjection(healthScore, -(Math.min(20, 95 - healthScore)), 3),
          investment: [
            { label: "APM Setup", value: "2-3 days" },
            { label: "Instrumentation", value: "3-4 days" },
            { label: "Dashboard Setup", value: "2 days" },
            { label: "Alert Config", value: "1-2 days" },
          ],
          improvements: [
            { label: "Health Score", value: `+${Math.min(20, 95 - healthScore)} pts` },
            { label: "MTTR", value: "-50%" },
            { label: "Issue Detection", value: "Proactive" },
            { label: "Optimization", value: "Data-driven" },
          ],
          businessImpact: {
            roi: "300%",
            savings: "Faster incident resolution",
            benefit: "Proactive performance management",
            metric: "Health Score",
            metricValue: `>${Math.min(healthScore + 20, 95)}/100`,
          },
        },
      });

      recommendations.push({
        title: "Conduct Performance Audit",
        impact: "HIGH",
        details: `Perform comprehensive performance audit to identify bottlenecks. Analyze current patterns across all metrics to create targeted optimization roadmap.`,
        metrics: [
          { label: "Anomaly Days", value: `${dataFrame.latency_anomaly_days + dataFrame.page_load_anomaly_days}` },
          { label: "Health Score", value: `${healthScore}/100` },
          { label: "Data Coverage", value: `${dataFrame.data_days} days` },
        ],
        scenario: {
          title: "Performance Audit Impact",
          timeline: "Next 4 Weeks",
          current: {
            "Health Score": `${healthScore}/100`,
            "Bottlenecks": "Unknown",
            "Optimization": "Reactive",
            "Baseline": "Not established",
          },
          projected: {
            "Health Score": `${Math.min(healthScore + 25, 95)}/100`,
            "Bottlenecks": "Identified",
            "Optimization": "Proactive",
            "Baseline": "Established",
          },
          projectionData: generateProjection(100 - healthScore, (100 - healthScore) * 0.4, 4),
          investment: [
            { label: "Audit Scope", value: "Full stack" },
            { label: "Analysis", value: "1 week" },
            { label: "Recommendations", value: "2-3 days" },
            { label: "Roadmap", value: "1-2 days" },
          ],
          improvements: [
            { label: "Health Score", value: `+${Math.min(25, 95 - healthScore)} pts` },
            { label: "Visibility", value: "Full observability" },
            { label: "Efficiency", value: "+30%" },
            { label: "Cost Optimization", value: "Identified" },
          ],
          businessImpact: {
            roi: "400%",
            savings: "Optimized resource usage",
            benefit: "Clear improvement roadmap",
            metric: "Health Score",
            metricValue: `>${Math.min(healthScore + 25, 95)}/100`,
          },
        },
      });
    }

    return recommendations.slice(0, 3);
  }

  /**
   * Generate fallback insights based on data when LLM fails
   * Now contextual based on available data (latency only, page load only, or both)
   * Includes recommendations for each insight
   */
  private generateFallbackInsights(dataFrame: PerformanceDataFrame): Top3InsightsResult {
    const { data_type, has_latency_data, has_page_load_data } = dataFrame;

    // Calculate contextual health score
    const relevantHealthScore = has_latency_data && has_page_load_data
      ? dataFrame.overall_health_score
      : has_latency_data ? dataFrame.latency_health_score : dataFrame.page_load_health_score;

    // Build base insights without recommendations first
    const baseInsights: Array<Omit<Top3Insight, 'recommendations'>> = [];

    // Insight 1: Overall Status or Critical Issue (contextual)
    if (dataFrame.status === "Red" || relevantHealthScore < 50) {
      if (data_type === "latency_only") {
        baseInsights.push({
          id: 1,
          title: `Critical: Health Score ${dataFrame.latency_health_score}/100`,
          description: `Backend performance is degraded with avg latency ${dataFrame.avg_latency_last_7_days}ms and P95 ${dataFrame.p95_latency_ms}ms. ${dataFrame.status_explanation}. Action: Investigate backend services and optimize slow queries.`,
          severity: "critical",
          icon: "warning",
        });
      } else if (data_type === "page_load_only") {
        baseInsights.push({
          id: 1,
          title: `Critical: Health Score ${dataFrame.page_load_health_score}/100`,
          description: `Frontend performance is degraded with avg page load ${dataFrame.avg_page_load_last_7_days}ms and P95 ${dataFrame.p95_page_load_ms}ms. Action: Optimize frontend assets, reduce bundle size, and improve caching.`,
          severity: "critical",
          icon: "warning",
        });
      } else {
        baseInsights.push({
          id: 1,
          title: `Critical: Health Score ${dataFrame.overall_health_score}/100`,
          description: `Performance is degraded with avg latency ${dataFrame.avg_latency_last_7_days}ms and P95 ${dataFrame.p95_latency_ms}ms. ${dataFrame.status_explanation}. Action: Investigate backend services and optimize slow queries.`,
          severity: "critical",
          icon: "warning",
        });
      }
    } else if (dataFrame.status === "Yellow") {
      if (data_type === "latency_only") {
        baseInsights.push({
          id: 1,
          title: `Warning: Elevated Latency ${Math.round(dataFrame.avg_latency_last_7_days)}ms`,
          description: `Backend performance approaching thresholds. Avg latency ${dataFrame.avg_latency_last_7_days}ms (P95: ${dataFrame.p95_latency_ms}ms). Health score: ${dataFrame.latency_health_score}/100. Action: Monitor closely and review recent deployments.`,
          severity: "high",
          icon: "clock",
        });
      } else if (data_type === "page_load_only") {
        baseInsights.push({
          id: 1,
          title: `Warning: Elevated Page Load ${Math.round(dataFrame.avg_page_load_last_7_days)}ms`,
          description: `Frontend performance approaching thresholds. Avg page load ${dataFrame.avg_page_load_last_7_days}ms (P95: ${dataFrame.p95_page_load_ms}ms). Health score: ${dataFrame.page_load_health_score}/100. Action: Review frontend assets and optimize.`,
          severity: "high",
          icon: "clock",
        });
      } else {
        baseInsights.push({
          id: 1,
          title: `Warning: Elevated Latency ${Math.round(dataFrame.avg_latency_last_7_days)}ms`,
          description: `Performance approaching thresholds. Avg latency ${dataFrame.avg_latency_last_7_days}ms (P95: ${dataFrame.p95_latency_ms}ms). Health score: ${dataFrame.overall_health_score}/100. Action: Monitor closely and review recent deployments.`,
          severity: "high",
          icon: "clock",
        });
      }
    } else {
      if (data_type === "latency_only") {
        baseInsights.push({
          id: 1,
          title: `Healthy: Score ${dataFrame.latency_health_score}/100`,
          description: `Backend performance is within acceptable range. Avg latency ${dataFrame.avg_latency_last_7_days}ms, P95 ${dataFrame.p95_latency_ms}ms. Continue monitoring for anomalies.`,
          severity: "info",
          icon: "shield",
        });
      } else if (data_type === "page_load_only") {
        baseInsights.push({
          id: 1,
          title: `Healthy: Score ${dataFrame.page_load_health_score}/100`,
          description: `Frontend performance is within acceptable range. Avg page load ${dataFrame.avg_page_load_last_7_days}ms, P95 ${dataFrame.p95_page_load_ms}ms. Continue monitoring for anomalies.`,
          severity: "info",
          icon: "shield",
        });
      } else {
        baseInsights.push({
          id: 1,
          title: `Healthy: Score ${dataFrame.overall_health_score}/100`,
          description: `Performance is within acceptable range. Avg latency ${dataFrame.avg_latency_last_7_days}ms, P95 ${dataFrame.p95_latency_ms}ms. Page load ${dataFrame.avg_page_load_last_7_days}ms avg. Continue monitoring for anomalies.`,
          severity: "info",
          icon: "shield",
        });
      }
    }

    // Insight 2: Trend Analysis (contextual)
    if (data_type === "latency_only" || data_type === "both") {
      // Latency trend insight
      if (dataFrame.latency_trend === "up" && dataFrame.latency_change_percent > 10) {
        baseInsights.push({
          id: 2,
          title: `Latency Increasing +${dataFrame.latency_change_percent}%`,
          description: `Response time degrading from ${dataFrame.previous_avg_latency_ms ?? "N/A"}ms to ${dataFrame.latest_avg_latency_ms ?? "N/A"}ms (+${dataFrame.latency_change_ms}ms). Week-over-week: ${dataFrame.week_over_week_latency_change > 0 ? "+" : ""}${dataFrame.week_over_week_latency_change}%. Action: Review recent code changes and scaling.`,
          severity: dataFrame.latency_change_percent > 25 ? "high" : "medium",
          icon: "trending",
        });
      } else if (dataFrame.latency_trend === "down" && dataFrame.latency_change_percent < -10) {
        baseInsights.push({
          id: 2,
          title: `Latency Improving ${dataFrame.latency_change_percent}%`,
          description: `Response time improved from ${dataFrame.previous_avg_latency_ms ?? "N/A"}ms to ${dataFrame.latest_avg_latency_ms ?? "N/A"}ms (${dataFrame.latency_change_ms}ms reduction). Week-over-week: ${dataFrame.week_over_week_latency_change}%. Keep monitoring to maintain gains.`,
          severity: "info",
          icon: "trending",
        });
      } else {
        baseInsights.push({
          id: 2,
          title: "Stable Backend Performance",
          description: `Latency stable at ${dataFrame.avg_latency_last_7_days}ms (${dataFrame.latency_change_percent > 0 ? "+" : ""}${dataFrame.latency_change_percent}% change). Range: ${dataFrame.min_latency_ms}ms - ${dataFrame.max_latency_ms}ms. No significant degradation detected.`,
          severity: "info",
          icon: "shield",
        });
      }
    } else if (data_type === "page_load_only") {
      // Page load trend insight
      if (dataFrame.page_load_trend === "up" && dataFrame.page_load_change_percent > 10) {
        baseInsights.push({
          id: 2,
          title: `Page Load Increasing +${dataFrame.page_load_change_percent}%`,
          description: `Page load time degrading from ${dataFrame.previous_page_load_ms ?? "N/A"}ms to ${dataFrame.latest_page_load_ms ?? "N/A"}ms (+${dataFrame.page_load_change_ms}ms). Week-over-week: ${dataFrame.week_over_week_page_load_change > 0 ? "+" : ""}${dataFrame.week_over_week_page_load_change}%. Action: Review frontend assets and optimize.`,
          severity: dataFrame.page_load_change_percent > 25 ? "high" : "medium",
          icon: "trending",
        });
      } else if (dataFrame.page_load_trend === "down" && dataFrame.page_load_change_percent < -10) {
        baseInsights.push({
          id: 2,
          title: `Page Load Improving ${dataFrame.page_load_change_percent}%`,
          description: `Page load improved from ${dataFrame.previous_page_load_ms ?? "N/A"}ms to ${dataFrame.latest_page_load_ms ?? "N/A"}ms (${dataFrame.page_load_change_ms}ms reduction). Week-over-week: ${dataFrame.week_over_week_page_load_change}%. Keep monitoring to maintain gains.`,
          severity: "info",
          icon: "trending",
        });
      } else {
        baseInsights.push({
          id: 2,
          title: "Stable Frontend Performance",
          description: `Page load stable at ${dataFrame.avg_page_load_last_7_days}ms (${dataFrame.page_load_change_percent > 0 ? "+" : ""}${dataFrame.page_load_change_percent}% change). Range: ${dataFrame.min_page_load_ms}ms - ${dataFrame.max_page_load_ms}ms. No significant degradation detected.`,
          severity: "info",
          icon: "shield",
        });
      }
    }

    // Insight 3: Anomalies (contextual)
    if (data_type === "latency_only") {
      if (dataFrame.latency_anomaly_days > 3) {
        baseInsights.push({
          id: 3,
          title: `${dataFrame.latency_anomaly_days} Days with Latency Spikes`,
          description: `Detected ${dataFrame.latency_anomaly_days} days with latency >2x average (${Math.round(dataFrame.avg_latency_last_30_days * 2)}ms threshold). Action: Investigate spike patterns and implement alerting.`,
          severity: dataFrame.latency_anomaly_days > 5 ? "high" : "medium",
          icon: "warning",
        });
      } else {
        baseInsights.push({
          id: 3,
          title: "Backend Performance Stable",
          description: `Only ${dataFrame.latency_anomaly_days} anomaly days detected. P95 latency at ${dataFrame.p95_latency_ms}ms. Health score: ${dataFrame.latency_health_score}/100. Continue monitoring for patterns.`,
          severity: "info",
          icon: "speed",
        });
      }
    } else if (data_type === "page_load_only") {
      if (dataFrame.page_load_anomaly_days > 3) {
        baseInsights.push({
          id: 3,
          title: `${dataFrame.page_load_anomaly_days} Days with Page Load Spikes`,
          description: `Detected ${dataFrame.page_load_anomaly_days} days with page load >2x average (${Math.round(dataFrame.avg_page_load_last_30_days * 2)}ms threshold). Action: Investigate frontend bottlenecks and optimize assets.`,
          severity: dataFrame.page_load_anomaly_days > 5 ? "high" : "medium",
          icon: "warning",
        });
      } else {
        baseInsights.push({
          id: 3,
          title: "Frontend Performance Stable",
          description: `Only ${dataFrame.page_load_anomaly_days} anomaly days detected. P95 page load at ${dataFrame.p95_page_load_ms}ms. Health score: ${dataFrame.page_load_health_score}/100. Continue monitoring for patterns.`,
          severity: "info",
          icon: "speed",
        });
      }
    } else {
      // Both metrics available
      if (dataFrame.latency_anomaly_days > 3) {
        baseInsights.push({
          id: 3,
          title: `${dataFrame.latency_anomaly_days} Days with Performance Spikes`,
          description: `Detected ${dataFrame.latency_anomaly_days} days with latency >2x average (${Math.round(dataFrame.avg_latency_last_30_days * 2)}ms threshold). ${dataFrame.page_load_anomaly_days} page load anomalies. Action: Investigate spike patterns and implement alerting.`,
          severity: dataFrame.latency_anomaly_days > 5 ? "high" : "medium",
          icon: "warning",
        });
      } else if (dataFrame.avg_page_load_last_7_days > 2000) {
        baseInsights.push({
          id: 3,
          title: `Page Load Time ${Math.round(dataFrame.avg_page_load_last_7_days)}ms`,
          description: `Frontend performance at ${dataFrame.avg_page_load_last_7_days}ms avg (P95: ${dataFrame.p95_page_load_ms}ms). ${dataFrame.page_load_trend === "up" ? "Degrading" : dataFrame.page_load_trend === "down" ? "Improving" : "Stable"} trend. Action: Optimize frontend assets and reduce bundle size.`,
          severity: dataFrame.avg_page_load_last_7_days > 3000 ? "high" : "medium",
          icon: "speed",
        });
      } else {
        baseInsights.push({
          id: 3,
          title: "Overall Performance Healthy",
          description: `Page load at ${dataFrame.avg_page_load_last_7_days}ms avg, P95 ${dataFrame.p95_page_load_ms}ms. Health score: ${dataFrame.page_load_health_score}/100. ${dataFrame.latency_anomaly_days + dataFrame.page_load_anomaly_days} total anomaly days detected.`,
          severity: "info",
          icon: "speed",
        });
      }
    }

    // Add recommendations to each insight
    const insights: Top3Insight[] = baseInsights.map((insight) => ({
      ...insight,
      recommendations: this.generateDefaultRecommendations(dataFrame, insight),
    }));

    const totalRecs = insights.reduce((sum, i) => sum + (i.recommendations?.length || 0), 0);
    console.log(`[PerformanceAnalysisService] Fallback: Generated ${insights.length} insights with ${totalRecs} recommendations`);

    return {
      insights,
      generatedAt: new Date().toISOString(),
      model: "fallback",
    };
  }

  /**
   * Main function: Fetch metrics, convert to DataFrame, and generate insights
   * Now supports DYNAMIC insights based on user question!
   */
  async analyzePerformance(
    applicationName: string,
    days: number = 60,
    modelName: SupportedModel = "gemini-2.5-flash",
    userQuestion?: string
  ): Promise<{
    dataFrame: PerformanceDataFrame;
    top3Insights: Top3InsightsResult;
  }> {
    console.log(`[PerformanceAnalysisService] Starting DYNAMIC analysis for: ${applicationName}`);
    console.log(`[PerformanceAnalysisService] User question: "${userQuestion || 'none'}"`);
    const startTime = Date.now();

    try {
      // Step 1: Fetch and convert to DataFrame
      console.log(`[PerformanceAnalysisService] Step 1: Fetching metrics and converting to DataFrame...`);
      const dataFrame = await this.convertToPandasDataFrame(applicationName, days);

      // Step 2: Generate top 3 insights (with user question for dynamic insights)
      console.log(`[PerformanceAnalysisService] Step 2: Generating DYNAMIC insights with LLM (${modelName})...`);
      const top3Insights = await this.generateTop3Insights(dataFrame, modelName, userQuestion);

      const totalTime = Date.now() - startTime;
      console.log(`[PerformanceAnalysisService] Analysis completed in ${totalTime}ms`);

      return {
        dataFrame,
        top3Insights,
      };
    } catch (error: any) {
      console.error(`[PerformanceAnalysisService] Analysis failed:`, error.message);
      throw error;
    }
  }

  /**
   * Get just the DataFrame without LLM analysis (for external processing)
   */
  async getPerformanceDataFrame(
    applicationName: string,
    days: number = 60
  ): Promise<PerformanceDataFrame> {
    return this.convertToPandasDataFrame(applicationName, days);
  }

  /**
   * Cleanup resources (close database connections)
   * ✅ FIX CRITICAL-2: Add cleanup method for graceful shutdown
   */
  async cleanup(): Promise<void> {
    console.log("[PerformanceAnalysisService] Cleaning up resources...");
    if (this.datadogClient) {
      await this.datadogClient.close();
    }
    PerformanceAnalysisService.instance = null;
  }

  /**
   * Static cleanup method for singleton
   */
  static async cleanupAll(): Promise<void> {
    if (PerformanceAnalysisService.instance) {
      await PerformanceAnalysisService.instance.cleanup();
    }
  }
}

// Export singleton getter
export const getPerformanceAnalysisService = (): PerformanceAnalysisService => {
  return PerformanceAnalysisService.getInstance();
};
