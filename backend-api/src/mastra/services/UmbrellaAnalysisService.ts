/**
 * UmbrellaAnalysisService - Analyzes DNS security metrics from Cisco Umbrella using LLM
 *
 * This service:
 * 1. Processes Umbrella DNS security metrics (coverage, compliance, threats)
 * 2. Converts the data to a structured format for LLM analysis
 * 3. Generates dynamic, question-aware insights based on user intent
 */

import { generateText } from "ai";
import { getModelForAgent } from "../agents/agents";
import type { SupportedModel } from "../api/apiSchema";
import { getMsgHist } from "../api/handler";
import { withTimeout, TimeoutError } from "../utils/timeoutWrapper";

// =============================================================================
// SESSION CONTEXT (shared pattern with OperationalAnalysisService)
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
 * Types of questions users might ask about Umbrella DNS security
 */
export type UmbrellaQuestionIntent =
  | "coverage"        // Questions about endpoint deployment coverage
  | "compliance"      // Questions about client version compliance
  | "threats"         // Questions about blocked domains, malicious activity
  | "dga"             // Questions about DGA (Domain Generation Algorithm) domains
  | "categories"      // Questions about security categories
  | "inactive"        // Questions about inactive/offline endpoints
  | "trends"          // Questions about trends over time
  | "comparison"      // Questions comparing metrics
  | "staleness"       // Questions about stale devices, last sync, freshness
  | "os_version"      // Questions about Windows 11/10, macOS versions
  | "swg"             // Questions about Secure Web Gateway status
  | "general";        // General Umbrella overview

/**
 * Classify user question to determine what type of insights to prioritize
 */
