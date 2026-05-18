/**
 * FunctionalDefectsAnalysisService - Analyzes functional defects metrics using LLM
 *
 * This service:
 * 1. Fetches functional defects metrics from FunctionalDefectsMetricsClient
 * 2. Converts the data to a pandas-compatible JSON structure (for DataFrame conversion)
 * 3. Sends the data to an LLM for pattern analysis and remediation recommendations
 */

import { generateText } from "ai";
import { getModelForAgent } from "../agents/agents";
import type { SupportedModel } from "../api/apiSchema";
import {
  FunctionalDefectsMetricsClient,
  getFunctionalDefectsMetricsClient,
  type FunctionalDefectsMetricsResult,
  type DefectVelocityData,
  type SeverityTrendData,
  type CrossSprintDefectAnalysis,
  type DefectBacklogProgressionRow,
  type DefectAllocationSummary,
  type DefectAllocationRow,
  type FullCategoryAllocationSummary,
  type CategoryAllocationRow,
  type SprintCategoryBreakdown,
} from "../databases/FunctionalDefectsMetricsClient";
// ✅ FIX CRITICAL-3: Import timeout wrapper
import { withTimeout, TimeoutError } from "../utils/timeoutWrapper";

// =============================================================================
// TYPE DEFINITIONS
// =============================================================================

// Pandas-compatible flat structure for functional defects data
export interface FunctionalDefectsDataFrame {
  // Application context
  application_name: string;
  sprint_count: number;

  // Current sprint summary
  current_sprint_name: string;
  total_open_defects: number;
  blocker_critical_count: number;
  high_count: number;
  medium_count: number;
  low_count: number;

  // Environment distribution
  qa_total: number;
  prod_total: number;
  qa_percent: number;
  prod_percent: number;
  qa_blocker_critical: number;
  prod_blocker_critical: number;

  // Sprint comparison
  previous_sprint_name: string;
  previous_total: number;
  change_count: number;
  change_percent: number;
  trend_direction: string;

  // Velocity metrics - QA
  qa_current_new_defects_found: number;
  qa_current_defects_fixed: number;
  qa_current_net_change: number;
  qa_current_velocity_ratio: number;
  qa_avg_new_per_sprint: number;
  qa_avg_fixed_per_sprint: number;
  qa_avg_velocity_ratio: number;

  // Velocity metrics - Prod
  prod_current_new_defects_found: number;
  prod_current_defects_fixed: number;
  prod_current_net_change: number;
  prod_current_velocity_ratio: number;
  prod_avg_new_per_sprint: number;
  prod_avg_fixed_per_sprint: number;
  prod_avg_velocity_ratio: number;

  // Velocity metrics - Combined totals
  total_current_new_defects_found: number;
  total_current_defects_fixed: number;
  total_current_net_change: number;
  total_current_velocity_ratio: number;
  total_avg_new_per_sprint: number;
  total_avg_fixed_per_sprint: number;
  total_avg_velocity_ratio: number;

  // Resolution rate
  total_fixed_last_3_sprints: number;
  total_new_last_3_sprints: number;
  avg_resolution_rate: number;
  current_sprint_resolution_rate: number;

  // Aging / carried over
  carried_over_count: number;
  new_this_sprint_count: number;
  carry_over_percent: number;

  // Historical data for trend analysis
  velocity_trend: DefectVelocityData[];
  severity_trend: SeverityTrendData[];

  // Cross-sprint backlog analysis (for analyzing patterns across ALL sprints)
  cross_sprint_analysis: CrossSprintDefectAnalysis;
  backlog_progression: DefectBacklogProgressionRow[];
  // Summary metrics from cross-sprint analysis
  backlog_trend: "reducing" | "growing" | "stable";
  overall_backlog_change: number;
  overall_backlog_change_pct: number;
  total_new_all_sprints: number;
  total_fixed_all_sprints: number;
  overall_fix_rate_pct: number;
  consecutive_growth_sprints: number;
  consecutive_reduction_sprints: number;
  sprints_with_insufficient_capacity: number;

  // Defect allocation capacity from sprint_categorization (for capacity analysis)
  defect_allocation: DefectAllocationSummary;
  allocation_by_sprint: DefectAllocationRow[];
  // Summary metrics from defect allocation
  total_defect_points_allocated: number;
  total_defect_points_completed: number;
  avg_defect_allocation_pct: number;
  avg_defect_completion_pct: number;
  sprints_with_defect_allocation: number;
  sprints_with_high_allocation: number;
  sprints_with_low_completion: number;
  allocation_vs_resolution_gap: number;

  // Full category allocation for scenario analysis (all 5 categories: F, E, M, D, S)
  full_category_allocation: FullCategoryAllocationSummary;
  categories_aggregated: CategoryAllocationRow[];
  categories_by_sprint: SprintCategoryBreakdown[];
  // For scenario analysis - identify shift source
  highest_allocation_category: string;     // Category with most allocation (likely features)
  highest_allocation_pct: number;
  lowest_allocation_category: string;      // Category with least allocation
  lowest_allocation_pct: number;
}

// =============================================================================
// RECOMMENDATION TYPE DEFINITIONS (Same as SprintDataAnalysisService)
// =============================================================================

// Metric label/value pair for recommendations display
export interface RecommendationMetric {
  label: string;
  value: string;
  color?: string;  // Optional color for metric display (e.g., "#ef4444" for red, "#f59e0b" for orange)
}

// Scenario data for "Explore Scenario" what-if analysis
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
  // Category Impacted - shows negative impact on source category when shifting capacity
  categoryImpacted?: {
    categoryName: string;       // e.g., "Upgrade/Maintenance", "Feature"
    metrics: Array<{
      label: string;   // e.g., "Capacity Shift", "Story Points Reduced", "Items Deferred"
      value: string;   // e.g., "36% → 21%", "15-20 story points", "3-4/sprint"
      color?: string;  // optional: "#f59e0b" (amber), "#ef4444" (red), "#4ade80" (green)
    }>;
  };
  // Legacy businessImpact for backward compatibility
  businessImpact?: {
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
  icon: "warning" | "trending" | "shield" | "clock" | "bug" | "fix";
  // Recommendations for this insight (2-3 per insight)
  recommendations: InsightRecommendation[];
}

export interface Top3InsightsResult {
  insights: Top3Insight[];
  generatedAt: string;
  model: string;
}

// =============================================================================
// PROMPTS
// =============================================================================

