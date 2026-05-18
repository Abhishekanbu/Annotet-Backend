/**
 * OperationalAnalysisService - Analyzes operational metrics using LLM
 *
 * This service:
 * 1. Processes operational metrics (MTTR, MTTA, incidents, uptime)
 * 2. Converts the data to a structured format for LLM analysis
 * 3. Generates dynamic, question-aware insights based on user intent
 */

import { generateText } from "ai";
import { getModelForAgent } from "../agents/agents";
import type { SupportedModel } from "../api/apiSchema";
import { getMsgHist } from "../api/handler";
import { withTimeout, TimeoutError } from "../utils/timeoutWrapper";

// =============================================================================
// SESSION CONTEXT (shared pattern with VulnerabilityAnalysisService)
// =============================================================================

export interface SessionContext {
  user_email: string;
  session_id: string;
  userQuestion?: string; // The current user question for dynamic insights
}

// =============================================================================
// QUESTION INTENT CLASSIFICATION
// =============================================================================

/**
 * Types of questions users might ask about operational metrics
 */
export type OperationalQuestionIntent =
  | "mttr"           // Questions about Mean Time to Recovery
  | "mtta"           // Questions about Mean Time to Acknowledge
  | "incidents"      // Questions about incident counts/severity
  | "uptime"         // Questions about system availability
  | "sla"            // Questions about SLA compliance
  | "p1_critical"    // Questions about critical (P1) incidents
  | "trends"         // Questions about trends over time
  | "comparison"     // Questions comparing metrics
  | "general";       // General operational overview

/**
 * Classify user question to determine what type of insights to prioritize
 */
export function classifyOperationalQuestionIntent(question: string): OperationalQuestionIntent {
  const q = question.toLowerCase();

  // MTTR-related keywords
  if (q.includes("mttr") || q.includes("recover") || q.includes("resolution") ||
      q.includes("time to resolve") || q.includes("fix time") || q.includes("repair")) {
    return "mttr";
  }

  // MTTA-related keywords
  if (q.includes("mtta") || q.includes("acknowledge") || q.includes("response time") ||
      q.includes("time to respond") || q.includes("reaction") || q.includes("alert response")) {
    return "mtta";
  }

  // Incident-related keywords
  if (q.includes("incident") || q.includes("outage") || q.includes("issue") ||
      q.includes("problem") || q.includes("failure") || q.includes("how many")) {
    return "incidents";
  }

  // Uptime-related keywords
  if (q.includes("uptime") || q.includes("availability") || q.includes("downtime") ||
      q.includes("up time") || q.includes("down time") || q.includes("available")) {
    return "uptime";
  }

  // SLA-related keywords
  if (q.includes("sla") || q.includes("service level") || q.includes("target") ||
      q.includes("compliance") || q.includes("meeting") || q.includes("99.9")) {
    return "sla";
  }

  // P1/Critical incident keywords
  if (q.includes("p1") || q.includes("critical") || q.includes("severe") ||
      q.includes("major") || q.includes("urgent") || q.includes("high priority")) {
    return "p1_critical";
  }

  // Trend keywords
  if (q.includes("trend") || q.includes("over time") || q.includes("month") ||
      q.includes("week") || q.includes("improve") || q.includes("worse") ||
      q.includes("progress") || q.includes("history") || q.includes("pattern")) {
    return "trends";
  }

  // Comparison keywords
  if (q.includes("compar") || q.includes("versus") || q.includes("vs") ||
      q.includes("better") || q.includes("differ") || q.includes("between")) {
    return "comparison";
  }

  return "general";
}

// =============================================================================
// TYPE DEFINITIONS
// =============================================================================

// Operational data frame structure for LLM analysis
export interface OperationalDataFrame {
  // Application context
  application_name: string;
  period_days: number;

  // Uptime metrics
  uptime_percent: number;
  uptime_raw: number;
  total_downtime_hours: number;
  system_status: string;

  // Incident metrics
  total_incidents_30d: number;
  p1_critical: number;
  p2_high: number;
  p3_medium: number;
  p4_low: number;

  // Response metrics (in minutes)
  mttr_minutes: number;
  mtta_minutes: number;
  total_alerts: number;

  // Derived metrics
  incident_severity_distribution: {
    critical_percent: number;
    high_percent: number;
    medium_low_percent: number;
  };

  // SLA targets
  sla_uptime_target: number;
  sla_mttr_target: number;
  sla_mtta_target: number;

  // Status indicators
  uptime_meets_sla: boolean;
  mttr_meets_sla: boolean;
  mtta_meets_sla: boolean;
}

// =============================================================================
// RECOMMENDATION TYPE DEFINITIONS (Same pattern as FunctionalDefectsAnalysisService)
// =============================================================================

// Metric label/value pair for recommendations display
export interface RecommendationMetric {
  label: string;
  value: string;
}