export function classifyUmbrellaQuestionIntent(question: string): UmbrellaQuestionIntent {
  const q = question.toLowerCase();

  // Staleness-related keywords (check before coverage since "stale" is specific)
  if (q.includes("stale") || q.includes("last sync") || q.includes("check-in") ||
      q.includes("freshness") || q.includes("haven't synced") || q.includes("not synced") ||
      q.includes("days since")) {
    return "staleness";
  }

  // OS version-related keywords
  if (q.includes("windows 11") || q.includes("windows 10") || q.includes("os version") ||
      q.includes("macos 15") || q.includes("macos 14") || q.includes("os breakdown") ||
      q.includes("operating system version")) {
    return "os_version";
  }

  // SWG-related keywords
  if (q.includes("swg") || q.includes("secure web gateway") || q.includes("web gateway") ||
      q.includes("web inspection") || q.includes("https inspection")) {
    return "swg";
  }

  // Coverage-related keywords
  if (q.includes("coverage") || q.includes("deploy") || q.includes("install") ||
      q.includes("endpoint") || q.includes("rollout") || q.includes("adoption")) {
    return "coverage";
  }

  // Compliance-related keywords
  if (q.includes("compliance") || q.includes("version") || q.includes("outdated") ||
      q.includes("update") || q.includes("client version") || q.includes("patch")) {
    return "compliance";
  }

  // Threat-related keywords
  if (q.includes("threat") || q.includes("block") || q.includes("malicious") ||
      q.includes("malware") || q.includes("phishing") || q.includes("domain")) {
    return "threats";
  }

  // DGA-related keywords
  if (q.includes("dga") || q.includes("domain generation") || q.includes("algorith") ||
      q.includes("suspicious domain") || q.includes("generated domain")) {
    return "dga";
  }

  // Category-related keywords
  if (q.includes("categor") || q.includes("security category") || q.includes("uncategoriz") ||
      q.includes("classification") || q.includes("content filter")) {
    return "categories";
  }

  // Inactive/offline-related keywords
  if (q.includes("inactive") || q.includes("offline") || q.includes("off state") ||
      q.includes("not connected") || q.includes("disconnected") || q.includes("unprotected")) {
    return "inactive";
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

// Umbrella data frame structure for LLM analysis
export interface UmbrellaDataFrame {
  // Deployment coverage
  coverage_percent: number;
  version_compliance_percent: number;
  total_endpoints: number;
  active_endpoints: number;
  inactive_endpoints: number;
  off_count: number;
  off_percent: number;

  // Network protection
  swg_coverage_percent: number;
  protected_networks: number;
  blocked_domains_total: number;
  security_categories_count: number;

  // Threat landscape
  malicious_domains: number;
  uncategorized_domains: number;
  critical_categories_count: number;
  high_dga_domains: number;

  // Targets
  coverage_target: number;    // 95
  compliance_target: number;  // 90

  // Version info
  latest_client_version: string;

  // Enriched: OS version detail
  os_version_detail: string;
  // Enriched: Staleness
  stale_over_30d: number;
  // Enriched: Protection drift
  protection_lost_count: number;
  // Enriched: SWG breakdown
  swg_off_count: number;
  swg_na_count: number;
  // Enriched: Content categories
  content_categories_count: number;
  // Enriched: Allow lists
  allow_lists_count: number;
  // Enriched: Data age
  data_age_hours: number;
}

// =============================================================================
// RECOMMENDATION TYPE DEFINITIONS (Same pattern as OperationalAnalysisService)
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
    labels: string[];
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

const TOP_3_INSIGHTS_SYSTEM_PROMPT = `You are a DNS security analyst specializing in Cisco Umbrella deployment, endpoint compliance, and threat intelligence. Your role is to analyze Umbrella data and provide actionable insights focused on deployment coverage, version compliance, and threat landscape.

## Analysis Dimensions (3 Core Dimensions)
Analyze the data across these dimensions:

### 1. Deployment Coverage
- Endpoint coverage percentage vs target
- Active vs inactive endpoints
- Off-state device count and percentage
- Network protection breadth

### 2. Version Compliance
- Client version currency and update status
- Outdated endpoint count
- Compliance percentage vs target
- Patch management effectiveness

### 3. Threat Landscape
- Blocked domains total and trends
- Malicious domain detections
- Uncategorized domain risk

### 4. Device Health & Freshness
- Device staleness (% synced in 24h vs stale >30 days)
- Protection drift (devices that lost Encrypted status)
- SWG status breakdown (Protected vs Off vs N/A)

### 5. Policy Breadth
- Destination list coverage (block + allow + policy)
- Category coverage (security + content + other)
- Balance of blocking vs allowing
- DGA (Domain Generation Algorithm) domain scores
- Critical security category triggers

## Cross-Dimensional Pattern Recognition
Identify patterns that emerge ONLY when looking across dimensions:
- Example: "85% coverage with 12 malicious domains means 15% of endpoints are unprotected against active threats"
- Example: "Low compliance (82%) combined with high DGA domains suggests outdated clients miss new threat signatures"
- Example: "50 inactive endpoints with rising blocked domains indicates expanding attack surface"
- Example: "High coverage but many uncategorized domains may indicate policy gaps rather than deployment gaps"

## Output Requirements
Return EXACTLY 3 insights as a JSON array. Each insight MUST:
1. Identify a specific cross-dimensional pattern (combining 2+ dimensions)
2. Include concrete numbers from the data (counts, percentages)
3. Provide a SPECIFIC, MEASURABLE action with expected impact
4. Reference targets when relevant
5. Include 2-3 actionable recommendations with "Explore Scenario" data

## CRITICAL: Description Format (DETAILED - 60-100 words)
Each description MUST follow this structure:
1. **Pattern Statement** (1-2 sentences): State the cross-dimensional pattern with specific numbers
2. **Impact Analysis** (1 sentence): Explain what this means for DNS security posture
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
          "current": { "Coverage": "85%", "Compliance": "82%", "Blocked Domains": "1500", "Off Devices": "50" },
          "projected": { "Coverage": "97%", "Compliance": "95%", "Blocked Domains": "1200", "Off Devices": "10" },
          "projectionData": { "labels": ["Current", "Week +1", "Week +2", "Week +3"], "current": [85, 85, 85, 85], "projected": [85, 90, 94, 97] },
          "investment": [
            { "label": "Investment Item 1", "value": "Cost/Effort" }
          ],
          "improvements": [
            { "label": "Improvement 1", "value": "+X%" }
          ],
          "businessImpact": {
            "roi": "ROI Value",
            "savings": "What is saved",
            "benefit": "Key benefit",
            "metric": "Primary KPI",
            "metricValue": "Target Value"
          }
        }
      }
    ]
  }
]

## CRITICAL: "current" and "projected" Key Names
Use descriptive keys that match DNS security context:
- GOOD: { "Coverage": "85%", "Compliance": "82%", "Blocked Domains": "1500", "Off Devices": "50" }
- BAD: { "metric1": "85", "metric2": "82%", "metric3": "1500", "metric4": "50" }

Recommended key names for Umbrella scenarios:
- "Coverage" or "Endpoint Coverage" - for deployment coverage percentage
- "Compliance" or "Version Compliance" - for client version compliance
- "Off Devices" or "Inactive Endpoints" - for offline/off-state counts
- "Blocked Domains" - for total blocked domains
- "Malicious Domains" - for detected malicious domains
- "DGA Domains" - for DGA-scored domains
- "Uncategorized" - for uncategorized domain count
- "Critical Categories" - for critical security categories

## CRITICAL: Recommendations Types
Use these data-driven recommendation types:

### For Coverage Issues:
- "Accelerate Endpoint Deployment": Push Umbrella client to unprotected endpoints
- "Remediate Offline Devices": Investigate and bring off-state devices back online
- "Network Policy Enforcement": Enforce DNS routing through Umbrella for all networks

### For Compliance Issues:
- "Automated Client Update Campaign": Deploy latest Umbrella client version
- "Compliance Enforcement Policy": Block non-compliant endpoints from network
- "Version Monitoring Dashboard": Track compliance trends in real-time

### For Threat Issues:
- "Malicious Domain Response Plan": Investigate and block malicious domain sources
- "Uncategorized Domain Review": Classify and policy uncategorized domains
- "DGA Detection Enhancement": Tune DGA scoring and response thresholds
- "Security Category Audit": Review and update security category policies

## Icon Guide
- "warning": Critical issues - coverage < 90%, malicious domains > 5, critical categories > 5
- "shield": Security posture - compliance status, threat landscape health
- "server": Deployment/infrastructure - endpoint counts, network coverage
- "trending": Trend patterns - improvement/degradation indicators
- "clock": Time-based - version currency, outdated client age
- "fix": Remediation focus - action-oriented recommendations

## Severity Guide
- "critical": Immediate action - coverage < 90%, compliance < 87%, malicious domains > 0 AND critical categories > 5
- "high": Priority action - coverage < 95%, compliance < 90%, any malicious domains detected
- "medium": Scheduled action - moderate gaps, optimization opportunities
- "info": Monitoring/positive - meeting targets, stable posture`;

// =============================================================================
// SERVICE IMPLEMENTATION
// =============================================================================

export class UmbrellaAnalysisService {
  private static instance: UmbrellaAnalysisService | null = null;

  constructor() {}

  /**
   * Get singleton instance
   */
  static getInstance(): UmbrellaAnalysisService {
    if (!UmbrellaAnalysisService.instance) {
      console.log("[UmbrellaAnalysisService] Initializing singleton instance...");
      UmbrellaAnalysisService.instance = new UmbrellaAnalysisService();
    }
    return UmbrellaAnalysisService.instance;
  }

  /**
   * Convert raw Umbrella metrics to DataFrame structure.
   * Extracts data from raw MCP tool responses and computes derived metrics.
   */
  convertToDataFrame(rawData: any): UmbrellaDataFrame {
    const totalEndpoints = rawData.total_endpoints ?? rawData.totalEndpoints ?? 0;
    const activeEndpoints = rawData.active_endpoints ?? rawData.activeEndpoints ?? 0;
    const inactiveEndpoints = rawData.inactive_endpoints ?? rawData.inactiveEndpoints ?? (totalEndpoints - activeEndpoints);
    const offCount = rawData.off_count ?? rawData.offCount ?? inactiveEndpoints;

    const coveragePercent = totalEndpoints > 0
      ? rawData.coverage_percent ?? rawData.coveragePercent ?? Math.round((activeEndpoints / totalEndpoints) * 100 * 100) / 100
      : 0;

    const offPercent = totalEndpoints > 0
      ? rawData.off_percent ?? rawData.offPercent ?? Math.round((offCount / totalEndpoints) * 100 * 100) / 100
      : 0;

    const compliancePercent = rawData.version_compliance_percent
      ?? rawData.versionCompliancePercent
      ?? rawData.compliance_percent
      ?? 0;

    return {
      // Deployment coverage
      coverage_percent: coveragePercent,
      version_compliance_percent: compliancePercent,
      total_endpoints: totalEndpoints,
      active_endpoints: activeEndpoints,
      inactive_endpoints: inactiveEndpoints,
      off_count: offCount,
      off_percent: offPercent,

      // Network protection
      swg_coverage_percent: rawData.swg_coverage_percent ?? rawData.swgCoveragePercent ?? 0,
      protected_networks: rawData.protected_networks ?? rawData.protectedNetworks ?? 0,
      blocked_domains_total: rawData.blocked_domains_total ?? rawData.blockedDomainsTotal ?? 0,
      security_categories_count: rawData.security_categories_count ?? rawData.securityCategoriesCount ?? 0,

      // Threat landscape
      malicious_domains: rawData.malicious_domains ?? rawData.maliciousDomains ?? 0,
      uncategorized_domains: rawData.uncategorized_domains ?? rawData.uncategorizedDomains ?? 0,
      critical_categories_count: rawData.critical_categories_count ?? rawData.criticalCategoriesCount ?? 0,
      high_dga_domains: rawData.high_dga_domains ?? rawData.highDgaDomains ?? 0,

      // Targets
      coverage_target: rawData.coverage_target ?? 95,
      compliance_target: rawData.compliance_target ?? 90,

      // Version info
      latest_client_version: rawData.latest_client_version ?? rawData.latestClientVersion ?? "unknown",

      // Enriched fields
      os_version_detail: (() => {
        const osv = rawData.os_version_distribution;
        if (osv && typeof osv === "object") {
          return Object.entries(osv).slice(0, 5).map(([k, v]) => `${k}: ${v}`).join(", ");
        }
        return "Unknown";
      })(),
      stale_over_30d: rawData.staleness_distribution?.stale_over_30d ?? 0,
      protection_lost_count: rawData.protection_lost_count ?? 0,
      swg_off_count: rawData.swg_distribution?.off ?? 0,
      swg_na_count: rawData.swg_distribution?.na ?? 0,
      content_categories_count: rawData.content_categories_count ?? 0,
      allow_lists_count: rawData.allow_lists_count ?? 0,
      data_age_hours: rawData.last_sync_run?.started_at
        ? Math.round((Date.now() - new Date(rawData.last_sync_run.started_at).getTime()) / 3600000)
        : -1,
    };
  }

  /**
   * Get intent-specific instructions for LLM
   */
  private getIntentSpecificInstructions(intent: UmbrellaQuestionIntent, dataFrame: UmbrellaDataFrame): string {
    switch (intent) {
      case "coverage":
        return `
## USER FOCUS: DEPLOYMENT COVERAGE
The user is specifically asking about Umbrella deployment coverage. PRIORITIZE:
1. Current coverage of ${dataFrame.coverage_percent}% vs target of ${dataFrame.coverage_target}%
2. ${dataFrame.inactive_endpoints} inactive and ${dataFrame.off_count} off-state endpoints
3. Gap analysis: ${dataFrame.total_endpoints - dataFrame.active_endpoints} unprotected endpoints
4. Specific recommendations to increase deployment

Focus your top insight on coverage gaps and deployment acceleration.`;

      case "compliance":
        return `
## USER FOCUS: VERSION COMPLIANCE
The user is specifically asking about client version compliance. PRIORITIZE:
1. Current compliance of ${dataFrame.version_compliance_percent}% vs target of ${dataFrame.compliance_target}%
2. Latest client version: ${dataFrame.latest_client_version}
3. Impact of non-compliant endpoints on threat protection
4. Specific recommendations for version update campaigns

Focus your top insight on compliance status and update strategies.`;

      case "threats":
        return `
## USER FOCUS: THREAT LANDSCAPE
The user is asking about threats and blocked domains. PRIORITIZE:
1. Total blocked domains: ${dataFrame.blocked_domains_total}
2. Malicious domains detected: ${dataFrame.malicious_domains}
3. Uncategorized domains: ${dataFrame.uncategorized_domains}
4. Critical security categories triggered: ${dataFrame.critical_categories_count}

Focus your top insight on active threat indicators and mitigation.`;

      case "dga":
        return `
## USER FOCUS: DGA DOMAINS
The user is asking about Domain Generation Algorithm threats. PRIORITIZE:
1. High DGA-scored domains: ${dataFrame.high_dga_domains}
2. Correlation with malicious domains: ${dataFrame.malicious_domains}
3. DGA as an indicator of botnet/malware activity
4. Recommendations for DGA detection tuning

Focus your top insight on DGA threat patterns and response.`;

      case "categories":
        return `
## USER FOCUS: SECURITY CATEGORIES
The user is asking about security categories. PRIORITIZE:
1. Total security categories: ${dataFrame.security_categories_count}
2. Critical categories: ${dataFrame.critical_categories_count}
3. Uncategorized domains: ${dataFrame.uncategorized_domains}
4. Policy coverage and category management

Focus your top insight on category coverage and policy recommendations.`;

      case "inactive":
        return `
## USER FOCUS: INACTIVE/OFFLINE ENDPOINTS
The user is asking about inactive or offline endpoints. PRIORITIZE:
1. Inactive endpoints: ${dataFrame.inactive_endpoints}
2. Off-state devices: ${dataFrame.off_count} (${dataFrame.off_percent}%)
3. Impact on overall coverage: ${dataFrame.coverage_percent}%
4. Remediation strategies for bringing devices online

Focus your top insight on inactive endpoint remediation.`;

      case "trends":
        return `
## USER FOCUS: SECURITY TRENDS
The user is asking about trends over time. PRIORITIZE:
1. Current coverage and compliance trajectory
2. Threat landscape direction
3. Deployment progress indicators
4. Recommendations for sustained improvement

Focus your top insight on trend analysis and trajectory optimization.`;

      case "comparison":
        return `
## USER FOCUS: METRIC COMPARISON
The user wants to compare metrics. PRIORITIZE:
1. Coverage vs compliance relationship
2. Threat volume vs protection coverage
3. Active vs inactive endpoint balance
4. Cross-metric optimization opportunities

Focus your top insight on metric relationships and balanced improvement.`;

      case "staleness":
        return `
## USER FOCUS: DEVICE FRESHNESS
The user is asking about stale or unsynced devices. PRIORITIZE:
1. ${dataFrame.stale_over_30d} devices stale >30 days — likely offline permanently
2. Protection drift: ${dataFrame.protection_lost_count} devices lost protection (Encrypted→Off)
3. Devices synced in 24h show normal check-in behavior
4. Remediation: investigate stale devices, re-enable drifted agents, consider decommissioning

Focus your top insight on device freshness and stale device remediation.`;

      case "swg":
        return `
## USER FOCUS: SECURE WEB GATEWAY
The user is asking about SWG status. PRIORITIZE:
1. SWG breakdown: ${dataFrame.swg_off_count} off, ${dataFrame.swg_na_count} N/A
2. SWG coverage: ${dataFrame.swg_coverage_percent}% (target 90%)
3. Devices with SWG Off have DNS-only filtering — no encrypted traffic inspection
4. N/A devices may need agent upgrade for SWG support

Focus your top insight on SWG coverage gaps and remediation strategies.`;

      case "os_version":
        return `
## USER FOCUS: OS VERSION DISTRIBUTION
The user is asking about operating system versions. PRIORITIZE:
1. OS breakdown: ${dataFrame.os_version_detail}
2. Windows 10 devices may not support latest Umbrella agent features (EOL Oct 2025)
3. macOS version compatibility for agent updates
4. Consider OS-specific deployment strategies

Focus your top insight on OS fleet composition and compatibility risks.`;

      default:
        return `
## GENERAL UMBRELLA OVERVIEW
Provide a balanced analysis across all DNS security dimensions:
1. Deployment coverage and compliance status
2. Threat landscape and blocked domain activity
3. Endpoint health and off-state device management
4. Overall DNS security posture

Provide insights that give a comprehensive view of Umbrella protection.`;
    }
  }

  /**
   * Generate TOP 3 INSIGHTS for UI display with question awareness
   */
  async generateTop3Insights(
    dataFrame: UmbrellaDataFrame,
    sessionContext?: SessionContext,
    modelName: SupportedModel = "gemini-2.5-flash"
  ): Promise<Top3InsightsResult> {
    console.log(`[UmbrellaAnalysisService] Generating top 3 insights with model: ${modelName}`);

    // Classify user question intent
    const userQuestion = sessionContext?.userQuestion || "";
    const intent = userQuestion ? classifyUmbrellaQuestionIntent(userQuestion) : "general";
    console.log(`[UmbrellaAnalysisService] Question intent: ${intent} (question: "${userQuestion.substring(0, 50)}...")`);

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

    const coverageMeetTarget = dataFrame.coverage_percent >= dataFrame.coverage_target;
    const complianceMeetTarget = dataFrame.version_compliance_percent >= dataFrame.compliance_target;
    const notInstalledCount = dataFrame.total_endpoints - dataFrame.active_endpoints;
    const outdatedCount = Math.round(dataFrame.total_endpoints * (100 - dataFrame.version_compliance_percent) / 100);

    const userPrompt = `
Analyze this Cisco Umbrella DNS security data and provide EXACTLY 3 cross-dimensional insights:

## DIMENSION 1: DEPLOYMENT COVERAGE
- Endpoint Coverage: ${dataFrame.coverage_percent}% ${coverageMeetTarget ? "✅ MEETS TARGET" : "⚠️ BELOW TARGET"}
- Coverage Target: ${dataFrame.coverage_target}%
- Total Endpoints: ${dataFrame.total_endpoints}
- Active Endpoints: ${dataFrame.active_endpoints}
- Inactive Endpoints: ${dataFrame.inactive_endpoints}
- Off-State Devices: ${dataFrame.off_count} (${dataFrame.off_percent}%)
- Not Installed: ${notInstalledCount}
- SWG Coverage: ${dataFrame.swg_coverage_percent}%
- Protected Networks: ${dataFrame.protected_networks}

## DIMENSION 2: VERSION COMPLIANCE
- Version Compliance: ${dataFrame.version_compliance_percent}% ${complianceMeetTarget ? "✅ MEETS TARGET" : "⚠️ BELOW TARGET"}
- Compliance Target: ${dataFrame.compliance_target}%
- Latest Client Version: ${dataFrame.latest_client_version}
- Outdated Endpoints: ${outdatedCount}
- Assessment: ${dataFrame.version_compliance_percent >= 95 ? "EXCELLENT" : dataFrame.version_compliance_percent >= 90 ? "GOOD" : dataFrame.version_compliance_percent >= 87 ? "NEEDS IMPROVEMENT" : "CRITICAL"}

## DIMENSION 3: THREAT LANDSCAPE
- Blocked Domains Total: ${dataFrame.blocked_domains_total}
- Malicious Domains Detected: ${dataFrame.malicious_domains} ${dataFrame.malicious_domains > 0 ? "⚠️ ACTIVE THREATS" : "✅ NO MALICIOUS"}
- Uncategorized Domains: ${dataFrame.uncategorized_domains}
- Security Categories: ${dataFrame.security_categories_count}
- Critical Categories Triggered: ${dataFrame.critical_categories_count}
- High DGA-Scored Domains: ${dataFrame.high_dga_domains}

${intentInstructions}
${sessionHistory}

${userQuestion ? `## USER'S CURRENT QUESTION
"${userQuestion}"

Make sure your insights directly address this question while incorporating cross-dimensional analysis.` : ""}

## CROSS-DIMENSIONAL ANALYSIS REQUIRED (Priority Order)
Analyze these patterns:
1. **Exposure Risk**: ${dataFrame.coverage_percent}% coverage with ${dataFrame.malicious_domains} malicious domains = ${notInstalledCount} unprotected endpoints
2. **Compliance-Threat Gap**: ${dataFrame.version_compliance_percent}% compliance with ${dataFrame.high_dga_domains} DGA domains (outdated clients miss signatures)
3. **Inactive Risk Surface**: ${dataFrame.off_count} off-state devices with ${dataFrame.blocked_domains_total} blocked domains
4. **Category Coverage**: ${dataFrame.security_categories_count} categories with ${dataFrame.uncategorized_domains} uncategorized domains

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
        { timeoutMs: 30000, operationName: "UmbrellaTop3Insights" }
      );

      console.log(`[UmbrellaAnalysisService] Top 3 insights generated`);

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
            if (!scenario.projectionData?.current?.length || !scenario.projectionData?.projected?.length) {
              console.log(`[UmbrellaAnalysisService] Recommendation "${rec.title}" has empty projectionData`);
              return false;
            }
            if (!scenario.current || Object.keys(scenario.current).length === 0) {
              console.log(`[UmbrellaAnalysisService] Recommendation "${rec.title}" has empty current state`);
              return false;
            }
            return true;
          });

          // If we don't have enough valid recommendations, generate fallback ones
          let finalRecommendations: InsightRecommendation[];
          if (validRecommendations.length >= 2) {
            finalRecommendations = validRecommendations.slice(0, 3);
          } else if (recommendations.length > 0 && validRecommendations.length > 0) {
            const fallbackRecs = this.generateDefaultRecommendations(dataFrame, item);
            finalRecommendations = [...validRecommendations, ...fallbackRecs].slice(0, 3);
            console.log(`[UmbrellaAnalysisService] Mixed ${validRecommendations.length} valid LLM recs with ${fallbackRecs.length} fallback recs`);
          } else {
            finalRecommendations = this.generateDefaultRecommendations(dataFrame, item);
            console.log(`[UmbrellaAnalysisService] Using fallback recommendations (LLM returned empty scenarios)`);
          }

          return {
            id: index + 1,
            title: item.title || `Insight ${index + 1}`,
            description: item.description || "No description available",
            severity: item.severity || "info",
            icon: item.icon || "shield",
            recommendations: finalRecommendations,
          };
        });

        const totalRecs = insights.reduce((sum, i) => sum + (i.recommendations?.length || 0), 0);
        console.log(`[UmbrellaAnalysisService] Generated ${insights.length} insights with ${totalRecs} recommendations`);

        return {
          insights,
          generatedAt: new Date().toISOString(),
          model: modelName,
        };
      }

      // Fallback if parsing fails
      console.warn(`[UmbrellaAnalysisService] Failed to parse LLM response, using fallback`);
      return this.buildDynamicInsightsFromData(dataFrame);

    } catch (error: any) {
      if (error instanceof TimeoutError) {
        console.error(`[UmbrellaAnalysisService] LLM call timed out after 30000ms`);
        return this.buildDynamicInsightsFromData(dataFrame);
      }
      console.error(`[UmbrellaAnalysisService] Top 3 insights generation failed:`, error.message);
      return this.buildDynamicInsightsFromData(dataFrame);
    }
  }

  /**
   * Generate default recommendations when LLM doesn't provide them.
   * Creates data-driven recommendations based on the insight type and Umbrella metrics.
   */
  private generateDefaultRecommendations(
    dataFrame: UmbrellaDataFrame,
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
      const labels: string[] = ["Current"];
      const currentTrend: number[] = [Math.round(current)];
      const projectedTrend: number[] = [Math.round(current)];
      const step = (target - current) / weeks;

      for (let i = 1; i <= weeks; i++) {
        labels.push(`Week +${i}`);
        currentTrend.push(Math.round(current)); // Current stays flat
        projectedTrend.push(Math.round(current + step * i));
      }
      return { labels, current: currentTrend, projected: projectedTrend };
    };

    const notInstalledCount = dataFrame.total_endpoints - dataFrame.active_endpoints;

    // Coverage-related recommendations
    if (title.includes("coverage") || title.includes("deploy") || title.includes("endpoint") ||
        title.includes("off") || description.includes("coverage") ||
        dataFrame.coverage_percent < dataFrame.coverage_target) {
      recommendations.push({
        title: "Accelerate Endpoint Deployment",
        impact: "HIGH",
        details: `Push Umbrella client to ${notInstalledCount} unprotected endpoints. Current coverage is ${dataFrame.coverage_percent}% against a target of ${dataFrame.coverage_target}%. Closing this gap eliminates DNS-layer exposure for all managed devices.`,
        metrics: [
          { label: "Current Coverage", value: `${dataFrame.coverage_percent}%` },
          { label: "Target Coverage", value: `${dataFrame.coverage_target}%` },
          { label: "Unprotected Endpoints", value: `${notInstalledCount}` },
        ],
        scenario: {
          title: "Full Endpoint Deployment Campaign",
          timeline: "Next 4 Weeks",
          current: {
            "Coverage": `${dataFrame.coverage_percent}%`,
            "Unprotected": `${notInstalledCount} devices`,
            "Off Devices": `${dataFrame.off_count}`,
            "Risk Exposure": "Elevated",
          },
          projected: {
            "Coverage": `${dataFrame.coverage_target}%`,
            "Unprotected": `${Math.round(notInstalledCount * 0.1)} devices`,
            "Off Devices": `${Math.round(dataFrame.off_count * 0.2)}`,
            "Risk Exposure": "Minimal",
          },
          projectionData: generateProjection(dataFrame.coverage_percent, dataFrame.coverage_target, 4),
          investment: [
            { label: "MDM Push Config", value: "1 week" },
            { label: "Client Packaging", value: "SCCM/Intune" },
            { label: "Testing", value: "Pilot group" },
            { label: "Monitoring", value: "Deployment dashboard" },
          ],
          improvements: [
            { label: "Coverage Increase", value: `+${(dataFrame.coverage_target - dataFrame.coverage_percent).toFixed(1)}%` },
            { label: "Unprotected Reduction", value: `-${Math.round(notInstalledCount * 0.9)} devices` },
            { label: "Off Devices", value: `-${Math.round(dataFrame.off_count * 0.8)}` },
            { label: "DNS Protection", value: "+Full fleet" },
          ],
          businessImpact: {
            roi: "350%",
            savings: "Eliminated DNS-layer blind spots",
            benefit: "Full fleet protection",
            metric: "Endpoint Coverage",
            metricValue: `>${dataFrame.coverage_target}%`,
          },
        },
      });

      recommendations.push({
        title: "Remediate Offline Devices",
        impact: "MEDIUM",
        details: `Investigate and bring ${dataFrame.off_count} off-state devices (${dataFrame.off_percent}%) back online. Off-state devices represent unmonitored endpoints that cannot receive policy updates or threat intelligence.`,
        metrics: [
          { label: "Off-State Devices", value: `${dataFrame.off_count}` },
          { label: "Off Percentage", value: `${dataFrame.off_percent}%` },
          { label: "Active Endpoints", value: `${dataFrame.active_endpoints}` },
        ],
        scenario: {
          title: "Offline Device Remediation",
          timeline: "Next 3 Weeks",
          current: {
            "Off Devices": `${dataFrame.off_count}`,
            "Off Percent": `${dataFrame.off_percent}%`,
            "Visibility": "Partial",
            "Policy Enforcement": "Gaps",
          },
          projected: {
            "Off Devices": `${Math.round(dataFrame.off_count * 0.15)}`,
            "Off Percent": `${(dataFrame.off_percent * 0.15).toFixed(1)}%`,
            "Visibility": "Full",
            "Policy Enforcement": "Complete",
          },
          projectionData: generateProjection(dataFrame.off_count, Math.round(dataFrame.off_count * 0.15), 3),
          investment: [
            { label: "Device Audit", value: "1 week" },
            { label: "MDM Remediation", value: "Client reinstall" },
            { label: "Network Check", value: "Connectivity review" },
            { label: "Tracking", value: "Weekly reporting" },
          ],
          improvements: [
            { label: "Off Devices Reduction", value: `-${Math.round(dataFrame.off_count * 0.85)}` },
            { label: "Visibility Gain", value: "+85%" },
            { label: "Policy Coverage", value: "+Full" },
            { label: "Threat Detection", value: "+Uniform" },
          ],
          businessImpact: {
            roi: "250%",
            savings: "Recovered endpoint visibility",
            benefit: "Consistent DNS protection",
            metric: "Off-State Devices",
            metricValue: `<${Math.round(dataFrame.off_count * 0.15)}`,
          },
        },
      });
    }

    // Compliance-related recommendations
    if (title.includes("compliance") || title.includes("version") || title.includes("outdated") ||
        description.includes("compliance") || dataFrame.version_compliance_percent < dataFrame.compliance_target) {
      const outdatedCount = Math.round(dataFrame.total_endpoints * (100 - dataFrame.version_compliance_percent) / 100);
      recommendations.push({
        title: "Automated Client Update Campaign",
        impact: "HIGH",
        details: `Deploy latest Umbrella client (${dataFrame.latest_client_version}) to ${outdatedCount} non-compliant endpoints. Current compliance is ${dataFrame.version_compliance_percent}% against a target of ${dataFrame.compliance_target}%. Outdated clients lack latest threat signatures.`,
        metrics: [
          { label: "Current Compliance", value: `${dataFrame.version_compliance_percent}%` },
          { label: "Target Compliance", value: `${dataFrame.compliance_target}%` },
          { label: "Outdated Endpoints", value: `${outdatedCount}` },
        ],
        scenario: {
          title: "Automated Update Rollout",
          timeline: "Next 3 Weeks",
          current: {
            "Compliance": `${dataFrame.version_compliance_percent}%`,
            "Outdated Clients": `${outdatedCount}`,
            "Signature Coverage": "Partial",
            "Update Cadence": "Manual",
          },
          projected: {
            "Compliance": `${dataFrame.compliance_target}%`,
            "Outdated Clients": `${Math.round(outdatedCount * 0.1)}`,
            "Signature Coverage": "Full",
            "Update Cadence": "Automated",
          },
          projectionData: generateProjection(dataFrame.version_compliance_percent, dataFrame.compliance_target, 3),
          investment: [
            { label: "Update Policy", value: "Auto-update config" },
            { label: "MDM Integration", value: "Intune/SCCM" },
            { label: "Testing Ring", value: "Phased rollout" },
            { label: "Monitoring", value: "Version dashboard" },
          ],
          improvements: [
            { label: "Compliance Increase", value: `+${(dataFrame.compliance_target - dataFrame.version_compliance_percent).toFixed(1)}%` },
            { label: "Outdated Reduction", value: `-${Math.round(outdatedCount * 0.9)}` },
            { label: "Signature Coverage", value: "+Full" },
            { label: "Threat Protection", value: "+Latest" },
          ],
          businessImpact: {
            roi: "300%",
            savings: "Prevented signature-gap exploits",
            benefit: "Current threat protection",
            metric: "Version Compliance",
            metricValue: `>${dataFrame.compliance_target}%`,
          },
        },
      });

      recommendations.push({
        title: "Compliance Enforcement Policy",
        impact: "MEDIUM",
        details: `Implement network access controls that flag or quarantine non-compliant endpoints. With ${outdatedCount} outdated devices, enforcement ensures consistent protection standards across the fleet.`,
        metrics: [
          { label: "Non-Compliant", value: `${outdatedCount}` },
          { label: "Latest Version", value: dataFrame.latest_client_version },
          { label: "Enforcement", value: "Not active" },
        ],
        scenario: {
          title: "Compliance Enforcement Rollout",
          timeline: "Next 4 Weeks",
          current: {
            "Enforcement": "None",
            "Non-Compliant Access": "Unrestricted",
            "Visibility": "Monthly reports",
            "Auto-Remediation": "None",
          },
          projected: {
            "Enforcement": "Active",
            "Non-Compliant Access": "Quarantined",
            "Visibility": "Real-time",
            "Auto-Remediation": "Automated",
          },
          projectionData: generateProjection(0, 100, 4),
          investment: [
            { label: "NAC Integration", value: "ISE/Intune" },
            { label: "Policy Design", value: "Quarantine rules" },
            { label: "Exceptions", value: "Grace period" },
            { label: "Communication", value: "User notification" },
          ],
          improvements: [
            { label: "Enforcement Coverage", value: "+100%" },
            { label: "Compliance Rate", value: `+${(dataFrame.compliance_target - dataFrame.version_compliance_percent).toFixed(0)}%` },
            { label: "Remediation Speed", value: "+80%" },
            { label: "Risk Reduction", value: "+60%" },
          ],
          businessImpact: {
            roi: "200%",
            savings: "Reduced compliance drift",
            benefit: "Consistent security baseline",
            metric: "Enforcement Coverage",
            metricValue: "100%",
          },
        },
      });
    }

    // Threat-related recommendations
    if (title.includes("threat") || title.includes("malicious") || title.includes("block") ||
        title.includes("dga") || title.includes("categor") ||
        description.includes("malicious") || description.includes("threat") ||
        dataFrame.malicious_domains > 0 || dataFrame.critical_categories_count > 5) {
      recommendations.push({
        title: "Malicious Domain Response Plan",
        impact: "HIGH",
        details: `Investigate ${dataFrame.malicious_domains} detected malicious domains and ${dataFrame.high_dga_domains} high DGA-scored domains. With ${dataFrame.blocked_domains_total} total blocked domains, conduct threat source analysis to identify attack patterns and compromised endpoints.`,
        metrics: [
          { label: "Malicious Domains", value: `${dataFrame.malicious_domains}` },
          { label: "DGA Domains", value: `${dataFrame.high_dga_domains}` },
          { label: "Blocked Total", value: `${dataFrame.blocked_domains_total}` },
        ],
        scenario: {
          title: "Threat Investigation & Response",
          timeline: "Next 2 Weeks",
          current: {
            "Malicious Domains": `${dataFrame.malicious_domains}`,
            "DGA Domains": `${dataFrame.high_dga_domains}`,
            "Investigation": "Reactive",
            "Threat Intel": "Standard",
          },
          projected: {
            "Malicious Domains": `${Math.round(dataFrame.malicious_domains * 0.3)}`,
            "DGA Domains": `${Math.round(dataFrame.high_dga_domains * 0.4)}`,
            "Investigation": "Proactive",
            "Threat Intel": "Enhanced",
          },
          projectionData: generateProjection(dataFrame.malicious_domains, Math.round(dataFrame.malicious_domains * 0.3), 2),
          investment: [
            { label: "Threat Analysis", value: "SOC investigation" },
            { label: "Block Lists", value: "Custom feeds" },
            { label: "DGA Tuning", value: "Score thresholds" },
            { label: "Reporting", value: "Weekly threat brief" },
          ],
          improvements: [
            { label: "Malicious Reduction", value: `-${Math.round(dataFrame.malicious_domains * 0.7)}` },
            { label: "DGA Detection", value: "+60%" },
            { label: "Response Time", value: "-50%" },
            { label: "Threat Visibility", value: "+80%" },
          ],
          businessImpact: {
            roi: "400%",
            savings: "Prevented DNS-based attacks",
            benefit: "Proactive threat mitigation",
            metric: "Active Malicious Domains",
            metricValue: `<${Math.round(dataFrame.malicious_domains * 0.3)}`,
          },
        },
      });

      recommendations.push({
        title: "Uncategorized Domain Review",
        impact: "MEDIUM",
        details: `Classify and apply policies to ${dataFrame.uncategorized_domains} uncategorized domains. Uncategorized domains represent unknown risk; they may be legitimate or malicious but lack categorization for proper policy enforcement.`,
        metrics: [
          { label: "Uncategorized", value: `${dataFrame.uncategorized_domains}` },
          { label: "Security Categories", value: `${dataFrame.security_categories_count}` },
          { label: "Critical Categories", value: `${dataFrame.critical_categories_count}` },
        ],
        scenario: {
          title: "Domain Classification Initiative",
          timeline: "Next 3 Weeks",
          current: {
            "Uncategorized": `${dataFrame.uncategorized_domains}`,
            "Classification Rate": "Partial",
            "Policy Gaps": "Present",
            "Risk Visibility": "Limited",
          },
          projected: {
            "Uncategorized": `${Math.round(dataFrame.uncategorized_domains * 0.2)}`,
            "Classification Rate": "95%+",
            "Policy Gaps": "Minimal",
            "Risk Visibility": "Full",
          },
          projectionData: generateProjection(dataFrame.uncategorized_domains, Math.round(dataFrame.uncategorized_domains * 0.2), 3),
          investment: [
            { label: "Domain Audit", value: "Bulk classification" },
            { label: "Custom Lists", value: "Allow/block lists" },
            { label: "Umbrella Investigate", value: "Deep analysis" },
            { label: "Policy Update", value: "Category rules" },
          ],
          improvements: [
            { label: "Uncategorized Reduction", value: `-${Math.round(dataFrame.uncategorized_domains * 0.8)}` },
            { label: "Classification Coverage", value: "+80%" },
            { label: "Policy Enforcement", value: "+95%" },
            { label: "Risk Visibility", value: "+70%" },
          ],
          businessImpact: {
            roi: "200%",
            savings: "Eliminated classification blind spots",
            benefit: "Complete domain visibility",
            metric: "Uncategorized Domains",
            metricValue: `<${Math.round(dataFrame.uncategorized_domains * 0.2)}`,
          },
        },
      });
    }

    // If no specific recommendations matched, add generic DNS security ones
    if (recommendations.length === 0) {
      recommendations.push({
        title: "DNS Security Posture Review",
        impact: "MEDIUM",
        details: `Conduct comprehensive Umbrella security review. Current metrics: ${dataFrame.coverage_percent}% coverage, ${dataFrame.version_compliance_percent}% compliance, ${dataFrame.blocked_domains_total} blocked domains. Identify gaps and optimization opportunities.`,
        metrics: [
          { label: "Coverage", value: `${dataFrame.coverage_percent}%` },
          { label: "Compliance", value: `${dataFrame.version_compliance_percent}%` },
          { label: "Blocked Domains", value: `${dataFrame.blocked_domains_total}` },
        ],
        scenario: {
          title: "DNS Security Optimization Initiative",
          timeline: "Next 4 Weeks",
          current: {
            "Coverage": `${dataFrame.coverage_percent}%`,
            "Compliance": `${dataFrame.version_compliance_percent}%`,
            "Off Devices": `${dataFrame.off_count}`,
            "Threat Posture": "Developing",
          },
          projected: {
            "Coverage": `${dataFrame.coverage_target}%`,
            "Compliance": `${dataFrame.compliance_target}%`,
            "Off Devices": `${Math.round(dataFrame.off_count * 0.2)}`,
            "Threat Posture": "Optimized",
          },
          projectionData: generateProjection(dataFrame.coverage_percent, dataFrame.coverage_target, 4),
          investment: [
            { label: "Assessment", value: "2 weeks" },
            { label: "Policy Review", value: "All categories" },
            { label: "Deployment Audit", value: "Endpoint sweep" },
            { label: "Training", value: "SOC workshops" },
          ],
          improvements: [
            { label: "Overall Coverage", value: `+${(dataFrame.coverage_target - dataFrame.coverage_percent).toFixed(0)}%` },
            { label: "Compliance", value: `+${(dataFrame.compliance_target - dataFrame.version_compliance_percent).toFixed(0)}%` },
            { label: "Threat Visibility", value: "+40%" },
            { label: "Policy Maturity", value: "+35%" },
          ],
          businessImpact: {
            roi: "250%",
            savings: "Improved security posture",
            benefit: "Comprehensive DNS protection",
            metric: "Security Coverage",
            metricValue: `>${dataFrame.coverage_target}%`,
          },
        },
      });

      recommendations.push({
        title: "Network Policy Enforcement",
        impact: "MEDIUM",
        details: `Enforce DNS routing through Umbrella for all ${dataFrame.protected_networks} protected networks. Ensure no DNS bypass paths exist that could allow unfiltered domain resolution.`,
        metrics: [
          { label: "Protected Networks", value: `${dataFrame.protected_networks}` },
          { label: "SWG Coverage", value: `${dataFrame.swg_coverage_percent}%` },
          { label: "Blocked Domains", value: `${dataFrame.blocked_domains_total}` },
        ],
        scenario: {
          title: "Network DNS Enforcement",
          timeline: "Next 3 Weeks",
          current: {
            "DNS Enforcement": "Partial",
            "Bypass Paths": "Possible",
            "Network Coverage": `${dataFrame.protected_networks} networks`,
            "SWG Integration": `${dataFrame.swg_coverage_percent}%`,
          },
          projected: {
            "DNS Enforcement": "Complete",
            "Bypass Paths": "Eliminated",
            "Network Coverage": "All networks",
            "SWG Integration": "95%+",
          },
          projectionData: generateProjection(dataFrame.swg_coverage_percent, 95, 3),
          investment: [
            { label: "Network Audit", value: "DNS path analysis" },
            { label: "Firewall Rules", value: "Block external DNS" },
            { label: "VPN Config", value: "Split-tunnel review" },
            { label: "Monitoring", value: "DNS leak detection" },
          ],
          improvements: [
            { label: "DNS Enforcement", value: "+Full" },
            { label: "Bypass Prevention", value: "+100%" },
            { label: "SWG Coverage", value: `+${(95 - dataFrame.swg_coverage_percent).toFixed(0)}%` },
            { label: "Visibility", value: "+Complete" },
          ],
          businessImpact: {
            roi: "200%",
            savings: "Eliminated DNS bypass risk",
            benefit: "No unfiltered DNS",
            metric: "DNS Enforcement",
            metricValue: "100%",
          },
        },
      });
    }

    return recommendations.slice(0, 3);
  }

  /**
   * Build fallback insights from data when LLM fails.
   * Creates 3 rule-based insights without LLM:
   *   Insight 1: Coverage status (critical if <90%, warning/high if <95%, info if >=95%)
   *   Insight 2: Compliance status (critical if <87%, warning/high if <90%, info if >=90%)
   *   Insight 3: Threat landscape (critical if malicious >0 AND critical categories >5,
   *              warning/high if uncategorized or high DGA, info otherwise)
   */
  buildDynamicInsightsFromData(dataFrame: UmbrellaDataFrame): Top3InsightsResult {
    console.log(`[UmbrellaAnalysisService] Building fallback insights from data`);

    const insights: Top3Insight[] = [];
    const notInstalledCount = dataFrame.total_endpoints - dataFrame.active_endpoints;

    // =========================================================================
    // Insight 1: Coverage status
    // =========================================================================
    if (dataFrame.coverage_percent < 90) {
      insights.push({
        id: 1,
        title: "Critical Coverage Gap Detected",
        description: `Endpoint coverage is at ${dataFrame.coverage_percent}%, significantly below the ${dataFrame.coverage_target}% target. ${notInstalledCount} endpoints lack Umbrella protection and ${dataFrame.off_count} devices are in off-state (${dataFrame.off_percent}%). Prioritize deployment push via MDM to close this gap and eliminate DNS-layer blind spots across the fleet.`,
        severity: "critical",
        icon: "warning",
      });
    } else if (dataFrame.coverage_percent < 95) {
      insights.push({
        id: 1,
        title: "Coverage Below Target Threshold",
        description: `Endpoint coverage is ${dataFrame.coverage_percent}%, below the ${dataFrame.coverage_target}% target. ${notInstalledCount} endpoints remain unprotected and ${dataFrame.off_count} devices are offline (${dataFrame.off_percent}%). Deploy Umbrella client to remaining endpoints and investigate off-state devices to reach coverage target within 2-3 weeks.`,
        severity: "high",
        icon: "server",
      });
    } else {
      insights.push({
        id: 1,
        title: "Strong Deployment Coverage",
        description: `Endpoint coverage is ${dataFrame.coverage_percent}%, meeting the ${dataFrame.coverage_target}% target. ${dataFrame.active_endpoints} of ${dataFrame.total_endpoints} endpoints are actively protected. ${dataFrame.off_count > 0 ? `Monitor ${dataFrame.off_count} off-state devices (${dataFrame.off_percent}%) to maintain coverage.` : "All devices are reporting healthy status."} Continue monitoring for coverage drift.`,
        severity: "info",
        icon: "shield",
      });
    }

    // =========================================================================
    // Insight 2: Compliance status
    // =========================================================================
    const outdatedCount = Math.round(dataFrame.total_endpoints * (100 - dataFrame.version_compliance_percent) / 100);

    if (dataFrame.version_compliance_percent < 87) {
      insights.push({
        id: 2,
        title: "Critical Version Compliance Gap",
        description: `Version compliance is ${dataFrame.version_compliance_percent}%, well below the ${dataFrame.compliance_target}% target. Approximately ${outdatedCount} endpoints run outdated Umbrella clients (latest: ${dataFrame.latest_client_version}). Outdated clients lack current threat signatures and may miss DGA detection. Launch automated update campaign immediately.`,
        severity: "critical",
        icon: "warning",
      });
    } else if (dataFrame.version_compliance_percent < 90) {
      insights.push({
        id: 2,
        title: "Version Compliance Needs Improvement",
        description: `Version compliance is ${dataFrame.version_compliance_percent}%, below the ${dataFrame.compliance_target}% target. ${outdatedCount} endpoints need updates to ${dataFrame.latest_client_version}. Non-compliant clients may have gaps in threat detection capabilities. Schedule a phased update rollout to reach compliance target.`,
        severity: "high",
        icon: "clock",
      });
    } else {
      insights.push({
        id: 2,
        title: "Version Compliance on Track",
        description: `Version compliance is ${dataFrame.version_compliance_percent}%, meeting the ${dataFrame.compliance_target}% target. Most endpoints are running current Umbrella client version (${dataFrame.latest_client_version}). Maintain automated update policies and monitor for compliance drift during new version releases.`,
        severity: "info",
        icon: "shield",
      });
    }

    // =========================================================================
    // Insight 3: Threat landscape
    // =========================================================================
    if (dataFrame.malicious_domains > 0 && dataFrame.critical_categories_count > 5) {
      insights.push({
        id: 3,
        title: "Active Threat Indicators Detected",
        description: `${dataFrame.malicious_domains} malicious domains and ${dataFrame.critical_categories_count} critical security categories triggered. ${dataFrame.high_dga_domains} high DGA-scored domains suggest potential botnet or malware activity. ${dataFrame.blocked_domains_total} total domains blocked. Initiate SOC investigation into malicious domain sources and tune DGA detection thresholds.`,
        severity: "critical",
        icon: "warning",
      });
    } else if (dataFrame.malicious_domains > 0) {
      insights.push({
        id: 3,
        title: "Malicious Domain Activity Present",
        description: `${dataFrame.malicious_domains} malicious domains detected among ${dataFrame.blocked_domains_total} total blocked domains. ${dataFrame.uncategorized_domains} uncategorized domains present unknown risk. ${dataFrame.high_dga_domains > 0 ? `${dataFrame.high_dga_domains} high DGA-scored domains require attention.` : "DGA scores are within normal range."} Review and classify uncategorized domains to close policy gaps.`,
        severity: "high",
        icon: "shield",
      });
    } else if (dataFrame.uncategorized_domains > 0 || dataFrame.high_dga_domains > 0) {
      insights.push({
        id: 3,
        title: "Threat Monitoring Opportunities",
        description: `No malicious domains currently active, but ${dataFrame.uncategorized_domains} uncategorized domains and ${dataFrame.high_dga_domains} high DGA-scored domains require classification. ${dataFrame.blocked_domains_total} total domains blocked by ${dataFrame.security_categories_count} security categories. Conduct domain audit to reduce unknowns and strengthen policy enforcement.`,
        severity: "high",
        icon: "trending",
      });
    } else {
      insights.push({
        id: 3,
        title: "Clean Threat Landscape",
        description: `No malicious domains detected. ${dataFrame.blocked_domains_total} domains blocked across ${dataFrame.security_categories_count} security categories. DGA detection is operating normally. Continue monitoring threat feeds and maintain security category policies. DNS security posture is healthy.`,
        severity: "info",
        icon: "shield",
      });
    }

    // Add recommendations to each insight
    const insightsWithRecommendations: Top3Insight[] = insights.slice(0, 3).map((insight) => ({
      ...insight,
      recommendations: this.generateDefaultRecommendations(dataFrame, insight),
    }));

    const totalRecs = insightsWithRecommendations.reduce((sum, i) => sum + (i.recommendations?.length || 0), 0);
    console.log(`[UmbrellaAnalysisService] Generated ${insightsWithRecommendations.length} fallback insights with ${totalRecs} recommendations`);

    return {
      insights: insightsWithRecommendations,
      generatedAt: new Date().toISOString(),
      model: "fallback",
    };
  }

  /**
   * Cleanup resources
   */
  async cleanup(): Promise<void> {
    console.log("[UmbrellaAnalysisService] Cleaning up resources...");
    UmbrellaAnalysisService.instance = null;
  }

  /**
   * Static cleanup method for singleton
   */
  static async cleanupAll(): Promise<void> {
    if (UmbrellaAnalysisService.instance) {
      await UmbrellaAnalysisService.instance.cleanup();
    }
  }
}

// Export singleton getter
export function getUmbrellaAnalysisService(): UmbrellaAnalysisService {
  return UmbrellaAnalysisService.getInstance();
}