const TOP_3_INSIGHTS_SYSTEM_PROMPT = `You are a software quality analyst specializing in defect management and sprint health analysis. Your role is to analyze functional defects data across ALL SPRINTS to identify patterns and trends, NOT just the current sprint.

## CRITICAL: Analyze Patterns Across ALL Sprints
You MUST look at the ENTIRE sprint history to identify:
- Is the defect backlog reducing significantly sprint-over-sprint?
- Are defects being fixed faster than they're being found?
- Is there enough capacity allocated to defect resolution?
- Are there consecutive sprints where backlog grew?
- Is the team allocating capacity for defects but still not reducing backlog?

## Analysis Dimensions (11 Dimensions Available)
Analyze the data across these dimensions:

### Sprint Health Dimensions
1. **Severity Distribution**: Blocker/Critical vs High vs Others breakdown
2. **Environment Split**: QA defects vs Production defects (prod issues = higher risk)
3. **Sprint Velocity**: New defects found vs Defects fixed (net change)
4. **Resolution Rate**: % of new defects fixed within the sprint

### Cross-Sprint Trend Dimensions (MOST IMPORTANT!)
5. **Backlog Progression Across ALL Sprints**: How has the backlog evolved from Sprint 1 to Sprint N?
6. **Overall Resolution Rate**: Across ALL sprints, what % of discovered defects were fixed?
7. **Capacity Allocation Pattern**: How many sprints had insufficient capacity (fixed < new)?
8. **Consecutive Growth/Reduction**: Are there streaks of backlog growth or reduction?

### Defect Allocation Capacity (FROM SPRINT PLANNING - CRITICAL!)
9. **Defect Allocation % per Sprint**: What % of sprint capacity was allocated to defect work?
10. **Allocation vs Resolution Correlation**: Even with allocation, are defects getting resolved?
    - High allocation but low completion = Estimation/complexity issues
    - Low allocation but high new defects = Insufficient capacity planning
    - High allocation AND high completion = Good defect management

### Traditional Trend Dimensions
11. **Carry-Over Pattern**: % of defects carried over from previous sprints

## Cross-Sprint Pattern Recognition (Priority Focus)
Identify patterns that emerge when looking across ALL sprints:
- Example: "Backlog grew in 4 of 6 sprints, overall increase of 35% → Chronic capacity gap"
- Example: "Team allocated 15% capacity for defects but only completed 60% of allocated work → Underestimation issue"
- Example: "Despite 25% defect allocation across 6 sprints, backlog still grew → Need to address root cause of defects"
- Example: "Low allocation (8%) correlates with growing backlog → Increase defect capacity to 20%"
- Example: "Backlog reduced 3 consecutive sprints with 20% allocation → Good balance, maintain approach"

## Output Requirements
Return EXACTLY 3 insights as a JSON array. Each insight MUST:
1. Reference data from MULTIPLE sprints (not just current sprint)
2. Include specific numbers showing the trend across sprints
3. Correlate allocation capacity with actual resolution when data is available
4. Provide a SPECIFIC, MEASURABLE action with expected impact
5. Include 2-3 actionable recommendations with "Explore Scenario" data

## CRITICAL: Description Format (DETAILED - 60-100 words)
Each description MUST follow this structure:
1. **Pattern Statement** (1-2 sentences): State the cross-sprint pattern with specific numbers
2. **Impact Analysis** (1 sentence): Explain what this means for the team
3. **Actionable Recommendation** (1-2 sentences): Provide SPECIFIC action with measurable target and timeline

Example descriptions (follow this style):
- "Across 6 sprints, the defect backlog grew by 45% from 23 to 34 defects, with 4 consecutive growth sprints. The team allocated only 12% capacity for defects while new defects outpaced fixes by 2:1. This chronic backlog growth indicates insufficient defect capacity. Action: Increase defect allocation to 25% for next 3 sprints and conduct root cause analysis on top defect categories."
- "Production has 8 Blocker/Critical defects (40% of all prod defects) across 6 sprints, with no reduction trend. QA environment shows better resolution (velocity ratio 1.2) while Prod lags at 0.6. Action: Establish dedicated Prod critical triage daily standups and allocate 30% of defect capacity specifically to Prod issues."

## CRITICAL: Recommendation Metrics - Show BOTH Positive AND Negative Impacts
Each recommendation's "metrics" array MUST include BOTH positive AND negative impacts:

### For Capacity Shift Recommendations (shifting from one category to defects):
"metrics": [
  { "label": "Target Allocation", "value": "25%" },
  { "label": "Backlog Reduction", "value": "-30 defects" },
  { "label": "[Category] Reduced", "value": "-17%", "color": "#f59e0b" },
  { "label": "Items Deferred", "value": "8-9/sprint", "color": "#ef4444" }
]

### For Budget Alternative Recommendations (adding resources instead of shifting):
"metrics": [
  { "label": "Backlog Reduction", "value": "-30 defects" },
  { "label": "No Category Impact", "value": "Zero" },
  { "label": "Cost per Sprint", "value": "$150", "color": "#f59e0b" },
  { "label": "3-Sprint Total Cost", "value": "$450", "color": "#ef4444" }
]

IMPORTANT:
- Positive metrics have NO color property (displays in default cyan)
- Negative impacts MUST have "color": "#f59e0b" (orange) or "#ef4444" (red)
- Always show the trade-off cost so users understand the downside

Format:
[
  {
    "title": "Short Impactful Title (4-6 words)",
    "description": "Detailed analysis following the 3-part structure above (60-100 words)",
    "severity": "critical" | "high" | "medium" | "info",
    "icon": "warning" | "trending" | "shield" | "clock" | "bug" | "fix",
    "recommendations": [
      {
        "title": "Action-Oriented Recommendation Title",
        "impact": "HIGH" | "MEDIUM" | "LOW",
        "details": "2-3 sentences explaining what to do, why, and expected outcome (40-60 words)",
        "metrics": [
          { "label": "Positive Metric (e.g., Target Allocation)", "value": "25%" },
          { "label": "Positive Metric (e.g., Backlog Reduction)", "value": "-30 defects" },
          { "label": "Negative Impact (e.g., Category Reduced)", "value": "-10%", "color": "#f59e0b" },
          { "label": "Negative Impact (e.g., Items Deferred)", "value": "5-6/sprint", "color": "#ef4444" }
        ],
        "scenario": {
          "title": "Scenario Title",
          "timeline": "Next 3 Sprints",
          "current": { "Backlog": "35 defects", "Allocation": "12%", "Resolution Rate": "12%", "Carry-Over": "65%" },
          "projected": { "Backlog": "20 defects", "Allocation": "25%", "Resolution Rate": "18%", "Carry-Over": "40%" },
          "projectionData": { "current": [35, 37, 39, 41], "projected": [35, 30, 25, 20] },
          "investment": [
            { "label": "Capacity Source", "value": "Shift X% from [Category] (Y%→Z%)" },
            { "label": "New Team Members", "value": "0 (capacity reallocation)" },
            { "label": "Duration", "value": "3 sprints" },
            { "label": "Target Defect Allocation", "value": "X% (from Y%)" }
          ],
          "improvements": [
            { "label": "Backlog Reduction", "value": "-X defects (from Y to Z)" },
            { "label": "Resolution Rate", "value": "+X% (from Y% to Z%)" },
            { "label": "Carry-Over Reduction", "value": "-X% (from Y% to Z%)" },
            { "label": "Aging Defects Cleared", "value": "X defects (>2 sprints old)" }
          ],
          "categoryImpacted": {
            "categoryName": "Source category name (e.g., Upgrade/Maintenance)",
            "metrics": [
              { "label": "Capacity Shift", "value": "X% → Y%", "color": "#f59e0b" },
              { "label": "Story Points Reduced", "value": "X-Y story points", "color": "#ef4444" },
              { "label": "Items Deferred", "value": "X-Y/sprint", "color": "#f59e0b" }
            ]
          }
        }
      }
    ]
  }
]

## CRITICAL: "current" and "projected" Key Names
The keys in "current" and "projected" objects MUST be MEANINGFUL metric names, NOT generic names like "metric1", "metric2".
Use descriptive keys that match the defect context:
- GOOD: { "Backlog": "35 defects", "Allocation": "12%", "Resolution Rate": "12%", "Carry-Over": "65%" }
- BAD: { "metric1": "35", "metric2": "12%", "metric3": "75%", "metric4": "65%" }

Recommended key names for defect scenarios:
- "Backlog" or "Defect Backlog" - for defect count
- "Allocation" or "Defect Allocation" - for capacity allocation percentage
- "Resolution Rate" - USE THE EXACT VALUE from "Overall Resolution Rate" in the data (e.g., if data shows 69%, use "69%")
- "Carry-Over" - for carry-over percentage
- "Prod Critical" or "Critical Defects" - for production critical count
- "Velocity" or "Velocity Ratio" - for fix velocity
- "Completion" - for completion percentage

CRITICAL: For "Resolution Rate" in scenarios, you MUST use the EXACT value from the data.
Look for "Overall Resolution Rate: X%" in the data and use that EXACT percentage. DO NOT make up values.

## CRITICAL: projectionData Format
The "projectionData" field MUST contain two arrays of numeric values representing sprint projections.
IMPORTANT: Always use "Next 3 Sprints" as timeline with exactly 4 data points (current sprint + 3 future sprints).

The first data point is the CURRENT sprint baseline, followed by 3 FUTURE sprint projections.

Examples:
- For "Next 3 Sprints": { "current": [118, 120, 122, 124], "projected": [118, 105, 95, 88] }
  - Point 1: Current sprint baseline (118)
  - Point 2: Sprint +1 projection
  - Point 3: Sprint +2 projection
  - Point 4: Sprint +3 projection

The arrays represent:
- "current": What will happen if we continue at current pace (often growing backlog)
- "projected": What will happen WITH the recommendation implemented (reducing backlog)
These numbers should represent realistic defect counts or percentages that align with the recommendation context.

## CRITICAL: Recommendations Requirements
Each insight MUST include 2-3 actionable recommendations. Use these data-driven recommendation types:

### For Backlog Growth Issues:
- "Increase Defect Capacity Allocation": Dedicate 25-30% of sprint capacity to defect resolution
- "Defect Triage Daily Standups": 15-min daily standup focused on critical defects
- "Root Cause Analysis Sprint": Dedicate sprint to analyze top defect categories

### For Production Critical Issues:
- "Prod Critical Zero Policy": No new feature work until Prod criticals < 3
- "Dedicated Prod Support Rotation": Assign engineer rotation for Prod issues
- "Hotfix Fast-Track Process": Establish expedited review for Prod fixes

### For Capacity/Allocation Issues:
- "Defect Capacity Budget": Reserve 20% minimum for defect work in planning
- "Estimation Calibration": Conduct pointing workshop for defect stories
- "Blocker Review Before Sprint": Identify blocking defects before sprint starts

### For Resolution Rate Issues:
- "Resolution Rate Target": Set sprint goal of resolving 20-25% of total addressable defects (backlog + new)
- "Aging Defect Cleanup": Prioritize defects > 2 sprints old
- "Cross-Team Collaboration": Partner with feature teams on shared defects

### ⭐ IMPORTANT: Budget Alternative Recommendation
For EVERY insight that recommends shifting capacity, ALSO include an alternative "Add Resources" recommendation:
- "Add Resources (Budget Alternative)": Instead of shifting capacity, add contractors/additional developers
- Calculate cost using: Story Points needed × $10/story point
- Example: If shifting 10% capacity (~12 SP/sprint), cost = 12 × $10 = $120/sprint, $360 for 3 sprints
- Show "Budget Impact" as categoryImpacted with metrics: Cost per Sprint, 3-Sprint Total, Cost per Story Point ($10/SP)
- This gives teams TWO OPTIONS: (A) Shift capacity (trade-off: less work on other categories) OR (B) Add resources (trade-off: higher cost)

## ⭐ CRITICAL: Implementation/Investment Card (CAPACITY SHIFT ANALYSIS)
The "investment" array in scenarios MUST show WHERE the capacity comes from with 4 items:
1. **Capacity Source**: Use data from "FULL CATEGORY ALLOCATION" section to identify:
   - Example: { "label": "Capacity Source", "value": "Shift 15% from Upgrade/Maintenance (36%→21%)" }
2. **New Team Members**: Specify if adding new members OR just shifting existing capacity
   - Example: { "label": "New Team Members", "value": "0 (capacity reallocation)" }
3. **Duration**: Always "3 sprints"
   - Example: { "label": "Duration", "value": "3 sprints" }
4. **Target Defect Allocation**: Show the new defect allocation percentage after the shift
   - Example: { "label": "Target Defect Allocation", "value": "25% (from 8%)" }

DO NOT use vague terms like "Process Change" or "Daily triage" - use concrete metrics instead.

## ⭐ CRITICAL: Expected Improvements Card (QUANTIFIED OUTCOMES)
The "improvements" array MUST show 4 MEASURABLE improvements with before/after values:
1. **Backlog Reduction**: Calculate expected reduction based on increased capacity
   - Example: { "label": "Backlog Reduction", "value": "-30 defects (from 118 to 88)" }
2. **Resolution Rate**: Show how resolution rate improves
   - Example: { "label": "Resolution Rate", "value": "+7% (from 18% to 25%)" }
3. **Carry-Over Reduction**: How carry-over percentage will decrease
4. **Additional metric relevant to the scenario**

## ⭐ CRITICAL: Category Impacted Card (NEGATIVE IMPACT ONLY)
IMPORTANT: This card is named "Category Impacted" NOT "Business Impact".
The "categoryImpacted" object MUST show ONLY the NEGATIVE impact on the source category when shifting capacity.
DO NOT show positive ROI, stability improvements, or benefits here - only the trade-off cost.

Fields:
1. **categoryName**: The source category losing capacity (e.g., "Upgrade/Maintenance", "Feature")
2. **metrics**: Array of 3 metrics with label, value, and color - CALCULATE FROM ACTUAL DATA:
   - "Capacity Shift": Show before → after percentage, color: "#f59e0b"
   - "Items Deferred": Calculate from DIMENSION 11 data, color: "#f59e0b"
   - "Story Points Reduced": Calculate from DIMENSION 11 data, color: "#ef4444"

CRITICAL: Calculate metrics using ACTUAL DATA from DIMENSION 11 (Sprint Category Allocation):
1. Find the source category in DIMENSION 11 data (e.g., "Upgrade/Maintenance")
2. Get "items/sprint avg" and "story_points/sprint avg" for that category
3. Calculate the shift percentage (current allocation - new allocation)
4. Apply these EXACT FORMULAS:

- Capacity Shift: Current allocation % → reduced allocation %
- Items Deferred: (category's items/sprint avg) × (shift% / 100)
  - Example: If Upgrade/Maintenance has 48 items/sprint avg and shift is 17%:
    48 × 0.17 = 8.16 → "8-9/sprint"
- Story Points Reduced: (category's story_points/sprint avg) × (shift% / 100)
  - Example: If Upgrade/Maintenance has 98 story points/sprint avg and shift is 17%:
    98 × 0.17 = 16.66 → "16-17 story points"

IMPORTANT: Look at DIMENSION 11 in the data for actual values like:
- "Upgrade/Maintenance: 36.3% avg, 48 items/sprint avg, 98 story_points/sprint avg"
- Use these REAL numbers, not generic estimates!

Examples (using actual data):
- If Upgrade/Maintenance has 48 items/sprint, 98 SP/sprint, and shift is 17%: { "categoryName": "Upgrade/Maintenance", "metrics": [{ "label": "Capacity Shift", "value": "36% → 19%", "color": "#f59e0b" }, { "label": "Items Deferred", "value": "8-9/sprint", "color": "#f59e0b" }, { "label": "Story Points Reduced", "value": "16-17 story points", "color": "#ef4444" }] }
- If Feature has 12 items/sprint, 120 SP/sprint, and shift is 20%: { "categoryName": "Feature", "metrics": [{ "label": "Capacity Shift", "value": "45% → 25%", "color": "#f59e0b" }, { "label": "Items Deferred", "value": "2-3/sprint", "color": "#f59e0b" }, { "label": "Story Points Reduced", "value": "24 story points", "color": "#ef4444" }] }

## Icon Guide
- "warning": Critical issues - backlog growing despite allocation, chronic capacity gap
- "bug": Defect-specific patterns - severity distribution, environment split
- "clock": Capacity issues - not enough time allocated, or allocation not effective
- "trending": Trend patterns - backlog progression, allocation trends across sprints
- "shield": Quality indicators - backlog reducing, good fix rate, effective allocation
- "fix": Remediation focus - action-oriented recommendations

## Severity Guide
- "critical": Backlog grew 3+ sprints, allocation exists but completion <50%, chronic ineffectiveness, Prod criticals > 5
- "high": Backlog not reducing, low allocation (<15%), or allocation ineffective
- "medium": Slow improvement, moderate allocation/completion mismatch
- "info": Good trends - backlog reducing, effective allocation, high completion`;

// =============================================================================
// SERVICE IMPLEMENTATION
// =============================================================================

export class FunctionalDefectsAnalysisService {
  private metricsClient: FunctionalDefectsMetricsClient;
  private static instance: FunctionalDefectsAnalysisService | null = null;

  constructor() {
    this.metricsClient = getFunctionalDefectsMetricsClient();
  }

  /**
   * Get singleton instance
   */
  static getInstance(): FunctionalDefectsAnalysisService {
    if (!FunctionalDefectsAnalysisService.instance) {
      console.log("[FunctionalDefectsAnalysisService] Initializing singleton instance...");
      FunctionalDefectsAnalysisService.instance = new FunctionalDefectsAnalysisService();
    }
    return FunctionalDefectsAnalysisService.instance;
  }