// Scenario data for "Explore Scenario" what-if analysis
export interface RecommendationScenario {
  title: string;
  timeline: string;
  current: Record<string, string | number>;
  projected: Record<string, string | number>;
  projectionData: {
    labels: string[];  // e.g., ["Current", "Sprint +1", "Sprint +2", "Sprint +3"]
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

// Recommendation structure for each insight
export interface InsightRecommendation {
  title: string;
  impact: "HIGH" | "MEDIUM" | "LOW";
  details: string;
  metrics: RecommendationMetric[];
  scenario: RecommendationScenario;
}

// Top 3 Insight structure with recommendations
export interface Top3Insight {
  id: number;
  title: string;
  description: string;
  severity: "critical" | "high" | "medium" | "info";
  icon: "warning" | "trending" | "shield" | "clock" | "server" | "fix";
  // Recommendations for this insight (2-3 per insight)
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

const TOP_3_INSIGHTS_SYSTEM_PROMPT = `You are an operational excellence analyst specializing in incident management and system reliability metrics. Your role is to analyze operational data and provide actionable insights focused on MTTR, MTTA, uptime, and incident patterns.

## Analysis Dimensions (6 Dimensions Available)
Analyze the data across these dimensions:

### Availability Dimensions
1. **Uptime Health**: System availability percentage and SLA compliance
2. **Downtime Impact**: Total downtime hours and business impact
3. **SLA Compliance**: Target vs actual metrics across all KPIs

### Incident Response Dimensions
4. **MTTR Performance**: Mean Time to Recovery trends and efficiency
5. **MTTA Performance**: Mean Time to Acknowledge and alerting effectiveness
6. **Incident Volume & Severity**: Total incidents, P1/P2 distribution

## Cross-Dimensional Pattern Recognition
Identify patterns that emerge ONLY when looking across dimensions:
- Example: "MTTR of 120 mins with 3 P1 incidents indicates process bottleneck in escalation"
- Example: "99.2% uptime with high MTTA suggests delayed incident detection"
- Example: "Zero P1 incidents but high P2 count may indicate severity underclassification"
- Example: "Low MTTA but high MTTR suggests good detection but slow resolution"

## Output Requirements
Return EXACTLY 3 insights as a JSON array. Each insight MUST:
1. Identify a specific cross-dimensional pattern (combining 2+ dimensions)
2. Include concrete numbers from the data (counts, percentages, times)
3. Provide a SPECIFIC, MEASURABLE action with expected impact
4. Reference SLA targets when relevant
5. Include 2-3 actionable recommendations with "Explore Scenario" data

## CRITICAL: Description Format (DETAILED - 60-100 words)
Each description MUST follow this structure:
1. **Pattern Statement** (1-2 sentences): State the cross-dimensional pattern with specific numbers
2. **Impact Analysis** (1 sentence): Explain what this means for operations
3. **Actionable Recommendation** (1-2 sentences): Provide SPECIFIC action with measurable target

Format:
[
  {
    "title": "Short title (max 8 words)",
    "description": "Cross-dimensional pattern + specific numbers + actionable recommendation with expected impact (60-100 words)",
    "severity": "critical" | "high" | "medium" | "info",
    "icon": "warning" | "trending" | "shield" | "clock" | "server" | "fix",
    "recommendations": [
      {
        "title": "Action-Oriented Recommendation Title",
        "impact": "HIGH" | "MEDIUM" | "LOW",
        "details": "2-3 sentences explaining what to do, why, and expected outcome (40-60 words)",
        "metrics": [
          { "label": "Key Metric 1", "value": "Target Value" },
          { "label": "Key Metric 2", "value": "Target Value" },
          { "label": "Key Metric 3", "value": "Target Value" }
        ],
        "scenario": {
          "title": "Scenario Title",
          "timeline": "Next 4 Weeks",
          "current": { "MTTR": "120 mins", "Uptime": "99.2%", "P1 Incidents": "3", "MTTA": "25 mins" },
          "projected": { "MTTR": "45 mins", "Uptime": "99.9%", "P1 Incidents": "0", "MTTA": "10 mins" },
          "projectionData": { "current": [120, 115, 110, 105], "projected": [120, 80, 55, 45] },
          "investment": [
            { "label": "Investment Item 1", "value": "Cost/Effort" },
            { "label": "Investment Item 2", "value": "Cost/Effort" }
          ],
          "improvements": [
            { "label": "Improvement 1", "value": "-X mins" },
            { "label": "Improvement 2", "value": "+X%" }
          ],
          "businessImpact": {
            "roi": "ROI Percentage or Value",
            "savings": "What is saved/avoided",
            "benefit": "Key business benefit",
            "metric": "Primary KPI Name",
            "metricValue": "Target KPI Value"
          }
        }
      }
    ]
  }
]

## CRITICAL: "current" and "projected" Key Names
Use descriptive keys that match operational context:
- GOOD: { "MTTR": "120 mins", "Uptime": "99.2%", "P1 Incidents": "3", "MTTA": "25 mins" }
- BAD: { "metric1": "120", "metric2": "99.2%", "metric3": "3", "metric4": "25" }

Recommended key names for operational scenarios:
- "MTTR" or "Recovery Time" - for mean time to recovery
- "MTTA" or "Acknowledge Time" - for mean time to acknowledge
- "Uptime" or "Availability" - for uptime percentage
- "P1 Incidents" or "Critical Incidents" - for P1 count
- "P2 Incidents" or "High Incidents" - for P2 count
- "Total Incidents" - for total incident count
- "Downtime" - for downtime hours
- "SLA Compliance" - for compliance percentage

## CRITICAL: Recommendations Types
Use these data-driven recommendation types:

### For MTTR Issues:
- "Implement Automated Runbooks": Automate common remediation steps
- "Establish Escalation Matrix": Clear escalation paths for incident types
- "Create Recovery Playbooks": Documented recovery procedures for each service

### For MTTA Issues:
- "Optimize Alert Routing": Route alerts to right teams immediately
- "Implement PagerDuty Integration": Automated on-call notification
- "Alert Tuning Workshop": Reduce noise, improve signal-to-noise ratio

### For Uptime Issues:
- "Implement Redundancy": Add failover for critical services
- "Chaos Engineering Practice": Proactive resilience testing
- "Capacity Planning Review": Ensure adequate resources

### For P1 Incidents:
- "P1 Incident War Room Process": Dedicated response for criticals
- "Post-Incident Review Cadence": Weekly PIR for all P1s
- "Proactive Monitoring Enhancement": Detect issues before customer impact

## Icon Guide
- "warning": Critical issues - P1 incidents > 0, uptime < 99.5%, MTTR > 240 mins
- "clock": Time-based metrics - MTTR/MTTA patterns, response time concerns
- "server": System availability - uptime, downtime, system status
- "trending": Trend patterns - incident count trends, improvement/degradation
- "shield": SLA indicators - compliance status, target achievement
- "fix": Remediation focus - action-oriented recommendations

## Severity Guide
- "critical": Immediate action - P1 incidents > 1, uptime < 99.0%, MTTR > 240 mins
- "high": Priority action - P1 > 0 or P2 > 5, uptime < 99.5%, MTTR > 120 mins
- "medium": Scheduled action - moderate metrics, optimization opportunities
- "info": Monitoring/positive - good trends, meeting SLAs, stable operations`;

// =============================================================================
// SERVICE IMPLEMENTATION
// =============================================================================

export class OperationalAnalysisService {
  private static instance: OperationalAnalysisService | null = null;

  // SLA targets (configurable defaults)
  private slaUptimeTarget = 99.9;
  private slaMttrTarget = 60; // minutes
  private slaMttaTarget = 15; // minutes

  constructor() {}

  /**
   * Get singleton instance
   */
  static getInstance(): OperationalAnalysisService {
    if (!OperationalAnalysisService.instance) {
      console.log("[OperationalAnalysisService] Initializing singleton instance...");
      OperationalAnalysisService.instance = new OperationalAnalysisService();
    }
    return OperationalAnalysisService.instance;
  }

  /**
   * Convert raw operational metrics to DataFrame structure
   */
  convertToDataFrame(raw: any, applicationName: string): OperationalDataFrame {
    const uptimeRaw = raw.uptime_raw || parseFloat(raw.uptime_30d) || 0;
    const totalIncidents = raw.total_incidents_30d ?? 0;
    const p1 = raw.p1_critical ?? 0;
    const p2 = raw.p2_high ?? 0;
    const p3 = raw.p3_medium ?? 0;
    const p4 = raw.p4_low ?? 0;
    const mttr = raw.mttr_raw ?? 0;
    const mtta = raw.mtta_raw ?? 0;

    // Calculate severity distribution
    const criticalPercent = totalIncidents > 0 ? Math.round((p1 / totalIncidents) * 100) : 0;
    const highPercent = totalIncidents > 0 ? Math.round((p2 / totalIncidents) * 100) : 0;
    const mediumLowPercent = totalIncidents > 0 ? Math.round(((p3 + p4) / totalIncidents) * 100) : 0;

    return {
      application_name: applicationName,
      period_days: raw.period_days || 30,

      // Uptime metrics
      uptime_percent: uptimeRaw,
      uptime_raw: uptimeRaw,
      total_downtime_hours: raw.total_downtime_hours || 0,
      system_status: raw.system_status || "OPERATIONAL",

      // Incident metrics
      total_incidents_30d: totalIncidents,
      p1_critical: p1,
      p2_high: p2,
      p3_medium: p3,
      p4_low: p4,

      // Response metrics
      mttr_minutes: mttr,
      mtta_minutes: mtta,
      total_alerts: raw.total_alerts || 0,

      // Derived metrics
      incident_severity_distribution: {
        critical_percent: criticalPercent,
        high_percent: highPercent,
        medium_low_percent: mediumLowPercent,
      },

      // SLA targets
      sla_uptime_target: this.slaUptimeTarget,
      sla_mttr_target: this.slaMttrTarget,
      sla_mtta_target: this.slaMttaTarget,

      // Status indicators
      uptime_meets_sla: uptimeRaw >= this.slaUptimeTarget,
      mttr_meets_sla: mttr <= this.slaMttrTarget,
      mtta_meets_sla: mtta <= this.slaMttaTarget,
    };
  }

  /**
   * Get intent-specific instructions for LLM
   */
  private getIntentSpecificInstructions(intent: OperationalQuestionIntent, dataFrame: OperationalDataFrame): string {
    switch (intent) {
      case "mttr":
        return `
## USER FOCUS: MTTR (Mean Time to Recovery)
The user is specifically asking about recovery time. PRIORITIZE:
1. Current MTTR of ${dataFrame.mttr_minutes} minutes vs target of ${dataFrame.sla_mttr_target} minutes
2. Impact of MTTR on service availability
3. Correlation between MTTR and incident severity
4. Specific recommendations to reduce recovery time

Focus your top insight on MTTR performance and improvement strategies.`;

      case "mtta":
        return `
## USER FOCUS: MTTA (Mean Time to Acknowledge)
The user is specifically asking about acknowledgment/response time. PRIORITIZE:
1. Current MTTA of ${dataFrame.mtta_minutes} minutes vs target of ${dataFrame.sla_mtta_target} minutes
2. Alerting effectiveness and notification patterns
3. On-call response efficiency
4. Specific recommendations to improve acknowledgment speed

Focus your top insight on MTTA performance and alerting improvements.`;

      case "incidents":
        return `
## USER FOCUS: INCIDENT VOLUME & SEVERITY
The user is asking about incidents. PRIORITIZE:
1. Total incident count: ${dataFrame.total_incidents_30d} in ${dataFrame.period_days} days
2. Severity breakdown: P1=${dataFrame.p1_critical}, P2=${dataFrame.p2_high}, P3=${dataFrame.p3_medium}, P4=${dataFrame.p4_low}
3. Incident patterns and root cause areas
4. Recommendations to reduce incident frequency

Focus your top insight on incident volume, patterns, and reduction strategies.`;

      case "uptime":
        return `
## USER FOCUS: SYSTEM AVAILABILITY
The user is asking about uptime/availability. PRIORITIZE:
1. Current uptime: ${dataFrame.uptime_percent}% vs target: ${dataFrame.sla_uptime_target}%
2. Total downtime: ${dataFrame.total_downtime_hours} hours in ${dataFrame.period_days} days
3. System status: ${dataFrame.system_status}
4. Factors impacting availability

Focus your top insight on availability metrics and improvement opportunities.`;

      case "sla":
        return `
## USER FOCUS: SLA COMPLIANCE
The user is asking about SLA compliance. PRIORITIZE:
1. Uptime: ${dataFrame.uptime_percent}% (Target: ${dataFrame.sla_uptime_target}%) - ${dataFrame.uptime_meets_sla ? "MEETING" : "BELOW"} SLA
2. MTTR: ${dataFrame.mttr_minutes} mins (Target: ${dataFrame.sla_mttr_target} mins) - ${dataFrame.mttr_meets_sla ? "MEETING" : "BELOW"} SLA
3. MTTA: ${dataFrame.mtta_minutes} mins (Target: ${dataFrame.sla_mtta_target} mins) - ${dataFrame.mtta_meets_sla ? "MEETING" : "BELOW"} SLA
4. Overall compliance status and gaps

Focus your top insight on SLA compliance gaps and remediation priorities.`;

      case "p1_critical":
        return `
## USER FOCUS: CRITICAL INCIDENTS (P1)
The user is asking about critical/P1 incidents. PRIORITIZE:
1. P1 incident count: ${dataFrame.p1_critical} critical incidents
2. Impact on overall system health
3. Recovery metrics for critical incidents
4. Prevention strategies for critical incidents

Focus your top insight on P1 incident patterns and critical issue prevention.`;

      case "trends":
        return `
## USER FOCUS: OPERATIONAL TRENDS
The user is asking about trends over time. PRIORITIZE:
1. Current operational status snapshot
2. Key metrics direction (improving/degrading)
3. Pattern recognition across incidents
4. Trajectory predictions and recommendations

Focus your top insight on trend analysis and operational trajectory.`;

      case "comparison":
        return `
## USER FOCUS: METRIC COMPARISON
The user wants to compare metrics. PRIORITIZE:
1. MTTR vs MTTA correlation
2. Uptime vs incident count relationship
3. Severity vs response time patterns
4. Cross-metric analysis and optimization

Focus your top insight on metric relationships and balanced optimization.`;

      default:
        return `
## GENERAL OPERATIONAL OVERVIEW
Provide a balanced analysis across all operational dimensions:
1. Uptime and availability status
2. Incident volume and severity
3. Response metrics (MTTR/MTTA)
4. Overall operational health

Provide insights that give a comprehensive view of operational performance.`;
    }
  }

  /**
   * Generate TOP 3 INSIGHTS for UI display with question awareness
   */
  async generateTop3Insights(
    dataFrame: OperationalDataFrame,
    sessionContext?: SessionContext,
    modelName: SupportedModel = "gemini-2.5-flash"
  ): Promise<Top3InsightsResult> {
    console.log(`[OperationalAnalysisService] Generating top 3 insights with model: ${modelName}`);

    // Classify user question intent
    const userQuestion = sessionContext?.userQuestion || "";
    const intent = userQuestion ? classifyOperationalQuestionIntent(userQuestion) : "general";
    console.log(`[OperationalAnalysisService] Question intent: ${intent} (question: "${userQuestion.substring(0, 50)}...")`);

    // Get intent-specific instructions
    const intentInstructions = this.getIntentSpecificInstructions(intent, dataFrame);

    // Get session history for context (if available)
    let sessionHistory = "";
    if (sessionContext?.session_id && sessionContext?.user_email) {
      try {
        const history = await getMsgHist(sessionContext.user_email, sessionContext.session_id);
        if (history && history.length > 0) {
          const recentMessages = history.slice(-5).map((m: any) =>
            `${m.role}: ${m.content?.substring(0, 100)}...`
          ).join("\n");
          sessionHistory = `\n## CONVERSATION CONTEXT\nRecent conversation:\n${recentMessages}`;
        }
      } catch (e) {
        // Ignore history fetch errors
      }
    }

    const userPrompt = `
Analyze this operational data and provide EXACTLY 3 cross-dimensional insights:

## APPLICATION CONTEXT
- Application: ${dataFrame.application_name}
- Analysis Period: Last ${dataFrame.period_days} days
- System Status: ${dataFrame.system_status}

## DIMENSION 1: AVAILABILITY METRICS
- Current Uptime: ${dataFrame.uptime_percent.toFixed(2)}% ${dataFrame.uptime_meets_sla ? "✅ MEETS SLA" : "⚠️ BELOW SLA"}
- SLA Target: ${dataFrame.sla_uptime_target}%
- Total Downtime: ${dataFrame.total_downtime_hours.toFixed(2)} hours
- Gap from Target: ${(dataFrame.sla_uptime_target - dataFrame.uptime_percent).toFixed(2)}%

## DIMENSION 2: INCIDENT METRICS
- Total Incidents (${dataFrame.period_days}d): ${dataFrame.total_incidents_30d}
- P1 Critical: ${dataFrame.p1_critical} (${dataFrame.incident_severity_distribution.critical_percent}%) ${dataFrame.p1_critical > 0 ? "⚠️ CRITICAL INCIDENTS" : "✅ NO P1"}
- P2 High: ${dataFrame.p2_high} (${dataFrame.incident_severity_distribution.high_percent}%)
- P3 Medium: ${dataFrame.p3_medium}
- P4 Low: ${dataFrame.p4_low}
- Medium/Low Combined: ${dataFrame.incident_severity_distribution.medium_low_percent}%

## DIMENSION 3: MTTR (Mean Time to Recovery)
- Current MTTR: ${dataFrame.mttr_minutes} minutes ${dataFrame.mttr_meets_sla ? "✅ MEETS SLA" : "⚠️ ABOVE TARGET"}
- SLA Target: ${dataFrame.sla_mttr_target} minutes
- Gap: ${dataFrame.mttr_minutes > dataFrame.sla_mttr_target ? "+" : ""}${dataFrame.mttr_minutes - dataFrame.sla_mttr_target} minutes
- Assessment: ${dataFrame.mttr_minutes <= 30 ? "EXCELLENT" : dataFrame.mttr_minutes <= 60 ? "GOOD" : dataFrame.mttr_minutes <= 120 ? "NEEDS IMPROVEMENT" : "CRITICAL"}

## DIMENSION 4: MTTA (Mean Time to Acknowledge)
- Current MTTA: ${dataFrame.mtta_minutes} minutes ${dataFrame.mtta_meets_sla ? "✅ MEETS SLA" : "⚠️ ABOVE TARGET"}
- SLA Target: ${dataFrame.sla_mtta_target} minutes
- Gap: ${dataFrame.mtta_minutes > dataFrame.sla_mtta_target ? "+" : ""}${dataFrame.mtta_minutes - dataFrame.sla_mtta_target} minutes
- Assessment: ${dataFrame.mtta_minutes <= 5 ? "EXCELLENT" : dataFrame.mtta_minutes <= 15 ? "GOOD" : dataFrame.mtta_minutes <= 30 ? "NEEDS IMPROVEMENT" : "CRITICAL"}

## DIMENSION 5: SLA COMPLIANCE SUMMARY
- Uptime SLA: ${dataFrame.uptime_meets_sla ? "✅ COMPLIANT" : "❌ NON-COMPLIANT"}
- MTTR SLA: ${dataFrame.mttr_meets_sla ? "✅ COMPLIANT" : "❌ NON-COMPLIANT"}
- MTTA SLA: ${dataFrame.mtta_meets_sla ? "✅ COMPLIANT" : "❌ NON-COMPLIANT"}
- Overall Compliance: ${[dataFrame.uptime_meets_sla, dataFrame.mttr_meets_sla, dataFrame.mtta_meets_sla].filter(Boolean).length}/3 SLAs met

## DIMENSION 6: ALERTS & RESPONSE
- Total Alerts: ${dataFrame.total_alerts}
- Alert-to-Incident Ratio: ${dataFrame.total_incidents_30d > 0 ? (dataFrame.total_alerts / dataFrame.total_incidents_30d).toFixed(1) : "N/A"}

${intentInstructions}
${sessionHistory}

${userQuestion ? `## USER'S CURRENT QUESTION
"${userQuestion}"

Make sure your insights directly address this question while incorporating cross-dimensional analysis.` : ""}

## CROSS-DIMENSIONAL ANALYSIS REQUIRED (Priority Order)
Analyze these patterns:
1. **Critical Incident Risk**: ${dataFrame.p1_critical} P1 incidents with ${dataFrame.mttr_minutes}min MTTR
2. **Response Efficiency**: MTTA of ${dataFrame.mtta_minutes}min leading to MTTR of ${dataFrame.mttr_minutes}min
3. **Availability Impact**: ${dataFrame.uptime_percent.toFixed(2)}% uptime with ${dataFrame.total_incidents_30d} incidents
4. **SLA Health**: ${[dataFrame.uptime_meets_sla, dataFrame.mttr_meets_sla, dataFrame.mtta_meets_sla].filter(Boolean).length}/3 SLAs compliant

Return EXACTLY 3 insights as a JSON array, prioritizing the most critical cross-dimensional patterns:`;

    try {
      const model = getModelForAgent(modelName);

      const text = await withTimeout(
        async (signal: AbortSignal) => {
          const { text } = await generateText({
            model,
            system: TOP_3_INSIGHTS_SYSTEM_PROMPT,
            prompt: userPrompt,
            abortSignal: signal,
          });
          return text;
        },
        { timeoutMs: 30000, operationName: "OperationalTop3Insights" }
      );

      console.log(`[OperationalAnalysisService] Top 3 insights generated`);

      // Parse the JSON array response
      const jsonMatch = text.match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]);
        const insights: Top3Insight[] = parsed.slice(0, 3).map((item: any, index: number) => {
          // Extract recommendations from LLM response
          const recommendations: InsightRecommendation[] = item.recommendations || [];

          // Validate recommendations have valid scenario data
          const validRecommendations = recommendations.filter((rec: any) => {
            if (!rec.scenario) return false;
            const scenario = rec.scenario;
            // Check that projectionData has arrays with actual data
            if (!scenario.projectionData?.current?.length || !scenario.projectionData?.projected?.length) {
              console.log(`[OperationalAnalysisService] Recommendation "${rec.title}" has empty projectionData`);
              return false;
            }
            // Check that current/projected objects have keys
            if (!scenario.current || Object.keys(scenario.current).length === 0) {
              console.log(`[OperationalAnalysisService] Recommendation "${rec.title}" has empty current state`);
              return false;
            }
            return true;
          });

          // If we don't have enough valid recommendations, generate fallback ones
          let finalRecommendations: InsightRecommendation[];
          if (validRecommendations.length >= 2) {
            finalRecommendations = validRecommendations.slice(0, 3);
          } else if (recommendations.length > 0 && validRecommendations.length > 0) {
            // Mix valid LLM recommendations with fallback
            const fallbackRecs = this.generateDefaultRecommendations(dataFrame, item);
            finalRecommendations = [...validRecommendations, ...fallbackRecs].slice(0, 3);
            console.log(`[OperationalAnalysisService] Mixed ${validRecommendations.length} valid LLM recs with ${fallbackRecs.length} fallback recs`);
          } else {
            // All recommendations are invalid, use fallback
            finalRecommendations = this.generateDefaultRecommendations(dataFrame, item);
            console.log(`[OperationalAnalysisService] Using fallback recommendations (LLM returned empty scenarios)`);
          }

          return {
            id: index + 1,
            title: item.title || `Insight ${index + 1}`,
            description: item.description || "No description available",
            severity: item.severity || "info",
            icon: item.icon || "server",
            recommendations: finalRecommendations,
          };
        });

        const totalRecs = insights.reduce((sum, i) => sum + (i.recommendations?.length || 0), 0);
        console.log(`[OperationalAnalysisService] ✓ Generated ${insights.length} insights with ${totalRecs} recommendations`);

        return {
          insights,
          generatedAt: new Date().toISOString(),
          model: modelName,
        };
      }

      // Fallback if parsing fails
      console.warn(`[OperationalAnalysisService] Failed to parse LLM response, using fallback`);
      return this.buildDynamicInsightsFromData(dataFrame, intent);

    } catch (error: any) {
      if (error instanceof TimeoutError) {
        console.error(`[OperationalAnalysisService] LLM call timed out after 30000ms`);
        return this.buildDynamicInsightsFromData(dataFrame, intent);
      }
      console.error(`[OperationalAnalysisService] Top 3 insights generation failed:`, error.message);
      return this.buildDynamicInsightsFromData(dataFrame, intent);
    }
  }

  /**
   * Generate default recommendations when LLM doesn't provide them
   * Creates data-driven recommendations based on the insight type and operational metrics
   */
  private generateDefaultRecommendations(
    dataFrame: OperationalDataFrame,
    insight: { title?: string; severity?: string; description?: string }
  ): InsightRecommendation[] {
    const recommendations: InsightRecommendation[] = [];
    const title = insight.title?.toLowerCase() || "";
    const description = insight.description?.toLowerCase() || "";

    // Generate projection data helper with labels
    const generateProjection = (
      current: number,
      target: number,
      weeks: number
    ): { labels: string[]; current: number[]; projected: number[] } => {
      const labels: string[] = [];
      const currentTrend: number[] = [];
      const projectedTrend: number[] = [];
      const stepDown = (current - target) / weeks;

      // First point is current (baseline)
      labels.push("Current");
      currentTrend.push(Math.round(current));
      projectedTrend.push(Math.round(current));

      // Future weeks
      for (let i = 1; i <= weeks; i++) {
        labels.push(`Week +${i}`);
        currentTrend.push(Math.round(current)); // Current stays flat
        projectedTrend.push(Math.round(Math.max(current - stepDown * i, target)));
      }
      return { labels, current: currentTrend, projected: projectedTrend };
    };

    // MTTR-related recommendations
    if (title.includes("mttr") || title.includes("recovery") || title.includes("resolution") ||
        description.includes("mttr") || !dataFrame.mttr_meets_sla) {
      recommendations.push({
        title: "Implement Automated Runbooks",
        impact: "HIGH",
        details: `Deploy automated remediation scripts for common incident types. Current MTTR is ${dataFrame.mttr_minutes} minutes against a target of ${dataFrame.sla_mttr_target} minutes. Automation can reduce recovery time by 40-60%.`,
        metrics: [
          { label: "Current MTTR", value: `${dataFrame.mttr_minutes} mins` },
          { label: "Target MTTR", value: `${dataFrame.sla_mttr_target} mins` },
          { label: "Potential Reduction", value: "40-60%" },
        ],
        scenario: {
          title: "Automated Runbook Implementation",
          timeline: "Next 4 Weeks",
          current: {
            "MTTR": `${dataFrame.mttr_minutes} mins`,
            "Manual Steps": "80%",
            "Recovery Consistency": "Variable",
            "On-Call Burden": "High",
          },
          projected: {
            "MTTR": `${Math.round(dataFrame.mttr_minutes * 0.5)} mins`,
            "Manual Steps": "30%",
            "Recovery Consistency": "High",
            "On-Call Burden": "Low",
          },
          projectionData: generateProjection(dataFrame.mttr_minutes, Math.round(dataFrame.mttr_minutes * 0.5), 4),
          investment: [
            { label: "Runbook Development", value: "2 weeks" },
            { label: "Automation Tools", value: "PagerDuty/Rundeck" },
            { label: "Testing", value: "Chaos engineering" },
            { label: "Documentation", value: "Incident playbooks" },
          ],
          improvements: [
            { label: "MTTR Reduction", value: `-${Math.round(dataFrame.mttr_minutes * 0.5)} mins` },
            { label: "Automation Coverage", value: "+50%" },
            { label: "On-Call Fatigue", value: "-40%" },
            { label: "Consistency", value: "+60%" },
          ],
          businessImpact: {
            roi: "300%",
            savings: "Reduced downtime costs",
            benefit: "Faster incident resolution",
            metric: "MTTR",
            metricValue: `<${dataFrame.sla_mttr_target} mins`,
          },
        },
      });

      recommendations.push({
        title: "Establish Escalation Matrix",
        impact: "MEDIUM",
        details: `Define clear escalation paths based on incident severity and duration. With ${dataFrame.p1_critical} P1 incidents and ${dataFrame.p2_high} P2 incidents, proper escalation can reduce resolution bottlenecks.`,
        metrics: [
          { label: "P1 Incidents", value: `${dataFrame.p1_critical}` },
          { label: "P2 Incidents", value: `${dataFrame.p2_high}` },
          { label: "Escalation Time", value: "15 mins max" },
        ],
        scenario: {
          title: "Escalation Matrix Implementation",
          timeline: "Next 2 Weeks",
          current: {
            "Escalation Process": "Ad-hoc",
            "Response Delays": "Frequent",
            "Owner Clarity": "Low",
            "Handoff Time": "30+ mins",
          },
          projected: {
            "Escalation Process": "Automated",
            "Response Delays": "Rare",
            "Owner Clarity": "High",
            "Handoff Time": "<10 mins",
          },
          projectionData: generateProjection(30, 10, 2),
          investment: [
            { label: "Matrix Design", value: "1 week" },
            { label: "Tool Integration", value: "PagerDuty policies" },
            { label: "Training", value: "Team alignment" },
            { label: "Documentation", value: "Escalation runbook" },
          ],
          improvements: [
            { label: "Handoff Time", value: "-66%" },
            { label: "Owner Clarity", value: "+80%" },
            { label: "Response Delays", value: "-70%" },
            { label: "Team Confidence", value: "+50%" },
          ],
          businessImpact: {
            roi: "200%",
            savings: "Reduced incident duration",
            benefit: "Clear accountability",
            metric: "Escalation Time",
            metricValue: "<15 mins",
          },
        },
      });
    }

    // MTTA-related recommendations
    if (title.includes("mtta") || title.includes("acknowledge") || title.includes("alert") ||
        description.includes("mtta") || !dataFrame.mtta_meets_sla) {
      recommendations.push({
        title: "Optimize Alert Routing",
        impact: "HIGH",
        details: `Implement intelligent alert routing to reduce noise and improve response. Current MTTA is ${dataFrame.mtta_minutes} minutes against a target of ${dataFrame.sla_mtta_target} minutes. Proper routing can reduce acknowledgment time by 50%.`,
        metrics: [
          { label: "Current MTTA", value: `${dataFrame.mtta_minutes} mins` },
          { label: "Target MTTA", value: `${dataFrame.sla_mtta_target} mins` },
          { label: "Total Alerts", value: `${dataFrame.total_alerts}` },
        ],
        scenario: {
          title: "Alert Routing Optimization",
          timeline: "Next 4 Weeks",
          current: {
            "MTTA": `${dataFrame.mtta_minutes} mins`,
            "Alert Noise": "High",
            "Routing Accuracy": "60%",
            "On-Call Load": "Unbalanced",
          },
          projected: {
            "MTTA": `${Math.round(dataFrame.mtta_minutes * 0.5)} mins`,
            "Alert Noise": "Low",
            "Routing Accuracy": "95%",
            "On-Call Load": "Balanced",
          },
          projectionData: generateProjection(dataFrame.mtta_minutes, Math.round(dataFrame.mtta_minutes * 0.5), 4),
          investment: [
            { label: "Alert Analysis", value: "1 week" },
            { label: "Routing Rules", value: "Service-based" },
            { label: "Tool Config", value: "PagerDuty/Opsgenie" },
            { label: "Testing", value: "Alert simulation" },
          ],
          improvements: [
            { label: "MTTA Reduction", value: `-${Math.round(dataFrame.mtta_minutes * 0.5)} mins` },
            { label: "False Positives", value: "-60%" },
            { label: "Routing Accuracy", value: "+35%" },
            { label: "On-Call Satisfaction", value: "+40%" },
          ],
          businessImpact: {
            roi: "250%",
            savings: "Reduced alert fatigue",
            benefit: "Faster incident detection",
            metric: "MTTA",
            metricValue: `<${dataFrame.sla_mtta_target} mins`,
          },
        },
      });

      recommendations.push({
        title: "Alert Tuning Workshop",
        impact: "MEDIUM",
        details: `Conduct alert threshold review to reduce noise and improve signal-to-noise ratio. With ${dataFrame.total_alerts} total alerts and ${dataFrame.total_incidents_30d} incidents, optimize alerting effectiveness.`,
        metrics: [
          { label: "Total Alerts", value: `${dataFrame.total_alerts}` },
          { label: "Total Incidents", value: `${dataFrame.total_incidents_30d}` },
          { label: "Alert-to-Incident", value: `${dataFrame.total_incidents_30d > 0 ? (dataFrame.total_alerts / dataFrame.total_incidents_30d).toFixed(1) : "N/A"}` },
        ],
        scenario: {
          title: "Alert Tuning Initiative",
          timeline: "Next 3 Weeks",
          current: {
            "Alert Volume": `${dataFrame.total_alerts}`,
            "Signal-to-Noise": "Low",
            "Actionable Alerts": "40%",
            "Alert Fatigue": "High",
          },
          projected: {
            "Alert Volume": `${Math.round(dataFrame.total_alerts * 0.6)}`,
            "Signal-to-Noise": "High",
            "Actionable Alerts": "90%",
            "Alert Fatigue": "Low",
          },
          projectionData: generateProjection(dataFrame.total_alerts, Math.round(dataFrame.total_alerts * 0.6), 3),
          investment: [
            { label: "Workshop", value: "4-hour session" },
            { label: "Alert Review", value: "Historical analysis" },
            { label: "Threshold Tuning", value: "Per-service" },
            { label: "Monitoring", value: "Alert effectiveness" },
          ],
          improvements: [
            { label: "Alert Volume", value: `-${Math.round(dataFrame.total_alerts * 0.4)}` },
            { label: "Actionable Rate", value: "+50%" },
            { label: "Response Quality", value: "+40%" },
            { label: "Team Morale", value: "+30%" },
          ],
          businessImpact: {
            roi: "200%",
            savings: "Reduced noise overhead",
            benefit: "Improved alert quality",
            metric: "Actionable Alert Rate",
            metricValue: ">90%",
          },
        },
      });
    }

    // Uptime/availability recommendations
    if (title.includes("uptime") || title.includes("availability") || title.includes("downtime") ||
        description.includes("uptime") || !dataFrame.uptime_meets_sla) {
      recommendations.push({
        title: "Implement Service Redundancy",
        impact: "HIGH",
        details: `Deploy redundant infrastructure for critical services. Current uptime is ${dataFrame.uptime_percent.toFixed(2)}% against a target of ${dataFrame.sla_uptime_target}%. Redundancy can prevent single points of failure.`,
        metrics: [
          { label: "Current Uptime", value: `${dataFrame.uptime_percent.toFixed(2)}%` },
          { label: "Target Uptime", value: `${dataFrame.sla_uptime_target}%` },
          { label: "Downtime Hours", value: `${dataFrame.total_downtime_hours.toFixed(1)}h` },
        ],
        scenario: {
          title: "Service Redundancy Implementation",
          timeline: "Next 4 Weeks",
          current: {
            "Uptime": `${dataFrame.uptime_percent.toFixed(2)}%`,
            "Single Points": "Multiple",
            "Failover": "Manual",
            "Recovery": "30+ mins",
          },
          projected: {
            "Uptime": `${dataFrame.sla_uptime_target}%`,
            "Single Points": "Eliminated",
            "Failover": "Automatic",
            "Recovery": "<5 mins",
          },
          projectionData: generateProjection(
            100 - dataFrame.uptime_percent,
            100 - dataFrame.sla_uptime_target,
            4
          ),
          investment: [
            { label: "Infrastructure", value: "Multi-AZ deployment" },
            { label: "Load Balancing", value: "Active-active" },
            { label: "Database", value: "Read replicas" },
            { label: "Testing", value: "Failover drills" },
          ],
          improvements: [
            { label: "Uptime", value: `+${(dataFrame.sla_uptime_target - dataFrame.uptime_percent).toFixed(2)}%` },
            { label: "Failover Time", value: "-85%" },
            { label: "Single Points", value: "-100%" },
            { label: "Customer Impact", value: "-90%" },
          ],
          businessImpact: {
            roi: "400%",
            savings: "Avoided downtime costs",
            benefit: "High availability",
            metric: "Uptime",
            metricValue: `>${dataFrame.sla_uptime_target}%`,
          },
        },
      });

      recommendations.push({
        title: "Chaos Engineering Practice",
        impact: "MEDIUM",
        details: `Implement chaos engineering to proactively identify weaknesses. With ${dataFrame.total_downtime_hours.toFixed(1)} hours of downtime, controlled failure injection can improve resilience.`,
        metrics: [
          { label: "Downtime Hours", value: `${dataFrame.total_downtime_hours.toFixed(1)}h` },
          { label: "Total Incidents", value: `${dataFrame.total_incidents_30d}` },
          { label: "P1 Incidents", value: `${dataFrame.p1_critical}` },
        ],
        scenario: {
          title: "Chaos Engineering Program",
          timeline: "Next 6 Weeks",
          current: {
            "Resilience Testing": "None",
            "Failure Modes Known": "20%",
            "Recovery Validated": "Rarely",
            "Confidence Level": "Low",
          },
          projected: {
            "Resilience Testing": "Monthly",
            "Failure Modes Known": "80%",
            "Recovery Validated": "Regularly",
            "Confidence Level": "High",
          },
          projectionData: generateProjection(20, 80, 6),
          investment: [
            { label: "Chaos Tools", value: "Gremlin/LitmusChaos" },
            { label: "Game Days", value: "Monthly exercises" },
            { label: "Runbooks", value: "Failure playbooks" },
            { label: "Training", value: "Team workshops" },
          ],
          improvements: [
            { label: "Known Failure Modes", value: "+60%" },
            { label: "Recovery Confidence", value: "+70%" },
            { label: "Incident Prevention", value: "+40%" },
            { label: "Team Readiness", value: "+50%" },
          ],
          businessImpact: {
            roi: "250%",
            savings: "Prevented outages",
            benefit: "Proactive resilience",
            metric: "Failure Mode Coverage",
            metricValue: ">80%",
          },
        },
      });
    }

    // P1/Critical incident recommendations
    if (title.includes("p1") || title.includes("critical") || title.includes("incident") ||
        description.includes("p1") || dataFrame.p1_critical > 0) {
      recommendations.push({
        title: "P1 Incident War Room Process",
        impact: "HIGH",
        details: `Establish dedicated war room protocol for P1 incidents. With ${dataFrame.p1_critical} critical incidents and MTTR of ${dataFrame.mttr_minutes} minutes, a structured response can accelerate resolution.`,
        metrics: [
          { label: "P1 Incidents", value: `${dataFrame.p1_critical}` },
          { label: "Current MTTR", value: `${dataFrame.mttr_minutes} mins` },
          { label: "Target Resolution", value: "30 mins" },
        ],
        scenario: {
          title: "War Room Process Implementation",
          timeline: "Next 2 Weeks",
          current: {
            "P1 Response": "Ad-hoc",
            "Communication": "Scattered",
            "Coordination": "Manual",
            "Stakeholder Updates": "Delayed",
          },
          projected: {
            "P1 Response": "Structured",
            "Communication": "Centralized",
            "Coordination": "Automated",
            "Stakeholder Updates": "Real-time",
          },
          projectionData: generateProjection(dataFrame.mttr_minutes, 30, 2),
          investment: [
            { label: "Process Design", value: "1 week" },
            { label: "Communication Channel", value: "Dedicated Slack" },
            { label: "Roles Definition", value: "IC/Comms/Exec" },
            { label: "Tooling", value: "Incident.io/PagerDuty" },
          ],
          improvements: [
            { label: "P1 MTTR", value: "-50%" },
            { label: "Communication Clarity", value: "+80%" },
            { label: "Stakeholder Confidence", value: "+60%" },
            { label: "Post-Incident Quality", value: "+70%" },
          ],
          businessImpact: {
            roi: "350%",
            savings: "Reduced P1 impact",
            benefit: "Coordinated response",
            metric: "P1 Resolution Time",
            metricValue: "<30 mins",
          },
        },
      });

      recommendations.push({
        title: "Post-Incident Review Cadence",
        impact: "MEDIUM",
        details: `Implement blameless post-incident reviews within 48 hours of every P1. Learn from ${dataFrame.p1_critical} P1 and ${dataFrame.p2_high} P2 incidents to prevent recurrence.`,
        metrics: [
          { label: "P1 Incidents", value: `${dataFrame.p1_critical}` },
          { label: "P2 Incidents", value: `${dataFrame.p2_high}` },
          { label: "Review Target", value: "100% of P1s" },
        ],
        scenario: {
          title: "Post-Incident Review Program",
          timeline: "Next 4 Weeks",
          current: {
            "PIR Completion": "30%",
            "Action Items": "Tracked loosely",
            "Learning Sharing": "Minimal",
            "Recurrence Rate": "High",
          },
          projected: {
            "PIR Completion": "100%",
            "Action Items": "Tracked rigorously",
            "Learning Sharing": "Team-wide",
            "Recurrence Rate": "Low",
          },
          projectionData: generateProjection(30, 100, 4),
          investment: [
            { label: "PIR Template", value: "Blameless format" },
            { label: "Cadence", value: "Within 48 hours" },
            { label: "Action Tracking", value: "JIRA integration" },
            { label: "Knowledge Base", value: "Incident wiki" },
          ],
          improvements: [
            { label: "PIR Coverage", value: "+70%" },
            { label: "Recurrence Prevention", value: "+50%" },
            { label: "Team Learning", value: "+60%" },
            { label: "Process Maturity", value: "+40%" },
          ],
          businessImpact: {
            roi: "280%",
            savings: "Prevented repeat incidents",
            benefit: "Continuous improvement",
            metric: "PIR Completion Rate",
            metricValue: "100%",
          },
        },
      });
    }

    // SLA compliance recommendations
    if (title.includes("sla") || title.includes("compliance") || description.includes("sla")) {
      const slasMetCount = [dataFrame.uptime_meets_sla, dataFrame.mttr_meets_sla, dataFrame.mtta_meets_sla].filter(Boolean).length;
      recommendations.push({
        title: "SLA Dashboard & Alerting",
        impact: "HIGH",
        details: `Implement real-time SLA monitoring dashboard. Currently ${slasMetCount}/3 SLAs are compliant. Proactive monitoring can prevent SLA breaches.`,
        metrics: [
          { label: "SLAs Met", value: `${slasMetCount}/3` },
          { label: "Uptime SLA", value: dataFrame.uptime_meets_sla ? "✓" : "✗" },
          { label: "MTTR SLA", value: dataFrame.mttr_meets_sla ? "✓" : "✗" },
        ],
        scenario: {
          title: "SLA Monitoring Implementation",
          timeline: "Next 3 Weeks",
          current: {
            "SLA Visibility": "Monthly reports",
            "Breach Detection": "Reactive",
            "Alerting": "None",
            "Compliance Rate": `${Math.round((slasMetCount / 3) * 100)}%`,
          },
          projected: {
            "SLA Visibility": "Real-time",
            "Breach Detection": "Proactive",
            "Alerting": "Threshold-based",
            "Compliance Rate": "100%",
          },
          projectionData: generateProjection(Math.round((slasMetCount / 3) * 100), 100, 3),
          investment: [
            { label: "Dashboard", value: "Grafana/Datadog" },
            { label: "Metrics Collection", value: "SLI instrumentation" },
            { label: "Alerting Rules", value: "Error budget based" },
            { label: "Review Process", value: "Weekly SLA review" },
          ],
          improvements: [
            { label: "SLA Visibility", value: "+90%" },
            { label: "Breach Prevention", value: "+70%" },
            { label: "Response Time", value: "-60%" },
            { label: "Compliance", value: `+${100 - Math.round((slasMetCount / 3) * 100)}%` },
          ],
          businessImpact: {
            roi: "300%",
            savings: "Avoided SLA penalties",
            benefit: "Proactive compliance",
            metric: "SLA Compliance",
            metricValue: "100%",
          },
        },
      });
    }

    // If no specific recommendations matched, add generic operational ones
    if (recommendations.length === 0) {
      recommendations.push({
        title: "Operational Excellence Review",
        impact: "MEDIUM",
        details: `Conduct comprehensive operational review. Current metrics: ${dataFrame.uptime_percent.toFixed(2)}% uptime, ${dataFrame.mttr_minutes}m MTTR, ${dataFrame.mtta_minutes}m MTTA. Identify improvement opportunities.`,
        metrics: [
          { label: "Uptime", value: `${dataFrame.uptime_percent.toFixed(2)}%` },
          { label: "MTTR", value: `${dataFrame.mttr_minutes} mins` },
          { label: "MTTA", value: `${dataFrame.mtta_minutes} mins` },
        ],
        scenario: {
          title: "Operational Excellence Initiative",
          timeline: "Next 4 Weeks",
          current: {
            "Uptime": `${dataFrame.uptime_percent.toFixed(2)}%`,
            "MTTR": `${dataFrame.mttr_minutes} mins`,
            "MTTA": `${dataFrame.mtta_minutes} mins`,
            "Process Maturity": "Developing",
          },
          projected: {
            "Uptime": `${dataFrame.sla_uptime_target}%`,
            "MTTR": `${dataFrame.sla_mttr_target} mins`,
            "MTTA": `${dataFrame.sla_mtta_target} mins`,
            "Process Maturity": "Optimized",
          },
          projectionData: generateProjection(dataFrame.mttr_minutes, dataFrame.sla_mttr_target, 4),
          investment: [
            { label: "Assessment", value: "2 weeks" },
            { label: "Process Review", value: "All runbooks" },
            { label: "Tool Audit", value: "Monitoring stack" },
            { label: "Training", value: "Best practices" },
          ],
          improvements: [
            { label: "Overall Efficiency", value: "+30%" },
            { label: "Process Consistency", value: "+50%" },
            { label: "Tool Utilization", value: "+40%" },
            { label: "Team Alignment", value: "+35%" },
          ],
          businessImpact: {
            roi: "200%",
            savings: "Improved efficiency",
            benefit: "Operational maturity",
            metric: "SLA Compliance",
            metricValue: "100%",
          },
        },
      });

      recommendations.push({
        title: "Proactive Monitoring Enhancement",
        impact: "MEDIUM",
        details: `Implement proactive monitoring to detect issues before customer impact. With ${dataFrame.total_incidents_30d} incidents in ${dataFrame.period_days} days, early detection can reduce incident severity.`,
        metrics: [
          { label: "Total Incidents", value: `${dataFrame.total_incidents_30d}` },
          { label: "P1 Incidents", value: `${dataFrame.p1_critical}` },
          { label: "Detection Goal", value: "5 mins" },
        ],
        scenario: {
          title: "Proactive Monitoring Program",
          timeline: "Next 4 Weeks",
          current: {
            "Detection Mode": "Reactive",
            "Alert Coverage": "60%",
            "Early Warning": "None",
            "Anomaly Detection": "Manual",
          },
          projected: {
            "Detection Mode": "Proactive",
            "Alert Coverage": "95%",
            "Early Warning": "Automated",
            "Anomaly Detection": "ML-based",
          },
          projectionData: generateProjection(60, 95, 4),
          investment: [
            { label: "APM Tools", value: "Datadog/New Relic" },
            { label: "Log Analysis", value: "Centralized logging" },
            { label: "Synthetic Tests", value: "Critical paths" },
            { label: "Anomaly Detection", value: "ML algorithms" },
          ],
          improvements: [
            { label: "Detection Coverage", value: "+35%" },
            { label: "Early Detection", value: "+70%" },
            { label: "Customer Impact", value: "-50%" },
            { label: "Incident Severity", value: "-40%" },
          ],
          businessImpact: {
            roi: "250%",
            savings: "Reduced customer impact",
            benefit: "Proactive detection",
            metric: "Alert Coverage",
            metricValue: ">95%",
          },
        },
      });
    }

    return recommendations.slice(0, 3);
  }