  /**
   * Convert FunctionalDefectsMetricsResult to a pandas-compatible flat structure
   */
  convertToPandasDataFrame(metrics: FunctionalDefectsMetricsResult): FunctionalDefectsDataFrame {
    const { sprints, currentDefects, extendedInsights, applicationName, sprintCount } = metrics;

    // Get current sprint info
    const currentSprint = sprints.length > 0 ? sprints[sprints.length - 1] : null;
    const currentVelocity = extendedInsights.velocity.length > 0
      ? extendedInsights.velocity[extendedInsights.velocity.length - 1]
      : null;

    // Calculate averages from velocity data - QA
    const qaAvgNewPerSprint = extendedInsights.velocity.length > 0
      ? Math.round(extendedInsights.velocity.reduce((sum, v) => sum + v.qa_new_defects_found, 0) / extendedInsights.velocity.length)
      : 0;
    const qaAvgFixedPerSprint = extendedInsights.velocity.length > 0
      ? Math.round(extendedInsights.velocity.reduce((sum, v) => sum + v.qa_defects_fixed, 0) / extendedInsights.velocity.length)
      : 0;
    const qaAvgVelocityRatio = extendedInsights.velocity.length > 0
      ? Math.round((extendedInsights.velocity.reduce((sum, v) => sum + v.qa_velocity_ratio, 0) / extendedInsights.velocity.length) * 100) / 100
      : 0;

    // Calculate averages from velocity data - Prod
    const prodAvgNewPerSprint = extendedInsights.velocity.length > 0
      ? Math.round(extendedInsights.velocity.reduce((sum, v) => sum + v.prod_new_defects_found, 0) / extendedInsights.velocity.length)
      : 0;
    const prodAvgFixedPerSprint = extendedInsights.velocity.length > 0
      ? Math.round(extendedInsights.velocity.reduce((sum, v) => sum + v.prod_defects_fixed, 0) / extendedInsights.velocity.length)
      : 0;
    const prodAvgVelocityRatio = extendedInsights.velocity.length > 0
      ? Math.round((extendedInsights.velocity.reduce((sum, v) => sum + v.prod_velocity_ratio, 0) / extendedInsights.velocity.length) * 100) / 100
      : 0;

    // Calculate averages from velocity data - Total
    const totalAvgNewPerSprint = extendedInsights.velocity.length > 0
      ? Math.round(extendedInsights.velocity.reduce((sum, v) => sum + v.total_new_defects_found, 0) / extendedInsights.velocity.length)
      : 0;
    const totalAvgFixedPerSprint = extendedInsights.velocity.length > 0
      ? Math.round(extendedInsights.velocity.reduce((sum, v) => sum + v.total_defects_fixed, 0) / extendedInsights.velocity.length)
      : 0;
    const totalAvgVelocityRatio = extendedInsights.velocity.length > 0
      ? Math.round((extendedInsights.velocity.reduce((sum, v) => sum + v.total_velocity_ratio, 0) / extendedInsights.velocity.length) * 100) / 100
      : 0;

    return {
      // Application context
      application_name: applicationName,
      sprint_count: sprintCount,

      // Current sprint summary
      current_sprint_name: currentSprint?.sprint_name || "N/A",
      total_open_defects: currentDefects?.total_open_defects || 0,
      blocker_critical_count: currentDefects?.critical_severity || 0,
      high_count: currentDefects?.high_severity || 0,
      medium_count: currentDefects?.medium_severity || 0,
      low_count: currentDefects?.low_severity || 0,

      // Environment distribution
      qa_total: extendedInsights.environmentDistribution.qa_total,
      prod_total: extendedInsights.environmentDistribution.prod_total,
      qa_percent: extendedInsights.environmentDistribution.qa_percent,
      prod_percent: extendedInsights.environmentDistribution.prod_percent,
      qa_blocker_critical: extendedInsights.environmentDistribution.qa_blocker_critical,
      prod_blocker_critical: extendedInsights.environmentDistribution.prod_blocker_critical,

      // Sprint comparison
      previous_sprint_name: extendedInsights.sprintComparison.previous_sprint,
      previous_total: extendedInsights.sprintComparison.previous_total,
      change_count: extendedInsights.sprintComparison.change_count,
      change_percent: extendedInsights.sprintComparison.change_percent,
      trend_direction: extendedInsights.sprintComparison.trend_direction,

      // Velocity metrics - QA
      qa_current_new_defects_found: currentVelocity?.qa_new_defects_found || 0,
      qa_current_defects_fixed: currentVelocity?.qa_defects_fixed || 0,
      qa_current_net_change: currentVelocity?.qa_net_change || 0,
      qa_current_velocity_ratio: currentVelocity?.qa_velocity_ratio || 0,
      qa_avg_new_per_sprint: qaAvgNewPerSprint,
      qa_avg_fixed_per_sprint: qaAvgFixedPerSprint,
      qa_avg_velocity_ratio: qaAvgVelocityRatio,

      // Velocity metrics - Prod
      prod_current_new_defects_found: currentVelocity?.prod_new_defects_found || 0,
      prod_current_defects_fixed: currentVelocity?.prod_defects_fixed || 0,
      prod_current_net_change: currentVelocity?.prod_net_change || 0,
      prod_current_velocity_ratio: currentVelocity?.prod_velocity_ratio || 0,
      prod_avg_new_per_sprint: prodAvgNewPerSprint,
      prod_avg_fixed_per_sprint: prodAvgFixedPerSprint,
      prod_avg_velocity_ratio: prodAvgVelocityRatio,

      // Velocity metrics - Combined totals
      total_current_new_defects_found: currentVelocity?.total_new_defects_found || 0,
      total_current_defects_fixed: currentVelocity?.total_defects_fixed || 0,
      total_current_net_change: currentVelocity?.total_net_change || 0,
      total_current_velocity_ratio: currentVelocity?.total_velocity_ratio || 0,
      total_avg_new_per_sprint: totalAvgNewPerSprint,
      total_avg_fixed_per_sprint: totalAvgFixedPerSprint,
      total_avg_velocity_ratio: totalAvgVelocityRatio,

      // Resolution rate
      total_fixed_last_3_sprints: extendedInsights.resolutionRate.total_fixed_last_3_sprints,
      total_new_last_3_sprints: extendedInsights.resolutionRate.total_new_last_3_sprints,
      avg_resolution_rate: extendedInsights.resolutionRate.avg_resolution_rate,
      current_sprint_resolution_rate: extendedInsights.resolutionRate.current_sprint_resolution_rate,

      // Aging / carried over
      carried_over_count: extendedInsights.aging.carried_over_count,
      new_this_sprint_count: extendedInsights.aging.new_this_sprint_count,
      carry_over_percent: extendedInsights.aging.carry_over_percent,

      // Historical data for trend analysis
      velocity_trend: extendedInsights.velocity,
      severity_trend: extendedInsights.severityTrend,

      // Cross-sprint backlog analysis
      cross_sprint_analysis: extendedInsights.crossSprintAnalysis,
      backlog_progression: extendedInsights.crossSprintAnalysis.progression,
      backlog_trend: extendedInsights.crossSprintAnalysis.backlog_trend,
      overall_backlog_change: extendedInsights.crossSprintAnalysis.overall_backlog_change,
      overall_backlog_change_pct: extendedInsights.crossSprintAnalysis.overall_backlog_change_pct,
      total_new_all_sprints: extendedInsights.crossSprintAnalysis.total_new_all_sprints,
      total_fixed_all_sprints: extendedInsights.crossSprintAnalysis.total_fixed_all_sprints,
      overall_fix_rate_pct: extendedInsights.crossSprintAnalysis.overall_fix_rate_pct,
      consecutive_growth_sprints: extendedInsights.crossSprintAnalysis.consecutive_growth_sprints,
      consecutive_reduction_sprints: extendedInsights.crossSprintAnalysis.consecutive_reduction_sprints,
      sprints_with_insufficient_capacity: extendedInsights.crossSprintAnalysis.sprints_with_insufficient_capacity,

      // Defect allocation capacity from sprint_categorization
      defect_allocation: extendedInsights.defectAllocation,
      allocation_by_sprint: extendedInsights.defectAllocation.allocation_by_sprint,
      total_defect_points_allocated: extendedInsights.defectAllocation.total_defect_points_allocated,
      total_defect_points_completed: extendedInsights.defectAllocation.total_defect_points_completed,
      avg_defect_allocation_pct: extendedInsights.defectAllocation.avg_defect_allocation_pct,
      avg_defect_completion_pct: extendedInsights.defectAllocation.avg_defect_completion_pct,
      sprints_with_defect_allocation: extendedInsights.defectAllocation.sprints_with_defect_allocation,
      sprints_with_high_allocation: extendedInsights.defectAllocation.sprints_with_high_allocation,
      sprints_with_low_completion: extendedInsights.defectAllocation.sprints_with_low_completion,
      allocation_vs_resolution_gap: extendedInsights.defectAllocation.allocation_vs_resolution_gap,

      // Full category allocation for scenario analysis (all 5 categories)
      full_category_allocation: extendedInsights.fullCategoryAllocation,
      categories_aggregated: extendedInsights.fullCategoryAllocation.categories_aggregated,
      categories_by_sprint: extendedInsights.fullCategoryAllocation.categories_by_sprint,
      highest_allocation_category: extendedInsights.fullCategoryAllocation.highest_allocation_category,
      highest_allocation_pct: extendedInsights.fullCategoryAllocation.highest_allocation_pct,
      lowest_allocation_category: extendedInsights.fullCategoryAllocation.lowest_allocation_category,
      lowest_allocation_pct: extendedInsights.fullCategoryAllocation.lowest_allocation_pct,
    };
  }

  /**
   * Generate TOP 3 INSIGHTS for UI display
   * This is the main function used by get_all_metrics for the functional defects card
   * ✅ FIX CRITICAL-3: Added timeout protection to prevent infinite hangs
   */
  async generateTop3Insights(
    dataFrame: FunctionalDefectsDataFrame,
    modelName: SupportedModel = "gemini-2.5-flash",
    timeoutMs: number = 25000  // Reduced to fit within gateway 60s budget
  ): Promise<Top3InsightsResult> {
    console.log(`[FunctionalDefectsAnalysisService] Generating top 3 insights with model: ${modelName} (timeout: ${timeoutMs}ms)`);

    // Calculate derived metrics for better insights
    const totalDefects = dataFrame.total_open_defects;
    const blockerCriticalPercent = totalDefects > 0
      ? Math.round((dataFrame.blocker_critical_count / totalDefects) * 100)
      : 0;
    const prodBlockerCriticalPercent = dataFrame.prod_total > 0
      ? Math.round((dataFrame.prod_blocker_critical / dataFrame.prod_total) * 100)
      : 0;

    // Velocity trend analysis
    const velocityTrending = dataFrame.velocity_trend.length >= 3
      ? this.analyzeVelocityTrend(dataFrame.velocity_trend)
      : "insufficient data";

    // Severity trend analysis
    const severityTrending = dataFrame.severity_trend.length >= 3
      ? this.analyzeSeverityTrend(dataFrame.severity_trend)
      : "insufficient data";

    const userPrompt = `
Analyze this functional defects data across ALL ${dataFrame.sprint_count} SPRINTS and provide EXACTLY 3 cross-sprint insights:

## ⭐ DIMENSION 1: CROSS-SPRINT BACKLOG PROGRESSION (MOST IMPORTANT - Look at ALL sprints!)
**Backlog Trend Across ${dataFrame.cross_sprint_analysis.total_sprints} Sprints:**
- Overall Trend: **${dataFrame.backlog_trend.toUpperCase()}** ${dataFrame.backlog_trend === "growing" ? "⚠️ BACKLOG NOT REDUCING!" : dataFrame.backlog_trend === "reducing" ? "✅ GOOD PROGRESS" : ""}
- First Sprint Backlog: ${dataFrame.cross_sprint_analysis.first_sprint_backlog} defects
- Latest Sprint Backlog: ${dataFrame.cross_sprint_analysis.last_sprint_backlog} defects
- Overall Change: ${dataFrame.overall_backlog_change > 0 ? "+" : ""}${dataFrame.overall_backlog_change} defects (${dataFrame.overall_backlog_change_pct}%)
${dataFrame.overall_backlog_change > 0 ? "⚠️ BACKLOG INCREASED ACROSS SPRINTS - NOT REDUCING SIGNIFICANTLY!" : dataFrame.overall_backlog_change < 0 ? "✅ BACKLOG REDUCED ACROSS SPRINTS" : ""}

**Capacity Analysis Across ALL Sprints:**
- Total New Defects Found (all sprints): ${dataFrame.total_new_all_sprints}
- Total Defects Fixed (all sprints): ${dataFrame.total_fixed_all_sprints}
- **Overall Resolution Rate: ${dataFrame.overall_fix_rate_pct}%** (Average of per-sprint rates) ${dataFrame.overall_fix_rate_pct < 15 ? "⚠️ NOT ENOUGH CAPACITY FOR DEFECTS!" : "✅ GOOD RESOLUTION RATE"}
- Sprints with Insufficient Capacity (fixed < new): ${dataFrame.sprints_with_insufficient_capacity} of ${dataFrame.cross_sprint_analysis.total_sprints} ${dataFrame.sprints_with_insufficient_capacity > dataFrame.cross_sprint_analysis.total_sprints / 2 ? "⚠️ MAJORITY HAD CAPACITY GAP!" : ""}

**Consecutive Sprint Patterns:**
- Consecutive Sprints with Backlog Growth: ${dataFrame.consecutive_growth_sprints} ${dataFrame.consecutive_growth_sprints >= 3 ? "⚠️ CHRONIC GROWTH PATTERN!" : ""}
- Consecutive Sprints with Backlog Reduction: ${dataFrame.consecutive_reduction_sprints} ${dataFrame.consecutive_reduction_sprints >= 3 ? "✅ SUSTAINED IMPROVEMENT!" : ""}

**Sprint-by-Sprint Backlog Flow:**
${dataFrame.backlog_progression.map((p, i) => `- ${p.sprint_name}: Opening=${p.opening_backlog} → +${p.new_defects_found} new, -${p.defects_fixed} fixed → Closing=${p.closing_backlog} (${p.net_change > 0 ? "⚠️ +" : ""}${p.net_change}, Resolution Rate: ${p.fix_rate_pct}%)`).join('\n')}

## DIMENSION 2: CURRENT SPRINT SUMMARY
- Application: ${dataFrame.application_name}
- Current Sprint: ${dataFrame.current_sprint_name}
- Total Open Defects: ${dataFrame.total_open_defects}
- Blocker/Critical: ${dataFrame.blocker_critical_count} (${blockerCriticalPercent}% of total)
- High: ${dataFrame.high_count}
- Medium: ${dataFrame.medium_count}
- Low: ${dataFrame.low_count}

## DIMENSION 3: ENVIRONMENT DISTRIBUTION (QA vs Production)
- **QA Defects**: ${dataFrame.qa_total} (${dataFrame.qa_percent}%)
  - QA Blocker/Critical: ${dataFrame.qa_blocker_critical}
- **Production Defects**: ${dataFrame.prod_total} (${dataFrame.prod_percent}%) ${dataFrame.prod_total > dataFrame.qa_total ? "⚠️ PROD > QA" : ""}
  - Prod Blocker/Critical: ${dataFrame.prod_blocker_critical} ${dataFrame.prod_blocker_critical > 0 ? "⚠️ PRODUCTION CRITICAL ISSUES" : ""}
- Prod Blocker/Critical Rate: ${prodBlockerCriticalPercent}%

## DIMENSION 4: SPRINT-OVER-SPRINT COMPARISON (Last 2 Sprints)
- Previous Sprint: ${dataFrame.previous_sprint_name} (${dataFrame.previous_total} defects)
- Current Sprint: ${dataFrame.current_sprint_name} (${dataFrame.total_open_defects} defects)
- Change: ${dataFrame.change_count > 0 ? "+" : ""}${dataFrame.change_count} (${dataFrame.change_percent}%)
- Trend Direction: ${dataFrame.trend_direction.toUpperCase()} ${dataFrame.trend_direction === "up" ? "⚠️ BACKLOG GROWING" : dataFrame.trend_direction === "down" ? "✅ BACKLOG SHRINKING" : ""}

## DIMENSION 5: VELOCITY METRICS (Discovery vs Resolution) - SEPARATED BY ENVIRONMENT
### QA Velocity:
- Current Sprint:
  - QA New Defects Found: ${dataFrame.qa_current_new_defects_found}
  - QA Defects Fixed: ${dataFrame.qa_current_defects_fixed}
  - QA Net Change: ${dataFrame.qa_current_net_change > 0 ? "+" : ""}${dataFrame.qa_current_net_change}
  - QA Velocity Ratio: ${dataFrame.qa_current_velocity_ratio} ${dataFrame.qa_current_velocity_ratio < 1 ? "⚠️ QA DISCOVERY OUTPACING RESOLUTION" : "✅ QA FIXING FASTER THAN FINDING"}
- QA Averages (last ${dataFrame.sprint_count} sprints):
  - Avg QA New/Sprint: ${dataFrame.qa_avg_new_per_sprint}
  - Avg QA Fixed/Sprint: ${dataFrame.qa_avg_fixed_per_sprint}
  - Avg QA Velocity Ratio: ${dataFrame.qa_avg_velocity_ratio}

### Production Velocity:
- Current Sprint:
  - Prod New Defects Found: ${dataFrame.prod_current_new_defects_found}
  - Prod Defects Fixed: ${dataFrame.prod_current_defects_fixed}
  - Prod Net Change: ${dataFrame.prod_current_net_change > 0 ? "+" : ""}${dataFrame.prod_current_net_change}
  - Prod Velocity Ratio: ${dataFrame.prod_current_velocity_ratio} ${dataFrame.prod_current_velocity_ratio < 1 ? "⚠️ PROD DISCOVERY OUTPACING RESOLUTION" : "✅ PROD FIXING FASTER THAN FINDING"}
- Prod Averages (last ${dataFrame.sprint_count} sprints):
  - Avg Prod New/Sprint: ${dataFrame.prod_avg_new_per_sprint}
  - Avg Prod Fixed/Sprint: ${dataFrame.prod_avg_fixed_per_sprint}
  - Avg Prod Velocity Ratio: ${dataFrame.prod_avg_velocity_ratio}

### Combined Totals:
- Current Sprint:
  - Total New Defects Found: ${dataFrame.total_current_new_defects_found}
  - Total Defects Fixed: ${dataFrame.total_current_defects_fixed}
  - Total Net Change: ${dataFrame.total_current_net_change > 0 ? "+" : ""}${dataFrame.total_current_net_change}
  - Total Velocity Ratio: ${dataFrame.total_current_velocity_ratio}
- Total Averages (last ${dataFrame.sprint_count} sprints):
  - Avg Total New/Sprint: ${dataFrame.total_avg_new_per_sprint}
  - Avg Total Fixed/Sprint: ${dataFrame.total_avg_fixed_per_sprint}
  - Avg Total Velocity Ratio: ${dataFrame.total_avg_velocity_ratio}

## DIMENSION 6: RESOLUTION RATE
- Last 3 Sprints:
  - Total New: ${dataFrame.total_new_last_3_sprints}
  - Total Fixed: ${dataFrame.total_fixed_last_3_sprints}
  - Avg Resolution Rate: ${dataFrame.avg_resolution_rate}% ${dataFrame.avg_resolution_rate < 50 ? "⚠️ LOW RESOLUTION RATE" : ""}
- Current Sprint Resolution Rate: ${dataFrame.current_sprint_resolution_rate}%

## DIMENSION 7: DEFECT AGING / CARRY-OVER
- Carried Over from Previous Sprint: ${dataFrame.carried_over_count} (${dataFrame.carry_over_percent}%) ${dataFrame.carry_over_percent > 70 ? "⚠️ HIGH CARRY-OVER" : ""}
- New This Sprint: ${dataFrame.new_this_sprint_count}
- This indicates: ${dataFrame.carry_over_percent > 70 ? "Chronic backlog - defects not being addressed" : dataFrame.carry_over_percent > 50 ? "Moderate carry-over - room for improvement" : "Healthy backlog turnover"}

## DIMENSION 8: VELOCITY TREND (over ${dataFrame.velocity_trend.length} sprints) - SEPARATED BY ENVIRONMENT
${dataFrame.velocity_trend.map((v, i) => `- Sprint ${i + 1} (${v.sprint_name}):
  - QA: New=${v.qa_new_defects_found}, Fixed=${v.qa_defects_fixed}, Net=${v.qa_net_change > 0 ? "+" : ""}${v.qa_net_change}, Ratio=${v.qa_velocity_ratio}
  - Prod: New=${v.prod_new_defects_found}, Fixed=${v.prod_defects_fixed}, Net=${v.prod_net_change > 0 ? "+" : ""}${v.prod_net_change}, Ratio=${v.prod_velocity_ratio}
  - Total: New=${v.total_new_defects_found}, Fixed=${v.total_defects_fixed}, Net=${v.total_net_change > 0 ? "+" : ""}${v.total_net_change}, Ratio=${v.total_velocity_ratio}`).join('\n')}
- Velocity Trend: ${velocityTrending}

## DIMENSION 9: SEVERITY TREND (over ${dataFrame.severity_trend.length} sprints)
${dataFrame.severity_trend.map((s, i) => `- Sprint ${i + 1} (${s.sprint_name}): Blocker/Critical=${s.blocker_critical_count}, High=${s.high_count}, Others=${s.others_count}, Total=${s.total}`).join('\n')}
- Severity Trend: ${severityTrending}

## ⭐ DIMENSION 10: DEFECT ALLOCATION CAPACITY (FROM SPRINT PLANNING - CRITICAL!)
**Allocation Summary Across ${dataFrame.defect_allocation.total_sprints} Sprints:**
- Total Defect Points Allocated: ${dataFrame.total_defect_points_allocated} points
- Total Defect Points Completed: ${dataFrame.total_defect_points_completed} points
- **Avg Defect Allocation: ${dataFrame.avg_defect_allocation_pct}%** of sprint capacity ${dataFrame.avg_defect_allocation_pct < 15 ? "⚠️ LOW ALLOCATION FOR DEFECTS!" : dataFrame.avg_defect_allocation_pct >= 25 ? "✅ GOOD ALLOCATION" : ""}
- **Avg Defect Completion Rate: ${dataFrame.avg_defect_completion_pct}%** ${dataFrame.avg_defect_completion_pct < 70 ? "⚠️ NOT COMPLETING ALLOCATED DEFECT WORK!" : "✅ GOOD COMPLETION RATE"}

**Allocation Effectiveness:**
- Sprints with Defect Allocation: ${dataFrame.sprints_with_defect_allocation} of ${dataFrame.defect_allocation.total_sprints}
- Sprints with High Allocation (≥20%): ${dataFrame.sprints_with_high_allocation}
- Sprints with Low Completion (<70%): ${dataFrame.sprints_with_low_completion} ${dataFrame.sprints_with_low_completion > dataFrame.defect_allocation.total_sprints / 2 ? "⚠️ MAJORITY FAILED TO COMPLETE ALLOCATED DEFECT WORK!" : ""}

**Allocation vs Resolution Gap:**
- Gap: ${dataFrame.allocation_vs_resolution_gap > 0 ? "+" : ""}${dataFrame.allocation_vs_resolution_gap.toFixed(1)}% ${dataFrame.allocation_vs_resolution_gap > 10 ? "⚠️ ALLOCATING BUT NOT COMPLETING - CHECK FOR BLOCKERS!" : dataFrame.allocation_vs_resolution_gap < -10 ? "✅ COMPLETING MORE THAN ALLOCATED" : ""}

**Sprint-by-Sprint Defect Allocation:**
${dataFrame.allocation_by_sprint.map((a, i) => `- ${a.sprint_name}: Allocated=${a.defect_points_allocated}pts (${a.defect_allocation_pct}% of ${a.total_sprint_points}pts total), Completed=${a.defect_points_completed}pts (${a.defect_completion_pct}%) ${a.defect_allocation_pct > 0 && a.defect_completion_pct < 70 ? "⚠️ LOW COMPLETION" : ""}`).join('\n')}

## ⭐ DIMENSION 11: FULL CATEGORY ALLOCATION (FOR SCENARIO CAPACITY SHIFT ANALYSIS)
**All 5 Categories Summary (F=Features, E=Enhancements, M=Maintenance, D=Defects, S=Security):**
${dataFrame.categories_aggregated.map(c => `- **${c.category_description}** (${c.category_code}): ${c.allocation_pct}% allocation (${c.total_points} pts, ${c.story_count} stories), ${c.completion_pct}% completed, ~${Math.round(c.story_count / Math.max(1, dataFrame.full_category_allocation.total_sprints))} items/sprint avg`).join('\n')}

**Capacity Shift Source Analysis:**
- **Highest Allocation Category**: ${dataFrame.highest_allocation_category} at ${dataFrame.highest_allocation_pct}% ← SHIFT FROM HERE
- **Lowest Allocation Category**: ${dataFrame.lowest_allocation_category} at ${dataFrame.lowest_allocation_pct}%
- **Current Defect Allocation**: ${dataFrame.full_category_allocation.defect_allocation_pct}%
- **Defect Completion Rate**: ${dataFrame.full_category_allocation.defect_completion_pct}%

**Sprint-by-Sprint Category Breakdown:**
${dataFrame.categories_by_sprint.slice(-3).map(sprint => {
  const catBreakdown = sprint.categories.map(c => `${c.category_code}:${c.allocation_pct}%`).join(', ');
  return `- ${sprint.sprint_name}: Total=${sprint.total_sprint_points}pts [${catBreakdown}]`;
}).join('\n')}

**USE THIS DATA FOR SCENARIO CARDS:**
- In "investment" array: Show capacity shift FROM ${dataFrame.highest_allocation_category} (${dataFrame.highest_allocation_pct}%) TO Defects
- In "improvements" array: Show expected backlog reduction percentages with actual numbers
- In "businessImpact": Show trade-off impact on ${dataFrame.highest_allocation_category} category

## ⭐ CROSS-SPRINT ANALYSIS REQUIRED (PRIORITY - Focus on ALL sprints, not just current!)
Analyze these patterns across ALL ${dataFrame.cross_sprint_analysis.total_sprints} sprints:

**1. BACKLOG TREND ACROSS ALL SPRINTS (MOST IMPORTANT!):**
- Overall Trend: ${dataFrame.backlog_trend.toUpperCase()} - ${dataFrame.overall_backlog_change > 0 ? `Backlog INCREASED by ${dataFrame.overall_backlog_change} (${dataFrame.overall_backlog_change_pct}%) - NOT REDUCING!` : dataFrame.overall_backlog_change < 0 ? `Backlog REDUCED by ${Math.abs(dataFrame.overall_backlog_change)} (${Math.abs(dataFrame.overall_backlog_change_pct)}%) - GOOD!` : "Backlog STABLE"}
- Consecutive Growth Sprints: ${dataFrame.consecutive_growth_sprints} ${dataFrame.consecutive_growth_sprints >= 2 ? "⚠️ PATTERN OF GROWTH" : ""}
- Consecutive Reduction Sprints: ${dataFrame.consecutive_reduction_sprints}

**2. DEFECT ALLOCATION VS ACTUAL RESOLUTION (CRITICAL CORRELATION!):**
- Avg Defect Allocation: ${dataFrame.avg_defect_allocation_pct}% of sprint capacity
- Avg Completion of Allocated Work: ${dataFrame.avg_defect_completion_pct}%
- Backlog Trend: ${dataFrame.backlog_trend.toUpperCase()}
${dataFrame.avg_defect_allocation_pct >= 15 && dataFrame.avg_defect_completion_pct >= 70 && dataFrame.backlog_trend === "growing" ? "⚠️ ALLOCATING AND COMPLETING BUT BACKLOG STILL GROWING - ROOT CAUSE ISSUE!" : ""}
${dataFrame.avg_defect_allocation_pct < 15 && dataFrame.backlog_trend === "growing" ? "⚠️ LOW ALLOCATION CORRELATES WITH GROWING BACKLOG - INCREASE DEFECT CAPACITY!" : ""}
${dataFrame.avg_defect_allocation_pct >= 15 && dataFrame.avg_defect_completion_pct < 70 ? "⚠️ ALLOCATING BUT NOT COMPLETING - CHECK FOR BLOCKERS/ESTIMATION ISSUES!" : ""}

**3. CAPACITY ALLOCATION ACROSS ALL SPRINTS:**
- Overall Resolution Rate: ${dataFrame.overall_fix_rate_pct}% (${dataFrame.total_fixed_all_sprints} fixed / (${dataFrame.cross_sprint_analysis.first_sprint_backlog} opening backlog + ${dataFrame.total_new_all_sprints} new))
- Sprints with Insufficient Capacity: ${dataFrame.sprints_with_insufficient_capacity} of ${dataFrame.cross_sprint_analysis.total_sprints}
${dataFrame.overall_fix_rate_pct < 15 ? `⚠️ Only ${dataFrame.overall_fix_rate_pct}% resolution rate - NEED MORE DEFECT CAPACITY!` : "✅ Good resolution rate across sprints"}

**4. Production Critical Risk**: ${dataFrame.prod_blocker_critical} Prod Blocker/Critical (${prodBlockerCriticalPercent}%)

**5. Velocity Health**: Current ratio ${dataFrame.total_current_velocity_ratio}, Avg ratio ${dataFrame.total_avg_velocity_ratio}

**6. Carry-Over Burden**: ${dataFrame.carry_over_percent}% defects carried over

Return EXACTLY 3 insights as a JSON array. At least ONE insight MUST address defect allocation capacity and whether the team is allocating enough AND completing the allocated defect work:`;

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
        { timeoutMs, operationName: "FunctionalDefectsTop3Insights" }
      );