  /**
   * Build fallback insights from data when LLM fails
   * Respects user intent for prioritization
   * Now includes recommendations for each insight
   */
  private buildDynamicInsightsFromData(
    dataFrame: OperationalDataFrame,
    intent: OperationalQuestionIntent
  ): Top3InsightsResult {
    console.log(`[OperationalAnalysisService] Building fallback insights for intent: ${intent}`);

    const insights: Top3Insight[] = [];

    // Intent-specific primary insight
    switch (intent) {
      case "mttr":
        insights.push({
          id: 1,
          title: dataFrame.mttr_meets_sla ? "MTTR Within Target" : "MTTR Exceeds Target",
          description: `Mean Time to Recovery is ${dataFrame.mttr_minutes} minutes against a target of ${dataFrame.sla_mttr_target} minutes. ${dataFrame.mttr_meets_sla ? "Recovery processes are efficient." : `Consider reviewing escalation procedures and runbooks to reduce recovery time by ${dataFrame.mttr_minutes - dataFrame.sla_mttr_target} minutes.`}`,
          severity: dataFrame.mttr_meets_sla ? "info" : dataFrame.mttr_minutes > 120 ? "critical" : "high",
          icon: "clock",
        });
        break;

      case "mtta":
        insights.push({
          id: 1,
          title: dataFrame.mtta_meets_sla ? "MTTA Within Target" : "MTTA Needs Improvement",
          description: `Mean Time to Acknowledge is ${dataFrame.mtta_minutes} minutes against a target of ${dataFrame.sla_mtta_target} minutes. ${dataFrame.mtta_meets_sla ? "Alert response is effective." : `Review alerting configurations and on-call schedules to reduce acknowledgment time by ${dataFrame.mtta_minutes - dataFrame.sla_mtta_target} minutes.`}`,
          severity: dataFrame.mtta_meets_sla ? "info" : dataFrame.mtta_minutes > 30 ? "high" : "medium",
          icon: "clock",
        });
        break;

      case "incidents":
        insights.push({
          id: 1,
          title: `${dataFrame.total_incidents_30d} Incidents in ${dataFrame.period_days} Days`,
          description: `${dataFrame.p1_critical} critical (P1), ${dataFrame.p2_high} high (P2), and ${dataFrame.p3_medium + dataFrame.p4_low} medium/low incidents. ${dataFrame.p1_critical > 0 ? "Focus on root cause analysis for P1 incidents to prevent recurrence." : "No critical incidents - maintain monitoring and prevention practices."}`,
          severity: dataFrame.p1_critical > 0 ? "critical" : dataFrame.p2_high > 3 ? "high" : "info",
          icon: "warning",
        });
        break;

      case "uptime":
        insights.push({
          id: 1,
          title: dataFrame.uptime_meets_sla ? "Uptime Meets SLA" : "Uptime Below Target",
          description: `System availability is ${dataFrame.uptime_percent.toFixed(2)}% against a target of ${dataFrame.sla_uptime_target}%. ${dataFrame.total_downtime_hours > 0 ? `Total downtime: ${dataFrame.total_downtime_hours.toFixed(1)} hours.` : "No recorded downtime."} ${dataFrame.uptime_meets_sla ? "Availability targets are being met." : "Investigate root causes of downtime to improve availability."}`,
          severity: dataFrame.uptime_meets_sla ? "info" : dataFrame.uptime_percent < 99.0 ? "critical" : "high",
          icon: "server",
        });
        break;

      case "sla":
        const slasMetCount = [dataFrame.uptime_meets_sla, dataFrame.mttr_meets_sla, dataFrame.mtta_meets_sla].filter(Boolean).length;
        insights.push({
          id: 1,
          title: slasMetCount === 3 ? "All SLAs Compliant" : `${3 - slasMetCount} SLA Gap(s)`,
          description: `SLA Status: Uptime ${dataFrame.uptime_meets_sla ? "✓" : "✗"} (${dataFrame.uptime_percent.toFixed(1)}%), MTTR ${dataFrame.mttr_meets_sla ? "✓" : "✗"} (${dataFrame.mttr_minutes}m), MTTA ${dataFrame.mtta_meets_sla ? "✓" : "✗"} (${dataFrame.mtta_minutes}m). ${slasMetCount < 3 ? "Prioritize addressing non-compliant SLAs to meet service commitments." : "Continue monitoring to maintain compliance."}`,
          severity: slasMetCount === 3 ? "info" : slasMetCount === 0 ? "critical" : "high",
          icon: "shield",
        });
        break;

      case "p1_critical":
        insights.push({
          id: 1,
          title: dataFrame.p1_critical === 0 ? "No Critical Incidents" : `${dataFrame.p1_critical} Critical Incident(s)`,
          description: dataFrame.p1_critical === 0
            ? `No P1 critical incidents in the last ${dataFrame.period_days} days. Maintain proactive monitoring and incident prevention practices.`
            : `${dataFrame.p1_critical} P1 critical incidents recorded. Average recovery time was ${dataFrame.mttr_minutes} minutes. Conduct post-incident reviews and implement preventive measures.`,
          severity: dataFrame.p1_critical > 0 ? "critical" : "info",
          icon: dataFrame.p1_critical > 0 ? "warning" : "shield",
        });
        break;

      default:
        // General overview - start with most impactful metric
        if (!dataFrame.uptime_meets_sla) {
          insights.push({
            id: 1,
            title: "Availability Below Target",
            description: `System uptime is ${dataFrame.uptime_percent.toFixed(2)}% against a ${dataFrame.sla_uptime_target}% target. ${dataFrame.total_downtime_hours.toFixed(1)} hours of downtime recorded. Investigate incident patterns to improve reliability.`,
            severity: "high",
            icon: "server",
          });
        } else if (dataFrame.p1_critical > 0) {
          insights.push({
            id: 1,
            title: `${dataFrame.p1_critical} Critical Incident(s)`,
            description: `${dataFrame.p1_critical} P1 incidents with MTTR of ${dataFrame.mttr_minutes} minutes. Focus on root cause analysis and runbook improvements to reduce impact of critical incidents.`,
            severity: "critical",
            icon: "warning",
          });
        } else {
          insights.push({
            id: 1,
            title: "Operational Health Summary",
            description: `${dataFrame.uptime_percent.toFixed(2)}% uptime with ${dataFrame.total_incidents_30d} incidents. MTTR: ${dataFrame.mttr_minutes}m, MTTA: ${dataFrame.mtta_minutes}m. ${[dataFrame.uptime_meets_sla, dataFrame.mttr_meets_sla, dataFrame.mtta_meets_sla].filter(Boolean).length}/3 SLAs met.`,
            severity: "info",
            icon: "shield",
          });
        }
    }

    // Add secondary insights based on data patterns
    if (insights.length < 3 && !dataFrame.mttr_meets_sla && intent !== "mttr") {
      insights.push({
        id: insights.length + 1,
        title: "Recovery Time Opportunity",
        description: `MTTR of ${dataFrame.mttr_minutes} minutes exceeds the ${dataFrame.sla_mttr_target} minute target. Consider implementing automated remediation, improving documentation, or enhancing escalation processes.`,
        severity: dataFrame.mttr_minutes > 120 ? "high" : "medium",
        icon: "clock",
      });
    }

    if (insights.length < 3 && !dataFrame.mtta_meets_sla && intent !== "mtta") {
      insights.push({
        id: insights.length + 1,
        title: "Response Time Gap",
        description: `MTTA of ${dataFrame.mtta_minutes} minutes exceeds the ${dataFrame.sla_mtta_target} minute target. Review alerting thresholds, notification channels, and on-call rotation effectiveness.`,
        severity: dataFrame.mtta_minutes > 30 ? "high" : "medium",
        icon: "clock",
      });
    }

    if (insights.length < 3 && dataFrame.p2_high > 3 && intent !== "incidents") {
      insights.push({
        id: insights.length + 1,
        title: "High Severity Incident Pattern",
        description: `${dataFrame.p2_high} high-severity (P2) incidents in ${dataFrame.period_days} days. Analyze common patterns to identify systemic issues and implement preventive measures.`,
        severity: "medium",
        icon: "trending",
      });
    }

    // Fill remaining slots with general insights
    if (insights.length < 3) {
      const slasMetCount2 = [dataFrame.uptime_meets_sla, dataFrame.mttr_meets_sla, dataFrame.mtta_meets_sla].filter(Boolean).length;
      if (slasMetCount2 === 3) {
        insights.push({
          id: insights.length + 1,
          title: "Strong Operational Posture",
          description: `All 3 SLAs are being met. Uptime: ${dataFrame.uptime_percent.toFixed(2)}%, MTTR: ${dataFrame.mttr_minutes}m, MTTA: ${dataFrame.mtta_minutes}m. Continue monitoring and proactive maintenance practices.`,
          severity: "info",
          icon: "shield",
        });
      } else {
        insights.push({
          id: insights.length + 1,
          title: "SLA Improvement Focus",
          description: `${slasMetCount2}/3 SLAs currently met. Prioritize: ${!dataFrame.uptime_meets_sla ? "Uptime" : ""} ${!dataFrame.mttr_meets_sla ? "MTTR" : ""} ${!dataFrame.mtta_meets_sla ? "MTTA" : ""} improvements to achieve full compliance.`,
          severity: "medium",
          icon: "fix",
        });
      }
    }

    // Ensure exactly 3 insights
    while (insights.length < 3) {
      insights.push({
        id: insights.length + 1,
        title: "Continue Monitoring",
        description: `Maintain current operational practices and monitoring. Review metrics regularly to identify optimization opportunities.`,
        severity: "info",
        icon: "trending",
      });
    }

    // Add recommendations to each insight
    const insightsWithRecommendations: Top3Insight[] = insights.slice(0, 3).map((insight) => ({
      ...insight,
      recommendations: this.generateDefaultRecommendations(dataFrame, insight),
    }));

    const totalRecs = insightsWithRecommendations.reduce((sum, i) => sum + (i.recommendations?.length || 0), 0);
    console.log(`[OperationalAnalysisService] ✓ Generated ${insightsWithRecommendations.length} fallback insights with ${totalRecs} recommendations`);

    return {
      insights: insightsWithRecommendations,
      generatedAt: new Date().toISOString(),
      model: "fallback",
    };
  }

  /**
   * Cleanup resources (close database connections)
   */
  async cleanup(): Promise<void> {
    console.log("[OperationalAnalysisService] Cleaning up resources...");
    // Close any database clients if added later
    OperationalAnalysisService.instance = null;
  }

  /**
   * Static cleanup method for singleton
   */
  static async cleanupAll(): Promise<void> {
    if (OperationalAnalysisService.instance) {
      await OperationalAnalysisService.instance.cleanup();
    }
  }
}

// Export singleton getter
export function getOperationalAnalysisService(): OperationalAnalysisService {
  return OperationalAnalysisService.getInstance();
}