      console.log(`[FunctionalDefectsAnalysisService] LLM response received, parsing...`);

      // Parse the JSON array response
      const jsonMatch = text.match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]);
        const insights: Top3Insight[] = parsed.slice(0, 3).map((item: any, index: number) => {
          // Parse recommendations if present
          const recommendations: InsightRecommendation[] = (item.recommendations || []).slice(0, 3).map((rec: any) => {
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
                investment: (rec.scenario?.investment || []).map((i: any) => ({
                  label: i.label || "",
                  value: i.value || "",
                })),
                improvements: (rec.scenario?.improvements || []).map((i: any) => ({
                  label: i.label || "",
                  value: i.value || "",
                })),
                // Parse categoryImpacted with metrics array
                categoryImpacted: rec.scenario?.categoryImpacted ? {
                  categoryName: rec.scenario.categoryImpacted.categoryName || "",
                  metrics: (rec.scenario.categoryImpacted.metrics || []).map((m: any) => ({
                    label: m.label || "",
                    value: m.value || "",
                    color: m.color,
                  })),
                } : undefined,
                // Legacy businessImpact for backward compatibility
                businessImpact: rec.scenario?.businessImpact ? {
                  roi: rec.scenario.businessImpact.roi || "",
                  savings: rec.scenario.businessImpact.savings || "",
                  benefit: rec.scenario.businessImpact.benefit || "",
                  metric: rec.scenario.businessImpact.metric || "",
                  metricValue: rec.scenario.businessImpact.metricValue || "",
                } : undefined,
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
            console.log(`[FunctionalDefectsAnalysisService] Mixed ${validRecommendations.length} valid LLM recs with ${fallbackRecs.length} fallback recs`);
          } else {
            // All recommendations are invalid, use fallback
            finalRecommendations = this.generateDefaultRecommendations(dataFrame, item);
            console.log(`[FunctionalDefectsAnalysisService] Using fallback recommendations (LLM returned empty scenarios)`);
          }

          return {
            id: index + 1,
            title: item.title || `Insight ${index + 1}`,
            description: item.description || "No description available",
            severity: item.severity || "info",
            icon: item.icon || "bug",
            recommendations: finalRecommendations,
          };
        });

        const totalRecs = insights.reduce((sum, i) => sum + i.recommendations.length, 0);
        console.log(`[FunctionalDefectsAnalysisService] ✓ Generated ${insights.length} insights with ${totalRecs} recommendations`);

        return {
          insights,
          generatedAt: new Date().toISOString(),
          model: modelName,
        };
      }

      // Fallback if parsing fails
      console.warn(`[FunctionalDefectsAnalysisService] Failed to parse LLM response, using fallback`);
      return this.generateFallbackInsights(dataFrame);

    } catch (error: any) {
      // ✅ FIX CRITICAL-3: Handle timeout specifically
      if (error instanceof TimeoutError) {
        console.error(`[FunctionalDefectsAnalysisService] LLM call timed out after ${timeoutMs}ms`);
        return this.generateFallbackInsights(dataFrame);
      }

      console.error(`[FunctionalDefectsAnalysisService] Top 3 insights generation failed:`, error.message);
      return this.generateFallbackInsights(dataFrame);
    }
  }

  /**
   * Generate default recommendations when LLM doesn't provide them
   * Creates data-driven recommendations based on the insight type and metrics
   */
  private generateDefaultRecommendations(
    dataFrame: FunctionalDefectsDataFrame,
    insight: { title?: string; severity?: string; description?: string }
  ): InsightRecommendation[] {
    const recommendations: InsightRecommendation[] = [];
    const title = insight.title?.toLowerCase() || "";
    const severity = insight.severity || "medium";
    const currentBacklog = dataFrame.cross_sprint_analysis?.last_sprint_backlog || dataFrame.total_open_defects;
    const sprintCount = dataFrame.sprint_count || 4;

    // Generate projection data helper with labels starting from current sprint
    const currentSprintName = dataFrame.current_sprint_name || "Current";
    const generateProjection = (
      current: number,
      targetReduction: number,
      sprints: number
    ): { labels: string[]; current: number[]; projected: number[] } => {
      const labels: string[] = [];
      const currentTrend: number[] = [];
      const projectedTrend: number[] = [];
      const growthRate = dataFrame.backlog_trend === "growing" ? 0.08 : 0.02;
      const reductionPerSprint = targetReduction / sprints;

      // First point is current sprint (baseline)
      labels.push(currentSprintName);
      currentTrend.push(Math.round(current));
      projectedTrend.push(Math.round(current));

      // Future sprints
      for (let i = 1; i <= sprints; i++) {
        labels.push(`Sprint +${i}`);
        currentTrend.push(Math.round(current * (1 + growthRate * i)));
        projectedTrend.push(Math.round(Math.max(current - reductionPerSprint * i, current * 0.3)));
      }
      return { labels, current: currentTrend, projected: projectedTrend };
    };

    // Get category shift source info
    const shiftFromCategory = dataFrame.highest_allocation_category || "Features";
    const shiftFromPct = dataFrame.highest_allocation_pct || 40;
    const capacityShiftPct = Math.min(10, shiftFromPct - 25); // Shift up to 10%, leaving at least 25%
    const targetDefectAllocation = Math.round(dataFrame.avg_defect_allocation_pct + capacityShiftPct);

    // Backlog growth / capacity issues
    if (title.includes("backlog") || title.includes("growing") || title.includes("capacity")) {
      recommendations.push({
        title: "Increase Defect Capacity Allocation",
        impact: "HIGH",
        details: `Shift ${capacityShiftPct}% capacity from ${shiftFromCategory} (${shiftFromPct}%) to defect resolution, increasing defect allocation from ${dataFrame.avg_defect_allocation_pct}% to ${targetDefectAllocation}%. This will help reduce the ${currentBacklog} defect backlog over 3 sprints.`,
        metrics: [
          { label: "Target Defect Allocation", value: `${targetDefectAllocation}%` },
          { label: "Backlog Reduction", value: `-${Math.round(currentBacklog * 0.4)} defects` },
          { label: `${shiftFromCategory} Reduced`, value: `-${capacityShiftPct}%`, color: "#f59e0b" },
          { label: "Items Deferred", value: `${Math.round(capacityShiftPct * 0.5)}-${Math.round(capacityShiftPct * 0.6)}/sprint`, color: "#ef4444" },
        ],
        scenario: {
          title: "Capacity Shift Scenario",
          timeline: "Next 3 Sprints",
          current: {
            "Defect Backlog": `${currentBacklog} defects`,
            "Defect Allocation": `${dataFrame.avg_defect_allocation_pct}%`,
            [`${shiftFromCategory} Allocation`]: `${shiftFromPct}%`,
            "Resolution Rate": `${dataFrame.overall_fix_rate_pct}%`,
          },
          projected: {
            "Defect Backlog": `${Math.round(currentBacklog * 0.6)} defects`,
            "Defect Allocation": `${targetDefectAllocation}%`,
            [`${shiftFromCategory} Allocation`]: `${shiftFromPct - capacityShiftPct}%`,
            "Resolution Rate": `${Math.min(Math.round(dataFrame.overall_fix_rate_pct * 1.4), 30)}%`,
          },
          projectionData: generateProjection(currentBacklog, currentBacklog * 0.4, 3),
          investment: [
            { label: "Capacity Source", value: `Shift ${capacityShiftPct}% from ${shiftFromCategory}` },
            { label: "New Team Members", value: "0 (capacity reallocation)" },
            { label: "Duration", value: "3 sprints" },
            { label: "Target Defect Allocation", value: `${targetDefectAllocation}% (from ${dataFrame.avg_defect_allocation_pct}%)` },
          ],
          improvements: [
            { label: "Backlog Reduction", value: `-${Math.round(currentBacklog * 0.4)} defects (from ${currentBacklog} to ${Math.round(currentBacklog * 0.6)})` },
            { label: "Resolution Rate", value: `+${Math.round(dataFrame.overall_fix_rate_pct * 0.4)}% (from ${dataFrame.overall_fix_rate_pct}% to ${Math.min(Math.round(dataFrame.overall_fix_rate_pct * 1.4), 30)}%)` },
            { label: "Carry-Over Reduction", value: `-${Math.round(dataFrame.carry_over_percent * 0.3)}% (from ${dataFrame.carry_over_percent}% to ${Math.round(dataFrame.carry_over_percent * 0.7)}%)` },
            { label: "Velocity Improvement", value: `+${Math.round(dataFrame.avg_defect_completion_pct * 0.15)}% completion/sprint` },
          ],
          categoryImpacted: {
            categoryName: shiftFromCategory,
            metrics: [
              { label: "Capacity Shift", value: `${shiftFromPct}% → ${shiftFromPct - capacityShiftPct}%`, color: "#f59e0b" },
              { label: "Items Deferred", value: `${Math.round(capacityShiftPct * 0.5)}-${Math.round(capacityShiftPct * 0.6)}/sprint`, color: "#f59e0b" },
              { label: "Story Points Reduced", value: `${Math.round(capacityShiftPct * 0.9)}-${Math.round(capacityShiftPct * 1.1)} story points`, color: "#ef4444" },
            ],
          },
        },
      });

      // Alternative: Add resources instead of shifting capacity
      const additionalStoryPointsNeeded = Math.round(capacityShiftPct * 1.2); // Story points needed per sprint
      const costPerStoryPoint = 10; // $10 per story point
      const sprintCost = additionalStoryPointsNeeded * costPerStoryPoint;
      const totalCost3Sprints = sprintCost * 3;

      recommendations.push({
        title: "Add Resources (Budget Alternative)",
        impact: "MEDIUM",
        details: `Instead of shifting capacity from ${shiftFromCategory}, add ${additionalStoryPointsNeeded} story points/sprint through additional resources. This preserves all existing work streams but increases cost by $${sprintCost}/sprint ($${totalCost3Sprints} over 3 sprints). Trade-off: Higher cost, but no impact on ${shiftFromCategory} deliverables.`,
        metrics: [
          { label: "Additional Capacity", value: `+${additionalStoryPointsNeeded} SP/sprint` },
          { label: "Backlog Reduction", value: `-${Math.round(currentBacklog * 0.4)} defects` },
          { label: "Cost per Sprint", value: `$${sprintCost}`, color: "#f59e0b" },
          { label: "3-Sprint Total Cost", value: `$${totalCost3Sprints}`, color: "#ef4444" },
        ],
        scenario: {
          title: "Add Resources Scenario",
          timeline: "Next 3 Sprints",
          current: {
            "Defect Backlog": `${currentBacklog} defects`,
            "Defect Allocation": `${dataFrame.avg_defect_allocation_pct}%`,
            "Additional Resources": "0",
            "Monthly Cost": "$0",
          },
          projected: {
            "Defect Backlog": `${Math.round(currentBacklog * 0.6)} defects`,
            "Defect Allocation": `${targetDefectAllocation}%`,
            "Additional Resources": `+${additionalStoryPointsNeeded} SP/sprint`,
            "Monthly Cost": `~$${Math.round(sprintCost * 2)}`,
          },
          projectionData: generateProjection(currentBacklog, currentBacklog * 0.4, 3),
          investment: [
            { label: "Resource Type", value: "Contractors / Additional developers" },
            { label: "Capacity Added", value: `${additionalStoryPointsNeeded} story points/sprint` },
            { label: "Duration", value: "3 sprints minimum" },
            { label: "Cost Basis", value: "$10 per story point" },
          ],
          improvements: [
            { label: "Backlog Reduction", value: `-${Math.round(currentBacklog * 0.4)} defects` },
            { label: `${shiftFromCategory} Impact`, value: "None - continues at full capacity" },
            { label: "Team Disruption", value: "Minimal" },
            { label: "Ramp-up Time", value: "1-2 weeks" },
          ],
          categoryImpacted: {
            categoryName: "Budget Impact",
            metrics: [
              { label: "Cost per Sprint", value: `$${sprintCost}`, color: "#f59e0b" },
              { label: "3-Sprint Total", value: `$${totalCost3Sprints}`, color: "#ef4444" },
              { label: "Cost per Story Point", value: "$10/SP", color: "#f59e0b" },
            ],
          },
        },
      });

      recommendations.push({
        title: "Conduct Root Cause Analysis Sprint",
        impact: "MEDIUM",
        details: `Dedicate a sprint to analyze top defect categories and identify root causes. With ${dataFrame.total_new_all_sprints} defects found across ${sprintCount} sprints, understanding patterns can reduce new defect inflow by 30-40%.`,
        metrics: [
          { label: "Total New Defects", value: `${dataFrame.total_new_all_sprints}` },
          { label: "Avg per Sprint", value: `${dataFrame.total_avg_new_per_sprint}` },
          { label: "Target Reduction", value: "30-40%" },
        ],
        scenario: {
          title: "Root Cause Analysis Impact",
          timeline: "Next 3 Sprints",
          current: {
            "New Defects/Sprint": `${dataFrame.total_avg_new_per_sprint}`,
            "Backlog Trend": dataFrame.backlog_trend,
            "Prevention": "Reactive",
            "Quality Gates": "Basic",
          },
          projected: {
            "New Defects/Sprint": `${Math.round(dataFrame.total_avg_new_per_sprint * 0.65)}`,
            "Backlog Trend": "reducing",
            "Prevention": "Proactive",
            "Quality Gates": "Enhanced",
          },
          projectionData: generateProjection(dataFrame.total_avg_new_per_sprint, dataFrame.total_avg_new_per_sprint * 0.35, 3),
          investment: [
            { label: "Analysis Sprint", value: "1 sprint" },
            { label: "Team Time", value: "20% capacity" },
            { label: "Tooling", value: "Defect categorization" },
            { label: "Training", value: "Quality practices" },
          ],
          improvements: [
            { label: "New Defects", value: `-${Math.round(dataFrame.total_avg_new_per_sprint * 0.35)}/sprint` },
            { label: "Rework Time", value: "-25%" },
            { label: "Code Quality", value: "+20%" },
            { label: "Prevention Rate", value: "+35%" },
          ],
          categoryImpacted: {
            categoryName: "Sprint Capacity",
            metrics: [
              { label: "Capacity Shift", value: "100% → 80%", color: "#f59e0b" },
              { label: "Items Deferred", value: "10-12/sprint", color: "#f59e0b" },
              { label: "Story Points Reduced", value: "18-20 story points", color: "#ef4444" },
            ],
          },
        },
      });
    }

    // Production critical issues
    if (title.includes("production") || title.includes("critical") || title.includes("blocker") || dataFrame.prod_blocker_critical > 0) {
      recommendations.push({
        title: "Establish Production Critical Zero Policy",
        impact: "HIGH",
        details: `No new feature work until Prod Blocker/Critical defects are below 3. Currently at ${dataFrame.prod_blocker_critical}. Daily triage meetings and dedicated on-call rotation for production issues.`,
        metrics: [
          { label: "Prod Critical", value: `${dataFrame.prod_blocker_critical}` },
          { label: "Target", value: "<3" },
          { label: "Prod Total", value: `${dataFrame.prod_total}` },
        ],
        scenario: {
          title: "Production Critical Zero Scenario",
          timeline: "Next 2 Sprints",
          current: {
            "Prod Critical": `${dataFrame.prod_blocker_critical}`,
            "Prod Total": `${dataFrame.prod_total}`,
            "Response Time": "48+ hours",
            "Customer Impact": "High",
          },
          projected: {
            "Prod Critical": "<3",
            "Prod Total": `${Math.round(dataFrame.prod_total * 0.6)}`,
            "Response Time": "<24 hours",
            "Customer Impact": "Minimal",
          },
          projectionData: generateProjection(dataFrame.prod_blocker_critical, dataFrame.prod_blocker_critical - 2, 2),
          investment: [
            { label: "Feature Freeze", value: "Partial - 2 sprints" },
            { label: "On-Call Rotation", value: "Dedicated engineer" },
            { label: "Daily Standup", value: "15 min critical triage" },
            { label: "Escalation Path", value: "Defined process" },
          ],
          improvements: [
            { label: "Prod Critical", value: `-${dataFrame.prod_blocker_critical - 2} defects` },
            { label: "Response Time", value: "-50%" },
            { label: "Customer Complaints", value: "-60%" },
            { label: "Stability", value: "+40%" },
          ],
          categoryImpacted: {
            categoryName: "Feature Development",
            metrics: [
              { label: "Capacity Shift", value: "Normal → Blocked", color: "#f59e0b" },
              { label: "Items Deferred", value: "15-20/sprint", color: "#f59e0b" },
              { label: "Story Points Reduced", value: "25-35 story points", color: "#ef4444" },
            ],
          },
        },
      });
    }

    // Resolution rate / velocity issues
    // Note: Resolution Rate = Defects Fixed / (Opening Backlog + New Defects) - typical range is 8-25%
    const targetFixRate = Math.min(Math.round(dataFrame.overall_fix_rate_pct * 1.5), 30);
    if (title.includes("resolution") || title.includes("velocity") || title.includes("fix rate") || dataFrame.avg_resolution_rate < 70) {
      recommendations.push({
        title: `Increase Sprint Resolution Rate to ${targetFixRate}%`,
        impact: "MEDIUM",
        details: `Increase sprint resolution rate from ${dataFrame.overall_fix_rate_pct}% to ${targetFixRate}%. This means resolving ${targetFixRate}% of total addressable defects (backlog + new) each sprint, which will gradually reduce the backlog.`,
        metrics: [
          { label: "Current Rate", value: `${dataFrame.overall_fix_rate_pct}%` },
          { label: "Target Rate", value: `${targetFixRate}%` },
          { label: "Fixed Last 3", value: `${dataFrame.total_fixed_last_3_sprints}` },
        ],
        scenario: {
          title: "Resolution Rate Improvement Scenario",
          timeline: "Next 3 Sprints",
          current: {
            "Resolution Rate": `${dataFrame.overall_fix_rate_pct}%`,
            "Fixed/Sprint": `${dataFrame.total_avg_fixed_per_sprint}`,
            "Backlog Trend": dataFrame.backlog_trend,
            "Velocity Ratio": `${dataFrame.total_avg_velocity_ratio}`,
          },
          projected: {
            "Resolution Rate": `${targetFixRate}%`,
            "Fixed/Sprint": `${Math.round(dataFrame.total_avg_fixed_per_sprint * 1.5)}`,
            "Backlog Trend": "reducing",
            "Velocity Ratio": "1.2",
          },
          projectionData: generateProjection(dataFrame.avg_resolution_rate, -(120 - dataFrame.avg_resolution_rate), 3),
          investment: [
            { label: "Sprint Capacity", value: "+20% for defects" },
            { label: "Prioritization", value: "Age-based queue" },
            { label: "Review Process", value: "Fast-track defects" },
            { label: "Pairing", value: "Bug bash sessions" },
          ],
          improvements: [
            { label: "Resolution Rate", value: `+${targetFixRate - dataFrame.overall_fix_rate_pct}%` },
            { label: "Backlog Reduction", value: "-8/sprint" },
            { label: "Cycle Time", value: "-30%" },
            { label: "Team Morale", value: "+20%" },
          ],
          categoryImpacted: {
            categoryName: "Other Sprint Work",
            metrics: [
              { label: "Capacity Shift", value: "Current → -20%", color: "#f59e0b" },
              { label: "Items Deferred", value: "10-12/sprint", color: "#f59e0b" },
              { label: "Story Points Reduced", value: "18-20 story points", color: "#ef4444" },
            ],
          },
        },
      });
    }

    // Carry-over issues
    if (title.includes("carry") || title.includes("aging") || dataFrame.carry_over_percent > 50) {
      recommendations.push({
        title: "Aging Defect Cleanup Initiative",
        impact: "MEDIUM",
        details: `Prioritize defects older than 2 sprints. ${dataFrame.carry_over_percent}% of current defects are carried over. Create a dedicated cleanup backlog and allocate 15% sprint capacity.`,
        metrics: [
          { label: "Carry-Over", value: `${dataFrame.carry_over_percent}%` },
          { label: "Carried Count", value: `${dataFrame.carried_over_count}` },
          { label: "Target", value: "<40%" },
        ],
        scenario: {
          title: "Aging Defect Cleanup Scenario",
          timeline: "Next 3 Sprints",
          current: {
            "Carry-Over %": `${dataFrame.carry_over_percent}%`,
            "Carried Count": `${dataFrame.carried_over_count}`,
            "Age Visibility": "Low",
            "Prioritization": "FIFO",
          },
          projected: {
            "Carry-Over %": "<40%",
            "Carried Count": `${Math.round(dataFrame.carried_over_count * 0.5)}`,
            "Age Visibility": "Dashboard",
            "Prioritization": "Age-based",
          },
          projectionData: generateProjection(dataFrame.carried_over_count, dataFrame.carried_over_count * 0.5, 3),
          investment: [
            { label: "Sprint Capacity", value: "15% for aging" },
            { label: "Age Tracking", value: "Automated reports" },
            { label: "Triage", value: "Weekly aging review" },
            { label: "SLA", value: "Max 3 sprint age" },
          ],
          improvements: [
            { label: "Carry-Over", value: `-${Math.round(dataFrame.carry_over_percent * 0.4)}%` },
            { label: "Aging Defects", value: `-${Math.round(dataFrame.carried_over_count * 0.5)}` },
            { label: "Predictability", value: "+25%" },
            { label: "Tech Debt", value: "-30%" },
          ],
          categoryImpacted: {
            categoryName: "Sprint Capacity",
            metrics: [
              { label: "Capacity Shift", value: "Current → -15%", color: "#f59e0b" },
              { label: "Items Deferred", value: "7-8/sprint", color: "#f59e0b" },
              { label: "Story Points Reduced", value: "13-15 story points", color: "#ef4444" },
            ],
          },
        },
      });
    }

    // Allocation/completion gap
    if (title.includes("allocation") || title.includes("completion") || dataFrame.allocation_vs_resolution_gap > 10) {
      recommendations.push({
        title: "Defect Estimation Calibration Workshop",
        impact: "MEDIUM",
        details: `Conduct pointing workshop for defect stories. Current completion rate is ${dataFrame.avg_defect_completion_pct}% of allocated work. Better estimation will improve planning accuracy and completion.`,
        metrics: [
          { label: "Completion Rate", value: `${dataFrame.avg_defect_completion_pct}%` },
          { label: "Gap", value: `${dataFrame.allocation_vs_resolution_gap.toFixed(1)}%` },
          { label: "Target Completion", value: "85%" },
        ],
        scenario: {
          title: "Estimation Calibration Scenario",
          timeline: "Next 3 Sprints",
          current: {
            "Completion Rate": `${dataFrame.avg_defect_completion_pct}%`,
            "Estimation Accuracy": "Low",
            "Planning Confidence": "Low",
            "Sprint Predictability": "Variable",
          },
          projected: {
            "Completion Rate": "85%",
            "Estimation Accuracy": "High",
            "Planning Confidence": "High",
            "Sprint Predictability": "Consistent",
          },
          projectionData: generateProjection(dataFrame.avg_defect_completion_pct, -(85 - dataFrame.avg_defect_completion_pct), 3),
          investment: [
            { label: "Workshop", value: "2-hour session" },
            { label: "Historical Analysis", value: "Review past estimates" },
            { label: "Complexity Guide", value: "Defect sizing matrix" },
            { label: "Retrospective", value: "Estimation review" },
          ],
          improvements: [
            { label: "Completion Rate", value: `+${85 - dataFrame.avg_defect_completion_pct}%` },
            { label: "Planning Accuracy", value: "+40%" },
            { label: "Sprint Stability", value: "+30%" },
            { label: "Team Confidence", value: "+25%" },
          ],
          categoryImpacted: {
            categoryName: "Team Time",
            metrics: [
              { label: "Time Investment", value: "2-hour workshop", color: "#f59e0b" },
              { label: "Items Deferred", value: "1-2/sprint", color: "#f59e0b" },
              { label: "Story Points Reduced", value: "5-8 story points", color: "#ef4444" },
            ],
          },
        },
      });
    }

    // If no specific recommendations matched, add generic ones
    if (recommendations.length === 0) {
      recommendations.push({
        title: "Establish Defect Capacity Budget",
        impact: "MEDIUM",
        details: `Reserve 20% minimum sprint capacity for defect work in planning. Current average allocation is ${dataFrame.avg_defect_allocation_pct}%. Consistent allocation improves backlog management.`,
        metrics: [
          { label: "Current Allocation", value: `${dataFrame.avg_defect_allocation_pct}%` },
          { label: "Target Allocation", value: "20%" },
          { label: "Backlog", value: `${currentBacklog} defects` },
        ],
        scenario: {
          title: "Defect Budget Scenario",
          timeline: "Next 3 Sprints",
          current: {
            "Allocation": `${dataFrame.avg_defect_allocation_pct}%`,
            "Backlog": `${currentBacklog}`,
            "Planning": "Ad-hoc",
            "Consistency": "Variable",
          },
          projected: {
            "Allocation": "20%",
            "Backlog": `${Math.round(currentBacklog * 0.7)}`,
            "Planning": "Systematic",
            "Consistency": "Stable",
          },
          projectionData: generateProjection(currentBacklog, currentBacklog * 0.3, 3),
          investment: [
            { label: "Planning Change", value: "20% reserved" },
            { label: "Process", value: "Defect prioritization" },
            { label: "Tracking", value: "Allocation metrics" },
            { label: "Review", value: "Sprint retrospective" },
          ],
          improvements: [
            { label: "Backlog", value: `-${Math.round(currentBacklog * 0.3)} defects` },
            { label: "Predictability", value: "+25%" },
            { label: "Quality Debt", value: "-20%" },
            { label: "Team Focus", value: "+15%" },
          ],
          categoryImpacted: {
            categoryName: shiftFromCategory,
            metrics: [
              { label: "Capacity Shift", value: `${shiftFromPct}% → ${shiftFromPct - (20 - dataFrame.avg_defect_allocation_pct)}%`, color: "#f59e0b" },
              { label: "Items Deferred", value: `${Math.max(1, Math.round((20 - dataFrame.avg_defect_allocation_pct) * 0.2))}-${Math.max(2, Math.round((20 - dataFrame.avg_defect_allocation_pct) * 0.35))}/sprint`, color: "#f59e0b" },
              { label: "Story Points Reduced", value: `${Math.max(5, Math.round((20 - dataFrame.avg_defect_allocation_pct) * 0.8))}-${Math.max(10, Math.round((20 - dataFrame.avg_defect_allocation_pct) * 1.2))} story points`, color: "#ef4444" },
            ],
          },
        },
      });
    }

    // Limit to 2-3 recommendations
    return recommendations.slice(0, 3);
  }

  /**
   * Analyze velocity trend direction (uses total velocity ratio)
   */
  private analyzeVelocityTrend(velocity: DefectVelocityData[]): string {
    if (velocity.length < 2) return "insufficient data";

    const recentRatios = velocity.slice(-3).map(v => v.total_velocity_ratio);
    const avgRecent = recentRatios.reduce((a, b) => a + b, 0) / recentRatios.length;

    // Also analyze QA vs Prod separately
    const qaRatios = velocity.slice(-3).map(v => v.qa_velocity_ratio);
    const prodRatios = velocity.slice(-3).map(v => v.prod_velocity_ratio);
    const avgQa = qaRatios.reduce((a, b) => a + b, 0) / qaRatios.length;
    const avgProd = prodRatios.reduce((a, b) => a + b, 0) / prodRatios.length;

    let trend = "";
    if (avgRecent >= 1.2) trend = "IMPROVING - Team fixing more than finding";
    else if (avgRecent >= 0.8) trend = "STABLE - Balanced discovery and resolution";
    else if (avgRecent >= 0.5) trend = "DECLINING - Discovery outpacing fixes";
    else trend = "CRITICAL - Significant fix capacity gap";

    // Add QA vs Prod comparison
    if (Math.abs(avgQa - avgProd) > 0.3) {
      if (avgQa > avgProd) {
        trend += ` | QA velocity (${avgQa.toFixed(2)}) better than Prod (${avgProd.toFixed(2)})`;
      } else {
        trend += ` | Prod velocity (${avgProd.toFixed(2)}) better than QA (${avgQa.toFixed(2)})`;
      }
    }

    return trend;
  }

  /**
   * Analyze severity trend direction
   */
  private analyzeSeverityTrend(severity: SeverityTrendData[]): string {
    if (severity.length < 2) return "insufficient data";

    const first = severity[0];
    const last = severity[severity.length - 1];

    if (!first || !last) return "insufficient data";

    const blockerCriticalChange = last.blocker_critical_count - first.blocker_critical_count;
    const totalChange = last.total - first.total;

    if (blockerCriticalChange > 2 && totalChange > 0) return "ESCALATING - Critical defects increasing";
    if (blockerCriticalChange < -2) return "IMPROVING - Critical defects decreasing";
    if (totalChange > 5) return "GROWING - Overall defect count rising";
    if (totalChange < -5) return "SHRINKING - Overall defect count falling";
    return "STABLE - No significant severity changes";
  }

  /**
   * Generate fallback insights based on data when LLM fails
   * UPDATED: Now prioritizes cross-sprint backlog analysis and includes recommendations
   */
  private generateFallbackInsights(dataFrame: FunctionalDefectsDataFrame): Top3InsightsResult {
    const insights: Top3Insight[] = [];

    // Insight 1: CROSS-SPRINT BACKLOG TREND (Most Important!)
    let insight1: Omit<Top3Insight, 'recommendations'>;
    if (dataFrame.backlog_trend === "growing" || dataFrame.overall_backlog_change > 0) {
      insight1 = {
        id: 1,
        title: `Backlog Growing Across ${dataFrame.cross_sprint_analysis.total_sprints} Sprints`,
        description: `Defect backlog increased by ${dataFrame.overall_backlog_change} (${dataFrame.overall_backlog_change_pct}%) across all sprints - from ${dataFrame.cross_sprint_analysis.first_sprint_backlog} to ${dataFrame.cross_sprint_analysis.last_sprint_backlog}. ${dataFrame.consecutive_growth_sprints >= 2 ? `Growing for ${dataFrame.consecutive_growth_sprints} consecutive sprints.` : ''} Action: Allocate dedicated capacity for defect reduction.`,
        severity: dataFrame.consecutive_growth_sprints >= 3 ? "critical" : "high",
        icon: "trending",
      };
    } else if (dataFrame.backlog_trend === "reducing" || dataFrame.overall_backlog_change < 0) {
      insight1 = {
        id: 1,
        title: `Backlog Reduced Across ${dataFrame.cross_sprint_analysis.total_sprints} Sprints`,
        description: `Defect backlog decreased by ${Math.abs(dataFrame.overall_backlog_change)} (${Math.abs(dataFrame.overall_backlog_change_pct)}%) across all sprints - from ${dataFrame.cross_sprint_analysis.first_sprint_backlog} to ${dataFrame.cross_sprint_analysis.last_sprint_backlog}. ${dataFrame.consecutive_reduction_sprints >= 2 ? `Reducing for ${dataFrame.consecutive_reduction_sprints} consecutive sprints.` : ''} Good progress on defect management.`,
        severity: "info",
        icon: "shield",
      };
    } else {
      insight1 = {
        id: 1,
        title: `Stable Backlog Across ${dataFrame.cross_sprint_analysis.total_sprints} Sprints`,
        description: `Defect backlog stable at ~${dataFrame.cross_sprint_analysis.last_sprint_backlog} defects across sprints. Overall fix rate: ${dataFrame.overall_fix_rate_pct}% (${dataFrame.total_fixed_all_sprints} fixed / ${dataFrame.total_new_all_sprints} found). Monitor for any trending changes.`,
        severity: "medium",
        icon: "shield",
      };
    }
    insights.push({
      ...insight1,
      recommendations: this.generateDefaultRecommendations(dataFrame, insight1),
    });

    // Insight 2: DEFECT ALLOCATION CAPACITY (From Sprint Planning)
    // Check allocation vs completion correlation
    const hasAllocationData = dataFrame.sprints_with_defect_allocation > 0;
    const lowAllocation = dataFrame.avg_defect_allocation_pct < 15;
    const allocationCompletionGap = dataFrame.allocation_vs_resolution_gap > 10;

    let insight2: Omit<Top3Insight, 'recommendations'>;
    if (hasAllocationData && lowAllocation && dataFrame.backlog_trend === "growing") {
      // Low allocation correlates with growing backlog
      insight2 = {
        id: 2,
        title: `Low Defect Allocation: Only ${dataFrame.avg_defect_allocation_pct}%`,
        description: `Only ${dataFrame.avg_defect_allocation_pct}% of sprint capacity allocated to defects while backlog is ${dataFrame.backlog_trend}. Completed ${dataFrame.total_defect_points_completed} of ${dataFrame.total_defect_points_allocated} allocated points. ${dataFrame.sprints_with_high_allocation} sprints had ≥20% allocation. Action: Increase defect allocation to 20-25%.`,
        severity: "high",
        icon: "clock",
      };
    } else if (hasAllocationData && allocationCompletionGap) {
      // Allocating but not completing
      insight2 = {
        id: 2,
        title: `Allocation-Completion Gap: ${dataFrame.avg_defect_completion_pct}% Completed`,
        description: `Team allocated ${dataFrame.avg_defect_allocation_pct}% capacity for defects but only completed ${dataFrame.avg_defect_completion_pct}% of allocated work. ${dataFrame.sprints_with_low_completion} of ${dataFrame.defect_allocation.total_sprints} sprints had <70% completion. Action: Review estimation accuracy and blockers.`,
        severity: "high",
        icon: "warning",
      };
    } else if (hasAllocationData && dataFrame.avg_defect_allocation_pct >= 15 && dataFrame.avg_defect_completion_pct >= 70 && dataFrame.backlog_trend === "growing") {
      // Allocating and completing but still growing - root cause issue
      insight2 = {
        id: 2,
        title: `Backlog Growing Despite ${dataFrame.avg_defect_allocation_pct}% Allocation`,
        description: `Despite allocating ${dataFrame.avg_defect_allocation_pct}% capacity and completing ${dataFrame.avg_defect_completion_pct}% of defect work, backlog still grew. New defects outpacing fixes. Action: Investigate root cause of defects and improve prevention.`,
        severity: "critical",
        icon: "warning",
      };
    } else if (dataFrame.sprints_with_insufficient_capacity > dataFrame.cross_sprint_analysis.total_sprints / 2) {
      insight2 = {
        id: 2,
        title: `Insufficient Defect Capacity in ${dataFrame.sprints_with_insufficient_capacity} Sprints`,
        description: `${dataFrame.sprints_with_insufficient_capacity} of ${dataFrame.cross_sprint_analysis.total_sprints} sprints had insufficient capacity (fixed < new). ${hasAllocationData ? `Avg allocation: ${dataFrame.avg_defect_allocation_pct}%.` : ''} Overall fix rate: ${dataFrame.overall_fix_rate_pct}%. Action: Reserve 20-30% capacity for defects.`,
        severity: dataFrame.overall_fix_rate_pct < 60 ? "critical" : "high",
        icon: "clock",
      };
    } else if (hasAllocationData && dataFrame.avg_defect_allocation_pct >= 20 && dataFrame.avg_defect_completion_pct >= 80) {
      // Good allocation and completion
      insight2 = {
        id: 2,
        title: `Effective Allocation: ${dataFrame.avg_defect_allocation_pct}% Capacity`,
        description: `Good defect management: ${dataFrame.avg_defect_allocation_pct}% capacity allocated with ${dataFrame.avg_defect_completion_pct}% completion rate. ${dataFrame.sprints_with_high_allocation} sprints had ≥20% allocation. Completed ${dataFrame.total_defect_points_completed} of ${dataFrame.total_defect_points_allocated} allocated points. Maintain approach.`,
        severity: "info",
        icon: "shield",
      };
    } else {
      insight2 = {
        id: 2,
        title: `Resolution Rate: ${dataFrame.overall_fix_rate_pct}% Across Sprints`,
        description: `${dataFrame.overall_fix_rate_pct}% of defects fixed across ${dataFrame.cross_sprint_analysis.total_sprints} sprints. ${hasAllocationData ? `Avg allocation: ${dataFrame.avg_defect_allocation_pct}%, completion: ${dataFrame.avg_defect_completion_pct}%.` : ''} ${dataFrame.sprints_with_insufficient_capacity} sprints had capacity gaps.`,
        severity: dataFrame.overall_fix_rate_pct < 70 ? "high" : "info",
        icon: dataFrame.overall_fix_rate_pct < 70 ? "fix" : "shield",
      };
    }
    insights.push({
      ...insight2,
      recommendations: this.generateDefaultRecommendations(dataFrame, insight2),
    });

    // Insight 3: Production Critical Risk or Severity
    let insight3: Omit<Top3Insight, 'recommendations'>;
    if (dataFrame.prod_blocker_critical > 0) {
      insight3 = {
        id: 3,
        title: `${dataFrame.prod_blocker_critical} Production Critical Defects`,
        description: `${dataFrame.prod_blocker_critical} Blocker/Critical defects in Production. Prod has ${dataFrame.prod_total} total (${dataFrame.prod_percent}%). Combined with ${dataFrame.backlog_trend} backlog trend, ${dataFrame.backlog_trend === "growing" ? "this is a quality risk" : "focus on resolution"}. Action: Triage Prod criticals immediately.`,
        severity: "critical",
        icon: "warning",
      };
    } else if (dataFrame.carry_over_percent > 70) {
      insight3 = {
        id: 3,
        title: `High Carry-Over: ${dataFrame.carry_over_percent}%`,
        description: `${dataFrame.carried_over_count} defects (${dataFrame.carry_over_percent}%) carried over. This pattern contributes to the ${dataFrame.backlog_trend} backlog trend. Current sprint resolution: ${dataFrame.current_sprint_resolution_rate}%. Action: Dedicate capacity to clear carried-over items.`,
        severity: "high",
        icon: "clock",
      };
    } else if (dataFrame.avg_resolution_rate < 50) {
      insight3 = {
        id: 3,
        title: `Low Resolution Rate: ${dataFrame.avg_resolution_rate}%`,
        description: `Only ${dataFrame.avg_resolution_rate}% of discovered defects resolved over last 3 sprints. Fixed ${dataFrame.total_fixed_last_3_sprints} of ${dataFrame.total_new_last_3_sprints} new defects. Action: Review estimation accuracy and team capacity for bug fixes.`,
        severity: "medium",
        icon: "fix",
      };
    } else {
      insight3 = {
        id: 3,
        title: `Healthy Resolution: ${dataFrame.avg_resolution_rate}%`,
        description: `Good resolution rate of ${dataFrame.avg_resolution_rate}% over last 3 sprints. Current sprint at ${dataFrame.current_sprint_resolution_rate}%. Carry-over at manageable ${dataFrame.carry_over_percent}%. Continue current velocity.`,
        severity: "info",
        icon: "fix",
      };
    }
    insights.push({
      ...insight3,
      recommendations: this.generateDefaultRecommendations(dataFrame, insight3),
    });

    return {
      insights,
      generatedAt: new Date().toISOString(),
      model: "fallback",
    };
  }

  /**
   * Main function: Fetch metrics, convert to DataFrame, and generate insights
   */
  async analyzeFunctionalDefects(
    applicationName: string,
    numSprints: number = 6,
    modelName: SupportedModel = "gemini-2.5-flash"
  ): Promise<{
    dataFrame: FunctionalDefectsDataFrame;
    top3Insights: Top3InsightsResult;
    metrics: FunctionalDefectsMetricsResult;
  }> {
    console.log(`[FunctionalDefectsAnalysisService] Starting analysis for: ${applicationName}`);
    const startTime = Date.now();

    try {
      // Step 1: Fetch functional defects metrics
      console.log(`[FunctionalDefectsAnalysisService] Step 1: Fetching metrics...`);
      const metrics = await this.metricsClient.getFunctionalDefectsMetrics(applicationName, numSprints);

      if (metrics.error) {
        throw new Error(`Failed to fetch metrics: ${metrics.error}`);
      }

      // Step 2: Convert to pandas-compatible DataFrame
      console.log(`[FunctionalDefectsAnalysisService] Step 2: Converting to DataFrame...`);
      const dataFrame = this.convertToPandasDataFrame(metrics);

      // Step 3: Generate top 3 insights
      console.log(`[FunctionalDefectsAnalysisService] Step 3: Generating insights with LLM (${modelName})...`);
      const top3Insights = await this.generateTop3Insights(dataFrame, modelName);

      const totalTime = Date.now() - startTime;
      console.log(`[FunctionalDefectsAnalysisService] Analysis completed in ${totalTime}ms`);

      return {
        dataFrame,
        top3Insights,
        metrics,
      };
    } catch (error: any) {
      console.error(`[FunctionalDefectsAnalysisService] Analysis failed:`, error.message);
      throw error;
    }
  }

  /**
   * Get just the DataFrame without LLM analysis (for external processing)
   */
  async getFunctionalDefectsDataFrame(
    applicationName: string,
    numSprints: number = 6
  ): Promise<FunctionalDefectsDataFrame> {
    const metrics = await this.metricsClient.getFunctionalDefectsMetrics(applicationName, numSprints);

    if (metrics.error) {
      throw new Error(`Failed to fetch metrics: ${metrics.error}`);
    }

    return this.convertToPandasDataFrame(metrics);
  }

  /**
   * Cleanup resources (close database connections)
   * ✅ FIX CRITICAL-2: Add cleanup method for graceful shutdown
   */
  async cleanup(): Promise<void> {
    console.log("[FunctionalDefectsAnalysisService] Cleaning up resources...");
    if (this.metricsClient) {
      await this.metricsClient.close();
    }
    FunctionalDefectsAnalysisService.instance = null;
  }

  /**
   * Static cleanup method for singleton
   */
  static async cleanupAll(): Promise<void> {
    if (FunctionalDefectsAnalysisService.instance) {
      await FunctionalDefectsAnalysisService.instance.cleanup();
    }
  }
}

// Export singleton getter
export const getFunctionalDefectsAnalysisService = (): FunctionalDefectsAnalysisService => {
  return FunctionalDefectsAnalysisService.getInstance();
};
