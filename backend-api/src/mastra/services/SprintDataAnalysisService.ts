/**
 * SprintDataAnalysisService - Analyzes sprint/Jira metrics using LLM
 *
 * This service:
 * 1. Fetches sprint data from SprintDataClient (velocity, categorization, rankings)
 * 2. Converts the data to a pandas-compatible JSON structure (for DataFrame conversion)
 * 3. Sends the data to an LLM for pattern analysis and recommendations
 */

import { generateText } from "ai";
import { getModelForAgent } from "../agents/agents";
import type { SupportedModel } from "../api/apiSchema";
import {
  SprintDataClient,
  type SprintDataResult,
  type VelocityTrendRow,
  type WorkCategoryRow,
} from "../databases/SprintDataClient";
// ✅ FIX CRITICAL-3: Import timeout wrapper
import { withTimeout, TimeoutError } from "../utils/timeoutWrapper";

// =============================================================================
// TYPE DEFINITIONS
// =============================================================================

// Pandas-compatible flat structure for sprint data
export interface SprintDataFrame {
  // Application/Team context
  application_name: string;
  team_name: string;
  team_description: string;

  // Current sprint summary
  current_sprint_name: string;
  current_commitment: number;
  current_completed: number;
  current_completed_pct: number;
  current_velocity_change_pct: number;

  // Previous sprint comparison
  previous_sprint_name: string;
  previous_commitment: number;
  previous_completed: number;
  previous_completed_pct: number;
  commitment_change: number;
  completed_change: number;
  completed_pct_change: number;

  // Velocity trend aggregates (last 6 sprints)
  sprint_count: number;
  avg_commitment: number;
  avg_completed: number;
  avg_completed_pct: number;
  total_commitment: number;
  total_completed: number;
  min_completed: number;
  max_completed: number;
  velocity_variance: number; // Standard deviation of completed work

  // Velocity trend direction
  velocity_trend: "improving" | "declining" | "stable";
  velocity_trend_sprints: number; // How many sprints in this direction

  // Commitment vs Delivery gap
  avg_commitment_gap: number; // avg(commitment - completed)
  current_commitment_gap: number;
  overcommitment_sprints: number; // Count of sprints where commitment > completed

  // Team ranking
  team_rank: number;
  total_teams: number;
  team_avg_velocity: number;
  percentile: number; // Top X%

  // Work categorization (current sprint)
  total_categories: number;
  total_story_count: number;
  total_category_points: number;
  total_resolved_points: number;
  category_resolution_pct: number;
  top_category_code: string;
  top_category_points: number;
  top_category_pct: number;

  // Work type distribution using ACTUAL category codes from DB
  // Category codes: F=Feature, U=Upgrade, M=Maintenance, D=Defects, Q=Quality
  feature_work_pct: number;      // F - Feature
  upgrade_work_pct: number;      // U - Upgrade
  maintenance_work_pct: number;  // M - Maintenance
  defects_work_pct: number;      // D - Defects
  quality_work_pct: number;      // Q - Quality
  other_work_pct: number;        // Any other codes

  // ⭐ CROSS-SPRINT ANALYSIS METRICS (for ALL sprints pattern recognition)
  // Velocity progression across all sprints
  first_sprint_velocity: number;    // Velocity in first sprint
  last_sprint_velocity: number;     // Velocity in most recent sprint
  velocity_change_across_sprints: number;  // last - first velocity
  velocity_change_pct: number;      // % change from first to last sprint

  // Completion rate progression
  first_sprint_completion_pct: number;
  last_sprint_completion_pct: number;
  completion_rate_change: number;   // Improvement/decline in completion rate

  // Overcommitment pattern analysis
  consecutive_overcommit_sprints: number;  // How many sprints in a row overcommitted
  avg_overcommit_gap: number;       // Average gap when overcommitting
  total_overcommit_points: number;  // Total points gap across all sprints

  // Non-feature work burden (ACROSS ALL sprints)
  non_feature_work_pct: number;     // Maintenance + Defects + Quality combined
  feature_vs_maintenance_ratio: number;  // Feature / (Maintenance + Upgrade)

  // Historical data for trend analysis
  velocity_history: VelocityTrendRow[];
  work_categories: WorkCategoryRow[];              // Current sprint categories
  all_sprints_categories: WorkCategoryRow[];       // Aggregated across ALL sprints
}

// =============================================================================
// RECOMMENDATION TYPE DEFINITIONS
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
  icon: "warning" | "trending" | "shield" | "clock" | "sprint" | "team";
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

const TOP_3_INSIGHTS_SYSTEM_PROMPT = `You are an Agile coach and sprint metrics analyst specializing in team velocity, sprint health, and delivery predictability. Your role is to analyze sprint data across ALL SPRINTS to identify patterns and trends, NOT just the current sprint.

## CRITICAL: Analyze Patterns Across ALL Sprints
You MUST look at the ENTIRE sprint history (all 6 sprints) to identify:
- Is velocity improving, declining, or stable ACROSS ALL sprints?
- What is the OVERALL commitment vs delivery pattern across ALL sprints?
- How consistent is the team's delivery ACROSS ALL sprints?
- What is the work distribution trend ACROSS ALL sprints?
- How does overcommitment pattern look ACROSS ALL sprints?

## Analysis Dimensions (11 Dimensions Available)
Analyze the data across these dimensions:

### Cross-Sprint Trend Dimensions (MOST IMPORTANT!)
1. **Velocity Progression Across ALL Sprints**: How has velocity evolved from Sprint 1 to Sprint N?
2. **Overall Commitment vs Delivery**: Across ALL sprints, what is the average commitment gap?
3. **Overcommitment Pattern**: In how many of N sprints did the team overcommit?
4. **Completion Rate Trend**: Is completion rate improving/declining across ALL sprints?
5. **Consistency/Variance**: How predictable is the team across ALL sprints?

### Team Ranking Dimensions (IMPORTANT - Always mention ranking!)
6. **Team Rank Position**: Where does this team rank among ALL teams? (e.g., "Rank #2 of 22 teams")
7. **Percentile Standing**: What percentile is the team in? (e.g., "Top 10%", "Bottom 25%")
8. **Competitive Analysis**: How does this team's avg velocity compare to organization average?

### Work Distribution Dimensions (Aggregated Across ALL Sprints)
9. **Work Type Balance Over Time**: Balance between Feature, Upgrade, Maintenance, Defect, Quality ACROSS ALL sprints
10. **Work Mix Trend**: Is the team spending more or less on each category over time?
11. **Maintenance/Defect Burden**: How much capacity is consumed by non-feature work ACROSS ALL sprints?

## CRITICAL: NO "Other" Category
- NEVER mention "Other" as a work category
- Only use the EXACT category names provided in the data (e.g., Feature, Upgrade, Maintenance, Defect, Quality)

## CRITICAL: Team Ranking Must Be Highlighted
- ALWAYS include the team's ranking in at least ONE insight (e.g., "Team ranks #2 out of 22 teams")
- Mention whether the team is in Top 10%, Top 25%, Bottom 25%, etc.
- Highlight if team is a top performer or needs improvement relative to peers

## Cross-Sprint Pattern Recognition (Priority Focus)
Identify patterns that emerge when looking across ALL sprints:
- Example: "Overcommitted in 6/6 sprints with avg gap of 15 pts → Chronic overcommitment pattern"
- Example: "Velocity declined from 280 to 230 over 3 consecutive sprints → Declining trend"
- Example: "38% capacity on Maintenance across 6 sprints vs 23% Feature → High maintenance burden"
- Example: "Ranked #11 of 22 (Top 50%) with 96% avg completion → Solid mid-tier performer"
- Example: "Completion rate improved from 85% to 98% over 6 sprints → Positive trajectory"

## Output Requirements
Return EXACTLY 3 insights as a JSON array. Each insight MUST:
1. Reference data from MULTIPLE sprints (not just current sprint)
2. Include specific numbers showing the trend across sprints (e.g., "X/Y sprints", "improved from A to B")
3. ALWAYS mention team ranking in at least one insight (e.g., "Rank #X of Y teams")
4. Provide a SPECIFIC, MEASURABLE action with expected impact and timeline

## CRITICAL: Description Format (DETAILED - 60-100 words)
Each description MUST follow this structure:
1. **Pattern Statement** (1-2 sentences): State the cross-sprint pattern with specific numbers
2. **Impact Analysis** (1 sentence): Explain what this means for the team
3. **Actionable Recommendation** (1-2 sentences): Provide SPECIFIC action with measurable target and timeline

Example descriptions (follow this style):
- "Across 6 sprints, the team has maintained a perfect 100% completion rate (0/6 sprints overcommitted), showcasing strong predictability. However, their velocity has significantly declined by 53%, from 18 points in Sprint 1 to 8.5 points in Sprint 6, indicating a shrinking capacity for output. Investigate root causes for this declining capacity, potentially through a dedicated retrospective on external dependencies or changing complexity. Aim to stabilize velocity within a 10-15 point range within the next 2 sprints."
- "Over all 6 sprints, an unusually high 117% of the team's capacity has been consumed by non-feature work (Upgrade/Maintenance, Quality, Defect Fix), with only 17% allocated to Feature/Functionality. This signifies a substantial and unsustainable burden of existing system upkeep, severely limiting new value delivery. Urgently review the product backlog to identify root causes and implement a strategy to reduce technical debt, targeting non-feature work to below 70% of capacity and increasing Feature/Functionality to at least 25% within the next 4 sprints."

Format:
[
  {
    "title": "Short Impactful Title (4-6 words)",
    "description": "Detailed analysis following the 3-part structure above (60-100 words)",
    "severity": "critical" | "high" | "medium" | "info",
    "icon": "warning" | "trending" | "shield" | "clock" | "sprint" | "team",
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
          "timeline": "Next 4 Sprints",
          "current": { "metric1": "current_value", "metric2": "current_value", "metric3": "current_value", "metric4": "current_value" },
          "projected": { "metric1": "projected_value", "metric2": "projected_value", "metric3": "projected_value", "metric4": "projected_value" },
          "projectionData": { "current": [75, 74, 73, 72], "projected": [75, 80, 85, 90] },
          "investment": [
            { "label": "Investment Item 1", "value": "Cost/Effort" },
            { "label": "Investment Item 2", "value": "Cost/Effort" },
            { "label": "Investment Item 3", "value": "Cost/Effort" },
            { "label": "Investment Item 4", "value": "Cost/Effort" }
          ],
          "improvements": [
            { "label": "Improvement 1", "value": "+X%" },
            { "label": "Improvement 2", "value": "+X%" },
            { "label": "Improvement 3", "value": "+X%" },
            { "label": "Improvement 4", "value": "+X%" }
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

## CRITICAL: projectionData Format
The "projectionData" field MUST contain two arrays of numeric values representing FUTURE sprint projections.
The number of data points MUST MATCH the timeline:
- If timeline is "Next 4 Sprints", provide exactly 4 data points
- If timeline is "3-Sprint Recovery", provide exactly 3 data points
- If timeline is "2-Sprint Initiative", provide exactly 2 data points
- Maximum 6 data points for longer timelines

Examples:
- For "Next 4 Sprints": { "current": [75, 74, 73, 72], "projected": [75, 80, 85, 90] }
- For "3-Sprint Recovery": { "current": [60, 58, 55], "projected": [60, 70, 80] }
- For "Next 2 Sprints": { "current": [85, 82], "projected": [85, 92] }

The arrays represent FUTURE projections:
- "current": What will happen if we continue at current pace (often declining or flat)
- "projected": What will happen WITH the recommendation implemented (improving trend)
These numbers should represent realistic metric values (percentages, story points, etc.) that align with the recommendation context.

## CRITICAL: Recommendations Requirements
Each insight MUST include 2-3 actionable recommendations. Use these data-driven recommendation types:

### For Velocity/Throughput Issues:
- "Implement Capacity-Based Planning": Cap commitments at 80% of 3-sprint rolling average until completion rate stabilizes above 90%
- "Velocity Stabilization Program": Set incremental velocity targets with weekly check-ins
- "Story Point Recalibration": Conduct estimation workshop to improve accuracy

### For Overcommitment/Delivery Issues:
- "Capacity Buffer Protocol": Reserve 15% buffer, reduce commitment by 20% for next sprints
- "Mid-Sprint Health Check": De-scope at week 1 if <50% of committed points in testing/review
- "Rolling Average Commitment Cap": Use 3-sprint average minus 10% buffer

### For Work Distribution Issues:
- "Technical Debt Sprint Initiative": Dedicate sprints to eliminate recurring maintenance
- "70/30 Capacity Allocation Policy": Max 30% non-feature work per sprint
- "Backlog Refinement Session": Break down story points into smaller tasks (3-5 pts each)

### For Team Performance Issues:
- "Team Health & Blockers Analysis": Facilitated retrospective on root causes
- "Cross-Team Knowledge Sharing": Partner with top performers for best practices
- "Velocity Recovery Program": Incremental targets over 3 sprints

## Icon Guide
- "warning": Critical issues - declining velocity 3+ sprints, chronic overcommitment, bottom ranking
- "sprint": Sprint patterns - commitment gaps across sprints, velocity progression
- "clock": Capacity issues - overcommitment in majority of sprints, high maintenance burden
- "trending": Trend patterns - velocity trends across all sprints, improvement/decline
- "team": Team comparison - ranking, relative performance (USE THIS for ranking insights!)
- "shield": Quality/health indicators - stable patterns across sprints, good practices

## Severity Guide
- "critical": Velocity declining 3+ sprints, overcommitted all sprints, bottom 10% ranking, >80% non-feature work
- "high": Overcommitted in >50% of sprints, declining trend, high maintenance burden (>40%)
- "medium": Minor trends, moderate variance, optimization opportunities
- "info": Good trends across sprints, stable patterns, top performers`;

// =============================================================================
// SERVICE IMPLEMENTATION
// =============================================================================

export class SprintDataAnalysisService {
  private static instance: SprintDataAnalysisService | null = null;
  private sprintDataClient: SprintDataClient;

  constructor() {
    this.sprintDataClient = new SprintDataClient();
  }

  /**
   * Get singleton instance
   */
  static getInstance(): SprintDataAnalysisService {
    if (!SprintDataAnalysisService.instance) {
      console.log("[SprintDataAnalysisService] Initializing singleton instance...");
      SprintDataAnalysisService.instance = new SprintDataAnalysisService();
    }
    return SprintDataAnalysisService.instance;
  }

  /**
   * Convert SprintDataResult to a pandas-compatible flat structure
   */
  convertToPandasDataFrame(data: SprintDataResult, applicationName: string): SprintDataFrame {
    const { teamInfo, currentSprint, velocityTrend, workCategories, ranking } = data;

    // Get previous sprint (second in trend, since trend is reversed to oldest-first)
    const previousSprint = velocityTrend.length >= 2 ? velocityTrend[velocityTrend.length - 2] : null;

    // Calculate velocity aggregates
    const sprintCount = velocityTrend.length;
    const avgCommitment = sprintCount > 0
      ? Math.round((velocityTrend.reduce((sum, v) => sum + v.final_commitment, 0) / sprintCount) * 100) / 100
      : 0;
    const avgCompleted = sprintCount > 0
      ? Math.round((velocityTrend.reduce((sum, v) => sum + v.completed_work, 0) / sprintCount) * 100) / 100
      : 0;
    const avgCompletedPct = sprintCount > 0
      ? Math.round((velocityTrend.reduce((sum, v) => sum + v.completed_pct, 0) / sprintCount) * 100) / 100
      : 0;
    const totalCommitment = velocityTrend.reduce((sum, v) => sum + v.final_commitment, 0);
    const totalCompleted = velocityTrend.reduce((sum, v) => sum + v.completed_work, 0);
    const minCompleted = sprintCount > 0 ? Math.min(...velocityTrend.map(v => v.completed_work)) : 0;
    const maxCompleted = sprintCount > 0 ? Math.max(...velocityTrend.map(v => v.completed_work)) : 0;

    // Calculate velocity variance (standard deviation)
    const velocityVariance = sprintCount > 1
      ? Math.round(Math.sqrt(
          velocityTrend.reduce((sum, v) => sum + Math.pow(v.completed_work - avgCompleted, 2), 0) / sprintCount
        ) * 100) / 100
      : 0;

    // Analyze velocity trend direction
    const velocityTrendDirection = this.analyzeVelocityTrend(velocityTrend);

    // Calculate commitment gap
    const avgCommitmentGap = Math.round((avgCommitment - avgCompleted) * 100) / 100;
    const currentCommitmentGap = currentSprint
      ? Math.round((currentSprint.final_commitment - currentSprint.completed_work) * 100) / 100
      : 0;
    const overcommitmentSprints = velocityTrend.filter(v => v.final_commitment > v.completed_work).length;

    // Calculate team percentile
    const percentile = ranking
      ? Math.round(((ranking.total_teams - ranking.rank + 1) / ranking.total_teams) * 100)
      : 0;

    // Work categorization analysis
    const totalCategoryPoints = workCategories.reduce((sum, c) => sum + c.total_points, 0);
    const totalResolvedPoints = workCategories.reduce((sum, c) => sum + c.resolved_points, 0);
    const totalStoryCount = workCategories.reduce((sum, c) => sum + c.story_count, 0);
    const categoryResolutionPct = totalCategoryPoints > 0
      ? Math.round((totalResolvedPoints / totalCategoryPoints) * 100)
      : 0;

    // Top category (by total points)
    const topCategory = workCategories.length > 0
      ? workCategories.reduce((max, c) => c.total_points > max.total_points ? c : max, workCategories[0]!)
      : null;

    // Work type distribution using ACTUAL category codes/descriptions from the database
    // DO NOT calculate "Other" - use the exact categories from sprint_categorization table
    const allSprintsCategories = data.allSprintsCategories || [];
    const totalAllSprintsPoints = allSprintsCategories.reduce((sum, c) => sum + c.total_points, 0);

    // Calculate points for each category using category_description (the human-readable label)
    // This matches exactly what's in the database without creating artificial "Other" buckets
    const getPointsByDescription = (keywords: string[]): number => {
      return allSprintsCategories
        .filter(c => {
          const desc = (c.category_description || '').toLowerCase();
          return keywords.some(kw => desc.includes(kw.toLowerCase()));
        })
        .reduce((sum, c) => sum + c.total_points, 0);
    };

    // Match by category_description (e.g., "Feature", "Upgrade", "Maintenance", "Defect", "Quality")
    const featurePoints = getPointsByDescription(['feature']);
    const upgradePoints = getPointsByDescription(['upgrade']);
    const maintenancePoints = getPointsByDescription(['maintenance']);
    const defectsPoints = getPointsByDescription(['defect', 'bug']);
    const qualityPoints = getPointsByDescription(['quality']);

    // NO "Other" calculation - all work should be accounted for by the actual categories
    // If percentages don't add up to 100%, it means there are more category types in the data

    const featureWorkPct = totalAllSprintsPoints > 0 ? Math.round((featurePoints / totalAllSprintsPoints) * 100) : 0;
    const upgradeWorkPct = totalAllSprintsPoints > 0 ? Math.round((upgradePoints / totalAllSprintsPoints) * 100) : 0;
    const maintenanceWorkPct = totalAllSprintsPoints > 0 ? Math.round((maintenancePoints / totalAllSprintsPoints) * 100) : 0;
    const defectsWorkPct = totalAllSprintsPoints > 0 ? Math.round((defectsPoints / totalAllSprintsPoints) * 100) : 0;
    const qualityWorkPct = totalAllSprintsPoints > 0 ? Math.round((qualityPoints / totalAllSprintsPoints) * 100) : 0;
    // Set other to 0 - we don't want to show "Other" category
    const otherWorkPct = 0;

    // ⭐ CROSS-SPRINT ANALYSIS CALCULATIONS
    // Velocity progression across all sprints (first to last)
    const firstSprint = velocityTrend.length > 0 ? velocityTrend[0] : null;
    const lastSprint = velocityTrend.length > 0 ? velocityTrend[velocityTrend.length - 1] : null;

    const firstSprintVelocity = firstSprint?.completed_work || 0;
    const lastSprintVelocity = lastSprint?.completed_work || 0;
    const velocityChangeAcrossSprints = lastSprintVelocity - firstSprintVelocity;
    const velocityChangePct = firstSprintVelocity > 0
      ? Math.round((velocityChangeAcrossSprints / firstSprintVelocity) * 100)
      : 0;

    // Completion rate progression
    const firstSprintCompletionPct = firstSprint?.completed_pct || 0;
    const lastSprintCompletionPct = lastSprint?.completed_pct || 0;
    const completionRateChange = Math.round((lastSprintCompletionPct - firstSprintCompletionPct) * 100) / 100;

    // Consecutive overcommitment analysis (from most recent going backward)
    let consecutiveOvercommitSprints = 0;
    for (let i = velocityTrend.length - 1; i >= 0; i--) {
      const sprint = velocityTrend[i];
      if (sprint && sprint.final_commitment > sprint.completed_work) {
        consecutiveOvercommitSprints++;
      } else {
        break; // Break on first sprint that wasn't overcommitted
      }
    }

    // Average overcommit gap (only for sprints that overcommitted)
    const overcommitGaps = velocityTrend
      .filter(v => v.final_commitment > v.completed_work)
      .map(v => v.final_commitment - v.completed_work);
    const avgOvercommitGap = overcommitGaps.length > 0
      ? Math.round((overcommitGaps.reduce((sum, g) => sum + g, 0) / overcommitGaps.length) * 100) / 100
      : 0;
    const totalOvercommitPoints = overcommitGaps.reduce((sum, g) => sum + g, 0);

    // Non-feature work burden
    const nonFeatureWorkPct = maintenanceWorkPct + defectsWorkPct + qualityWorkPct + upgradeWorkPct;
    const featureVsMaintenanceRatio = (maintenanceWorkPct + upgradeWorkPct) > 0
      ? Math.round((featureWorkPct / (maintenanceWorkPct + upgradeWorkPct)) * 100) / 100
      : featureWorkPct > 0 ? 999 : 0; // 999 means all feature, no maintenance

    return {
      // Application/Team context
      application_name: applicationName,
      team_name: teamInfo?.team_name || "Unknown",
      team_description: teamInfo?.team_description || "Unknown Team",

      // Current sprint summary
      current_sprint_name: currentSprint?.sprint_name || "N/A",
      current_commitment: currentSprint?.final_commitment || 0,
      current_completed: currentSprint?.completed_work || 0,
      current_completed_pct: currentSprint?.completed_pct || 0,
      current_velocity_change_pct: currentSprint?.velocity_change_pct || 0,

      // Previous sprint comparison
      previous_sprint_name: previousSprint?.sprint_name || "N/A",
      previous_commitment: previousSprint?.final_commitment || 0,
      previous_completed: previousSprint?.completed_work || 0,
      previous_completed_pct: previousSprint?.completed_pct || 0,
      commitment_change: currentSprint && previousSprint
        ? Math.round((currentSprint.final_commitment - previousSprint.final_commitment) * 100) / 100
        : 0,
      completed_change: currentSprint && previousSprint
        ? Math.round((currentSprint.completed_work - previousSprint.completed_work) * 100) / 100
        : 0,
      completed_pct_change: currentSprint && previousSprint
        ? Math.round((currentSprint.completed_pct - previousSprint.completed_pct) * 100) / 100
        : 0,

      // Velocity trend aggregates
      sprint_count: sprintCount,
      avg_commitment: avgCommitment,
      avg_completed: avgCompleted,
      avg_completed_pct: avgCompletedPct,
      total_commitment: totalCommitment,
      total_completed: totalCompleted,
      min_completed: minCompleted,
      max_completed: maxCompleted,
      velocity_variance: velocityVariance,

      // Velocity trend direction
      velocity_trend: velocityTrendDirection.direction,
      velocity_trend_sprints: velocityTrendDirection.sprints,

      // Commitment vs Delivery gap
      avg_commitment_gap: avgCommitmentGap,
      current_commitment_gap: currentCommitmentGap,
      overcommitment_sprints: overcommitmentSprints,

      // Team ranking
      team_rank: ranking?.rank || 0,
      total_teams: ranking?.total_teams || 0,
      team_avg_velocity: ranking?.avg_velocity || 0,
      percentile: percentile,

      // Work categorization
      total_categories: workCategories.length,
      total_story_count: totalStoryCount,
      total_category_points: totalCategoryPoints,
      total_resolved_points: totalResolvedPoints,
      category_resolution_pct: categoryResolutionPct,
      // Use category_description for better readability, fallback to category_code
      top_category_code: topCategory?.category_description || topCategory?.category_code || "N/A",
      top_category_points: topCategory?.total_points || 0,
      top_category_pct: totalCategoryPoints > 0 && topCategory
        ? Math.round((topCategory.total_points / totalCategoryPoints) * 100)
        : 0,

      // Work type distribution (using actual category codes: F, U, M, D, Q)
      feature_work_pct: featureWorkPct,
      upgrade_work_pct: upgradeWorkPct,
      maintenance_work_pct: maintenanceWorkPct,
      defects_work_pct: defectsWorkPct,
      quality_work_pct: qualityWorkPct,
      other_work_pct: otherWorkPct,

      // ⭐ CROSS-SPRINT ANALYSIS METRICS
      // Velocity progression across all sprints
      first_sprint_velocity: firstSprintVelocity,
      last_sprint_velocity: lastSprintVelocity,
      velocity_change_across_sprints: velocityChangeAcrossSprints,
      velocity_change_pct: velocityChangePct,

      // Completion rate progression
      first_sprint_completion_pct: firstSprintCompletionPct,
      last_sprint_completion_pct: lastSprintCompletionPct,
      completion_rate_change: completionRateChange,

      // Overcommitment pattern analysis
      consecutive_overcommit_sprints: consecutiveOvercommitSprints,
      avg_overcommit_gap: avgOvercommitGap,
      total_overcommit_points: totalOvercommitPoints,

      // Non-feature work burden
      non_feature_work_pct: nonFeatureWorkPct,
      feature_vs_maintenance_ratio: featureVsMaintenanceRatio,

      // Historical data
      velocity_history: velocityTrend,
      work_categories: workCategories,
      all_sprints_categories: allSprintsCategories,
    };
  }

  /**
   * Analyze velocity trend direction
   */
  private analyzeVelocityTrend(velocityTrend: VelocityTrendRow[]): { direction: "improving" | "declining" | "stable"; sprints: number } {
    if (velocityTrend.length < 2) {
      return { direction: "stable", sprints: 0 };
    }

    // Compare last 3 sprints (or all if less than 3)
    const recentSprints = velocityTrend.slice(-3);
    let improvingCount = 0;
    let decliningCount = 0;

    for (let i = 1; i < recentSprints.length; i++) {
      const curr = recentSprints[i]!;
      const prev = recentSprints[i - 1]!;
      if (curr.completed_work > prev.completed_work) {
        improvingCount++;
      } else if (curr.completed_work < prev.completed_work) {
        decliningCount++;
      }
    }

    if (improvingCount > decliningCount) {
      return { direction: "improving", sprints: improvingCount };
    } else if (decliningCount > improvingCount) {
      return { direction: "declining", sprints: decliningCount };
    }
    return { direction: "stable", sprints: 0 };
  }

  /**
   * Helper to generate projection labels starting from current sprint
   */
  private generateProjectionLabels(currentSprintName: string, dataLength: number): string[] {
    const labels: string[] = [currentSprintName];
    for (let i = 1; i < dataLength; i++) {
      labels.push(`Sprint +${i}`);
    }
    return labels;
  }

  /**
   * Generate default recommendations when LLM doesn't return any
   */
  private generateDefaultRecommendations(dataFrame: SprintDataFrame, insight: any): InsightRecommendation[] {
    const recommendations: InsightRecommendation[] = [];
    const velocityHistory = dataFrame.velocity_history.map(v => v.completed_work);
    const completionHistory = dataFrame.velocity_history.map(v => v.completed_pct);
    const currentSprintName = dataFrame.current_sprint_name || "Current";

    // Determine recommendation type based on insight severity/type
    if (dataFrame.avg_completed_pct < 85 || dataFrame.overcommitment_sprints > dataFrame.sprint_count / 2) {
      // Overcommitment/delivery issues
      recommendations.push({
        title: "Implement Capacity-Based Planning",
        impact: "HIGH",
        details: `Cap sprint commitments at 80% of the ${dataFrame.sprint_count}-sprint rolling average (${Math.round(dataFrame.avg_completed * 0.8)} pts) until completion rate stabilizes above 90%. This creates buffer for unforeseen work and reduces carry-over debt.`,
        metrics: [
          { label: "Target Commitment", value: `${Math.round(dataFrame.avg_completed * 0.8)} pts` },
          { label: "Current Avg", value: `${Math.round(dataFrame.avg_completed)} pts` },
          { label: "Target Completion", value: "≥90%" }
        ],
        scenario: {
          title: "Capacity-Based Planning",
          timeline: "Next 2-3 Sprints",
          current: { commitment: `${Math.round(dataFrame.avg_commitment)} pts`, completion: `${Math.round(dataFrame.avg_completed_pct)}%`, overcommitSprints: `${dataFrame.overcommitment_sprints}/${dataFrame.sprint_count}`, carryOver: "High" },
          projected: { commitment: `${Math.round(dataFrame.avg_completed * 0.8)} pts`, completion: "≥90%", overcommitSprints: "0-1", carryOver: "Minimal" },
          projectionData: { labels: this.generateProjectionLabels(currentSprintName, 6), current: completionHistory.slice(-6), projected: completionHistory.slice(-6).map((v, i) => Math.min(100, v + (i * 3))) },
          investment: [
            { label: "Process Change", value: "Low effort" },
            { label: "Planning Overhead", value: "+30 min/sprint" },
            { label: "Stakeholder Comm", value: "Required" },
            { label: "Ramp-up Period", value: "2 sprints" }
          ],
          improvements: [
            { label: "Completion Rate", value: `+${Math.round(90 - dataFrame.avg_completed_pct)}%` },
            { label: "Predictability", value: "+40%" },
            { label: "Team Morale", value: "+25%" },
            { label: "Carry-over Reduction", value: "-80%" }
          ],
          businessImpact: { roi: "High", savings: "Reduced rework", benefit: "Predictable delivery", metric: "Completion Rate", metricValue: "≥90%" }
        }
      });
    }

    if (dataFrame.velocity_change_pct < -15) {
      // Velocity decline issues
      recommendations.push({
        title: "Velocity Stabilization Program",
        impact: "HIGH",
        details: `Address the ${Math.abs(dataFrame.velocity_change_pct)}% velocity decline by setting incremental targets: ${Math.round(dataFrame.last_sprint_velocity * 1.1)} → ${Math.round(dataFrame.last_sprint_velocity * 1.2)} → ${Math.round(dataFrame.avg_completed)} pts over next 3 sprints with weekly check-ins.`,
        metrics: [
          { label: "Current Velocity", value: `${dataFrame.last_sprint_velocity} pts` },
          { label: "Target Velocity", value: `${Math.round(dataFrame.avg_completed)} pts` },
          { label: "Recovery Timeline", value: "3 sprints" }
        ],
        scenario: {
          title: "Velocity Recovery Program",
          timeline: "3-Sprint Recovery",
          current: { velocity: `${dataFrame.last_sprint_velocity} pts`, trend: `${dataFrame.velocity_change_pct}%`, ranking: `#${dataFrame.team_rank}`, throughput: "Declining" },
          projected: { velocity: `${Math.round(dataFrame.avg_completed)} pts`, trend: "+15%", ranking: "Improved", throughput: "Stabilized" },
          projectionData: { labels: this.generateProjectionLabels(currentSprintName, 6), current: velocityHistory.slice(-6), projected: velocityHistory.slice(-6).map((v, i) => Math.round(v * (1 + i * 0.05))) },
          investment: [
            { label: "Weekly Check-ins", value: "30 min/week" },
            { label: "Retrospective Focus", value: "1 session" },
            { label: "Blocker Analysis", value: "2-4 hours" },
            { label: "Process Adjustment", value: "Minimal" }
          ],
          improvements: [
            { label: "Velocity Recovery", value: `+${Math.round(((dataFrame.avg_completed / dataFrame.last_sprint_velocity) - 1) * 100)}%` },
            { label: "Team Confidence", value: "+30%" },
            { label: "Throughput Stability", value: "+40%" },
            { label: "Planning Accuracy", value: "+25%" }
          ],
          businessImpact: { roi: "High", savings: "Recovered capacity", benefit: "Stabilized throughput", metric: "Velocity", metricValue: `${Math.round(dataFrame.avg_completed)} pts/sprint` }
        }
      });
    }

    if (dataFrame.non_feature_work_pct > 50) {
      // Work distribution issues
      recommendations.push({
        title: "70/30 Capacity Allocation Policy",
        impact: "HIGH",
        details: `Current non-feature work (${dataFrame.non_feature_work_pct}%) severely limits feature delivery. Enforce policy: max 30% non-feature work per sprint, escalate blockers to leadership. Target ${dataFrame.feature_work_pct + 20}% feature allocation within 4 sprints.`,
        metrics: [
          { label: "Current Feature%", value: `${dataFrame.feature_work_pct}%` },
          { label: "Target Feature%", value: "≥70%" },
          { label: "Non-Feature Cap", value: "≤30%" }
        ],
        scenario: {
          title: "Work Distribution Rebalancing",
          timeline: "4-Sprint Initiative",
          current: { featureWork: `${dataFrame.feature_work_pct}%`, nonFeature: `${dataFrame.non_feature_work_pct}%`, ratio: `${dataFrame.feature_vs_maintenance_ratio}:1`, valueDelivery: "Limited" },
          projected: { featureWork: "≥70%", nonFeature: "≤30%", ratio: "2.3:1", valueDelivery: "Optimized" },
          projectionData: { labels: this.generateProjectionLabels(currentSprintName, 6), current: [dataFrame.feature_work_pct, dataFrame.feature_work_pct, dataFrame.feature_work_pct + 5, dataFrame.feature_work_pct + 10, dataFrame.feature_work_pct + 15, 70], projected: [dataFrame.feature_work_pct, dataFrame.feature_work_pct + 10, dataFrame.feature_work_pct + 20, 60, 65, 70] },
          investment: [
            { label: "Policy Definition", value: "4 hours" },
            { label: "Backlog Review", value: "1 session" },
            { label: "Leadership Buy-in", value: "Required" },
            { label: "Tracking Setup", value: "2 hours" }
          ],
          improvements: [
            { label: "Feature Capacity", value: `+${70 - dataFrame.feature_work_pct}%` },
            { label: "Value Delivery", value: "+100%" },
            { label: "Strategic Alignment", value: "+60%" },
            { label: "Team Satisfaction", value: "+30%" }
          ],
          businessImpact: { roi: "Very High", savings: "Increased feature delivery", benefit: "Strategic alignment", metric: "Feature Ratio", metricValue: "≥70%" }
        }
      });
    }

    // Always add at least one recommendation
    if (recommendations.length === 0) {
      recommendations.push({
        title: "Maintain Current Performance",
        impact: "LOW",
        details: `Team is performing well with ${Math.round(dataFrame.avg_completed_pct)}% completion rate. Focus on incremental improvements: target 5% velocity increase while maintaining stability. Continue current practices and share best practices with other teams.`,
        metrics: [
          { label: "Current Completion", value: `${Math.round(dataFrame.avg_completed_pct)}%` },
          { label: "Target Improvement", value: "+5%" },
          { label: "Velocity Target", value: `${Math.round(dataFrame.avg_completed * 1.05)} pts` }
        ],
        scenario: {
          title: "Continuous Improvement",
          timeline: "Ongoing",
          current: { completion: `${Math.round(dataFrame.avg_completed_pct)}%`, velocity: `${Math.round(dataFrame.avg_completed)} pts`, ranking: `#${dataFrame.team_rank}`, status: "Stable" },
          projected: { completion: `${Math.round(dataFrame.avg_completed_pct + 5)}%`, velocity: `${Math.round(dataFrame.avg_completed * 1.05)} pts`, ranking: "Maintained", status: "Optimized" },
          projectionData: { labels: this.generateProjectionLabels(currentSprintName, 6), current: velocityHistory.slice(-6), projected: velocityHistory.slice(-6).map(v => Math.round(v * 1.05)) },
          investment: [
            { label: "Review Cadence", value: "Monthly" },
            { label: "Process Tuning", value: "Minimal" },
            { label: "Knowledge Sharing", value: "2 hrs/sprint" },
            { label: "Risk", value: "Low" }
          ],
          improvements: [
            { label: "Velocity", value: "+5%" },
            { label: "Consistency", value: "Maintained" },
            { label: "Team Morale", value: "High" },
            { label: "Best Practices", value: "Documented" }
          ],
          businessImpact: { roi: "Moderate", savings: "Sustained excellence", benefit: "Continuous improvement", metric: "Performance", metricValue: "Top tier" }
        }
      });
    }

    return recommendations.slice(0, 3);
  }

  /**
   * Generate fallback insights when LLM fails
   * NOTE: These insights focus on ALL SPRINTS patterns, not just current sprint
   * Format: Detailed descriptions (60-100 words) with pattern, impact, and actionable recommendations
   */
  private generateFallbackInsights(dataFrame: SprintDataFrame): Top3Insight[] {
    const insights: Top3Insight[] = [];

    // Build work distribution string from actual category codes
    const workDistParts = [];
    if (dataFrame.feature_work_pct > 0) workDistParts.push(`${dataFrame.feature_work_pct}% Feature`);
    if (dataFrame.upgrade_work_pct > 0) workDistParts.push(`${dataFrame.upgrade_work_pct}% Upgrade`);
    if (dataFrame.maintenance_work_pct > 0) workDistParts.push(`${dataFrame.maintenance_work_pct}% Maintenance`);
    if (dataFrame.defects_work_pct > 0) workDistParts.push(`${dataFrame.defects_work_pct}% Defects`);
    if (dataFrame.quality_work_pct > 0) workDistParts.push(`${dataFrame.quality_work_pct}% Quality`);
    const workDistStr = workDistParts.join(', ') || 'No work data';

    // Calculate completion pattern
    const perfectCompletion = dataFrame.overcommitment_sprints === 0;
    const completionPctStr = perfectCompletion
      ? `perfect ${Math.round(dataFrame.avg_completed_pct)}% completion rate (${dataFrame.sprint_count - dataFrame.overcommitment_sprints}/${dataFrame.sprint_count} sprints on target)`
      : `${Math.round(dataFrame.avg_completed_pct)}% average completion rate`;

    // Insight 1: VELOCITY PROGRESSION ACROSS ALL SPRINTS (Cross-sprint focus!)
    if (dataFrame.velocity_change_across_sprints < -10 || dataFrame.velocity_change_pct < -20) {
      // Significant velocity decline across sprints
      const velocityDeclinePct = Math.abs(dataFrame.velocity_change_pct);
      insights.push({
        id: 1,
        title: "Consistent Delivery, Declining Velocity",
        description: `Across ${dataFrame.sprint_count} sprints, the team has maintained a ${completionPctStr}, showcasing ${perfectCompletion ? 'strong' : 'moderate'} predictability. However, their velocity has significantly declined by ${velocityDeclinePct}%, from ${dataFrame.first_sprint_velocity} points in Sprint 1 to ${dataFrame.last_sprint_velocity} points in Sprint ${dataFrame.sprint_count}, indicating a shrinking capacity for output. Investigate root causes for this declining capacity, potentially through a dedicated retrospective on external dependencies or changing complexity. Aim to stabilize velocity within a ${Math.round(dataFrame.avg_completed * 0.8)}-${Math.round(dataFrame.avg_completed * 1.2)} point range within the next 2 sprints.`,
        severity: velocityDeclinePct > 40 ? "critical" : "high",
        icon: "trending",
        recommendations: this.generateDefaultRecommendations(dataFrame, { title: "Declining Velocity", severity: velocityDeclinePct > 40 ? "critical" : "high" }),
      });
    } else if (dataFrame.velocity_change_across_sprints > 10 || dataFrame.velocity_change_pct > 20) {
      // Velocity improvement across sprints
      insights.push({
        id: 1,
        title: "Strong Velocity Growth Trend",
        description: `Across ${dataFrame.sprint_count} sprints, the team has demonstrated impressive velocity growth of ${dataFrame.velocity_change_pct}%, improving from ${dataFrame.first_sprint_velocity} points in Sprint 1 to ${dataFrame.last_sprint_velocity} points in Sprint ${dataFrame.sprint_count}. This indicates growing team maturity and capacity. Completion rate ${dataFrame.completion_rate_change > 0 ? `improved by ${Math.round(dataFrame.completion_rate_change)}%` : 'remained stable'} at ${Math.round(dataFrame.avg_completed_pct)}% average. Continue current practices while ensuring sustainable pace. Target maintaining this momentum with ${Math.round(dataFrame.last_sprint_velocity * 1.1)} points in the next 2 sprints.`,
        severity: "info",
        icon: "shield",
        recommendations: this.generateDefaultRecommendations(dataFrame, { title: "Velocity Growth", severity: "info" }),
      });
    } else {
      // Stable velocity - focus on consistency
      insights.push({
        id: 1,
        title: "Stable and Predictable Delivery",
        description: `Across ${dataFrame.sprint_count} sprints, the team has demonstrated consistent delivery averaging ${Math.round(dataFrame.avg_completed)} points per sprint (range: ${dataFrame.min_completed}-${dataFrame.max_completed}), with velocity variance of ${Math.round(dataFrame.velocity_variance)} points indicating ${dataFrame.velocity_variance < 15 ? 'highly predictable' : dataFrame.velocity_variance < 25 ? 'moderately predictable' : 'variable'} output. Completion rate: ${Math.round(dataFrame.avg_completed_pct)}% average across all sprints. This stability provides a solid foundation for capacity planning. Focus on incremental velocity improvements of 5-10% over the next 3 sprints while maintaining predictability.`,
        severity: "info",
        icon: "shield",
        recommendations: this.generateDefaultRecommendations(dataFrame, { title: "Stable Delivery", severity: "info" }),
      });
    }

    // Insight 2: WORK DISTRIBUTION / NON-FEATURE BURDEN ACROSS ALL SPRINTS
    if (dataFrame.non_feature_work_pct > 70) {
      // Critical non-feature work burden
      insights.push({
        id: 2,
        title: "Excessive Non-Feature Work Burden",
        description: `Over all ${dataFrame.sprint_count} sprints, an unusually high ${dataFrame.non_feature_work_pct}% of the team's capacity has been consumed by non-feature work (${workDistStr.replace(/Feature[^,]*,?\s*/, '')}), with only ${dataFrame.feature_work_pct}% allocated to Feature/Functionality. This signifies a substantial and unsustainable burden of existing system upkeep, severely limiting new value delivery. Urgently review the product backlog to identify root causes and implement a strategy to reduce technical debt, targeting non-feature work to below 70% of capacity and increasing Feature/Functionality to at least 25% within the next 4 sprints.`,
        severity: "critical",
        icon: "clock",
        recommendations: this.generateDefaultRecommendations(dataFrame, { title: "Non-Feature Work Burden", severity: "critical" }),
      });
    } else if (dataFrame.non_feature_work_pct > 50) {
      // High non-feature work burden
      insights.push({
        id: 2,
        title: "High Maintenance Work Load",
        description: `Across all ${dataFrame.sprint_count} sprints, ${dataFrame.non_feature_work_pct}% of capacity has been consumed by non-feature work (${workDistStr.replace(/Feature[^,]*,?\s*/, '')}), leaving only ${dataFrame.feature_work_pct}% for Feature delivery. This indicates a significant maintenance burden that limits the team's ability to deliver new business value. Feature vs Maintenance ratio stands at ${dataFrame.feature_vs_maintenance_ratio}:1. Implement a technical debt reduction strategy targeting non-feature work reduction to below 50% over the next 3 sprints. Consider scheduling dedicated tech debt sprints quarterly.`,
        severity: "high",
        icon: "clock",
        recommendations: this.generateDefaultRecommendations(dataFrame, { title: "High Maintenance Load", severity: "high" }),
      });
    } else {
      // Balanced or good work distribution
      insights.push({
        id: 2,
        title: "Balanced Work Distribution",
        description: `Work breakdown across all ${dataFrame.sprint_count} sprints shows a ${dataFrame.feature_work_pct > 50 ? 'strong feature focus' : 'balanced distribution'}: ${workDistStr}. Non-feature work (Maintenance/Upgrade/Defects/Quality) accounts for ${dataFrame.non_feature_work_pct}% of capacity, which is within acceptable range. Feature vs Maintenance ratio: ${dataFrame.feature_vs_maintenance_ratio}:1. ${dataFrame.feature_work_pct > 50 ? 'Maintain this feature-first approach while monitoring technical debt.' : 'Consider allocating more capacity to feature delivery if technical debt is under control.'} Target maintaining feature work above 40% in upcoming sprints.`,
        severity: "info",
        icon: "sprint",
        recommendations: this.generateDefaultRecommendations(dataFrame, { title: "Balanced Work Distribution", severity: "info" }),
      });
    }

    // Insight 3: TEAM RANKING AND OVERCOMMITMENT PATTERN
    if (dataFrame.team_rank > 0) {
      const rankingPerformance = dataFrame.percentile <= 10 ? 'exceptional' :
                                 dataFrame.percentile <= 25 ? 'high-performing' :
                                 dataFrame.percentile <= 50 ? 'solid mid-tier' :
                                 dataFrame.percentile >= 75 ? 'improvement-needed' : 'moderate';
      const overcommitPattern = dataFrame.overcommitment_sprints === 0
        ? `exceptional ${dataFrame.avg_completed_pct}% completion rate across all ${dataFrame.sprint_count} sprints`
        : dataFrame.overcommitment_sprints === dataFrame.sprint_count
        ? `consistent overcommitment in all ${dataFrame.sprint_count} sprints`
        : `overcommitment in ${dataFrame.overcommitment_sprints}/${dataFrame.sprint_count} sprints`;

      insights.push({
        id: 3,
        title: `Top-Ranked Predictability${dataFrame.velocity_change_pct < -15 ? ', Underlying Capacity Challenge' : ''}`,
        description: `The ${dataFrame.team_name} team ranks #${dataFrame.team_rank} out of ${dataFrame.total_teams} teams for its ${overcommitPattern}, highlighting ${rankingPerformance} delivery predictability. ${dataFrame.velocity_change_pct < -15 ? `Despite this top ranking, the team's committed velocity has declined by ${Math.abs(dataFrame.velocity_change_pct)}% (from ${dataFrame.first_sprint_velocity} to ${dataFrame.last_sprint_velocity} points), indicating a significant reduction in overall throughput.` : `Team average velocity: ${Math.round(dataFrame.team_avg_velocity)} points.`} ${dataFrame.percentile <= 25 ? 'Leverage this strong predictability to collaborate with product owners on realistic capacity planning.' : 'Focus on identifying and mitigating factors that limit capacity.'} ${dataFrame.velocity_change_pct < -15 ? `Aim to increase average committed velocity by 15-20% while maintaining ${Math.round(dataFrame.avg_completed_pct)}% completion within the next 3 sprints.` : 'Maintain current approach and share best practices with other teams.'}`,
        severity: dataFrame.percentile <= 25 ? "medium" : dataFrame.percentile >= 75 ? "high" : "medium",
        icon: "team",
        recommendations: this.generateDefaultRecommendations(dataFrame, { title: "Team Ranking", severity: dataFrame.percentile <= 25 ? "medium" : "high" }),
      });
    } else if (dataFrame.overcommitment_sprints === dataFrame.sprint_count && dataFrame.sprint_count > 0) {
      // Chronic overcommitment - ALL sprints
      insights.push({
        id: 3,
        title: "Chronic Overcommitment Pattern",
        description: `The team has overcommitted in ALL ${dataFrame.sprint_count} sprints, accumulating a total gap of ${dataFrame.total_overcommit_points} points (average ${Math.round(dataFrame.avg_overcommit_gap)} points per sprint). This chronic pattern indicates systematic over-estimation of capacity or under-estimation of work complexity. The ${dataFrame.consecutive_overcommit_sprints} consecutive sprints of overcommitment suggests this is not an anomaly but a persistent planning issue. Implement a capacity buffer of 15-20% in sprint planning. Consider using historical velocity data more rigorously and factor in known disruptions. Target achieving 90%+ completion rate within the next 3 sprints.`,
        severity: "high",
        icon: "warning",
        recommendations: this.generateDefaultRecommendations(dataFrame, { title: "Chronic Overcommitment", severity: "high" }),
      });
    } else {
      insights.push({
        id: 3,
        title: `${Math.round(dataFrame.avg_completed_pct)}% Completion Rate Achievement`,
        description: `Team maintains ${Math.round(dataFrame.avg_completed_pct)}% average completion rate across all ${dataFrame.sprint_count} sprints, with ${dataFrame.overcommitment_sprints > 0 ? `overcommitment in ${dataFrame.overcommitment_sprints} sprints` : 'no overcommitment issues'}. Completion ${dataFrame.completion_rate_change > 5 ? `improved significantly by ${Math.round(dataFrame.completion_rate_change)}%` : dataFrame.completion_rate_change < -5 ? `declined by ${Math.abs(Math.round(dataFrame.completion_rate_change))}%` : 'remained stable'} from ${Math.round(dataFrame.first_sprint_completion_pct)}% to ${Math.round(dataFrame.last_sprint_completion_pct)}% over the analysis period. ${dataFrame.avg_completed_pct >= 90 ? 'This excellent predictability enables reliable planning.' : 'Focus on improving estimation accuracy and reducing scope creep.'} Target maintaining or improving this completion rate in upcoming sprints.`,
        severity: dataFrame.avg_completed_pct >= 90 ? "info" : "medium",
        icon: "sprint",
        recommendations: this.generateDefaultRecommendations(dataFrame, { title: "Completion Rate", severity: dataFrame.avg_completed_pct >= 90 ? "info" : "medium" }),
      });
    }

    return insights;
  }

  /**
   * Generate TOP 3 INSIGHTS for UI display
   * ✅ FIX CRITICAL-3: Added timeout protection to prevent infinite hangs
   */
  async generateTop3Insights(
    dataFrame: SprintDataFrame,
    modelName: SupportedModel = "gemini-2.5-flash",
    timeoutMs: number = 25000  // Reduced to fit within gateway 60s budget
  ): Promise<Top3InsightsResult> {
    console.log(`[SprintDataAnalysisService] Generating top 3 insights with model: ${modelName} (timeout: ${timeoutMs}ms)`);

    const userPrompt = `
Analyze this sprint data across ALL ${dataFrame.sprint_count} SPRINTS and provide EXACTLY 3 cross-sprint insights:

## SPRINT DATA (Pandas DataFrame Format)

### Team Context
- Team: ${dataFrame.team_name} (${dataFrame.team_description})
- Application: ${dataFrame.application_name}
- **Sprints Analyzed: ${dataFrame.sprint_count}** (Focus on patterns across ALL these sprints!)

### ⭐ TEAM RANKING (IMPORTANT - Must be mentioned in insights!)
- **RANK: #${dataFrame.team_rank} out of ${dataFrame.total_teams} teams**
- Percentile: Top ${dataFrame.percentile}% ${dataFrame.percentile <= 10 ? '🏆 TOP PERFORMER!' : dataFrame.percentile <= 25 ? '✅ High Performer' : dataFrame.percentile >= 75 ? '⚠️ Needs Improvement' : ''}
- Team Avg Velocity: ${dataFrame.team_avg_velocity} points

## ⭐⭐ CROSS-SPRINT ANALYSIS (PRIORITY - Focus on ALL ${dataFrame.sprint_count} sprints, not just current!)

### 1. VELOCITY PROGRESSION ACROSS ALL ${dataFrame.sprint_count} SPRINTS (MOST IMPORTANT!)
- First Sprint (${dataFrame.velocity_history[0]?.sprint_name || 'N/A'}): ${dataFrame.first_sprint_velocity} points
- Last Sprint (${dataFrame.velocity_history[dataFrame.velocity_history.length - 1]?.sprint_name || 'N/A'}): ${dataFrame.last_sprint_velocity} points
- **Velocity Change: ${dataFrame.velocity_change_across_sprints > 0 ? '+' : ''}${dataFrame.velocity_change_across_sprints} points (${dataFrame.velocity_change_pct > 0 ? '+' : ''}${dataFrame.velocity_change_pct}%)**
${dataFrame.velocity_change_across_sprints < 0 ? `⚠️ VELOCITY DECLINED by ${Math.abs(dataFrame.velocity_change_across_sprints)} points over ${dataFrame.sprint_count} sprints!` : dataFrame.velocity_change_across_sprints > 0 ? `✅ VELOCITY IMPROVED by ${dataFrame.velocity_change_across_sprints} points over ${dataFrame.sprint_count} sprints` : ''}
- Trend Direction: ${dataFrame.velocity_trend.toUpperCase()} (${dataFrame.velocity_trend_sprints} consecutive sprints)
- Velocity Range: ${dataFrame.min_completed} - ${dataFrame.max_completed} points
- Velocity Variance: ${dataFrame.velocity_variance} (std dev) ${dataFrame.velocity_variance > 30 ? '⚠️ HIGH VARIANCE - UNPREDICTABLE' : ''}

### 2. OVERCOMMITMENT PATTERN ACROSS ALL ${dataFrame.sprint_count} SPRINTS
- **Overcommitted in: ${dataFrame.overcommitment_sprints} of ${dataFrame.sprint_count} sprints** ${dataFrame.overcommitment_sprints === dataFrame.sprint_count ? '⚠️ CHRONIC OVERCOMMITMENT - ALL SPRINTS!' : dataFrame.overcommitment_sprints > dataFrame.sprint_count / 2 ? '⚠️ MAJORITY OF SPRINTS OVERCOMMITTED' : ''}
- Consecutive Overcommit Streak: ${dataFrame.consecutive_overcommit_sprints} sprints in a row
- Average Overcommit Gap: ${dataFrame.avg_overcommit_gap} points per overcommit sprint
- **Total Points Gap Across All Sprints: ${dataFrame.total_overcommit_points} points**
- Average Commitment Gap: ${dataFrame.avg_commitment_gap} points

### 3. COMPLETION RATE PROGRESSION ACROSS ALL ${dataFrame.sprint_count} SPRINTS
- First Sprint Completion: ${dataFrame.first_sprint_completion_pct}%
- Last Sprint Completion: ${dataFrame.last_sprint_completion_pct}%
- **Completion Rate Change: ${dataFrame.completion_rate_change > 0 ? '+' : ''}${dataFrame.completion_rate_change}%** ${dataFrame.completion_rate_change > 5 ? '✅ IMPROVING' : dataFrame.completion_rate_change < -5 ? '⚠️ DECLINING' : ''}
- Average Completion Rate: ${dataFrame.avg_completed_pct}% across all ${dataFrame.sprint_count} sprints

### 4. WORK DISTRIBUTION ACROSS ALL ${dataFrame.sprint_count} SPRINTS (Aggregated)
**IMPORTANT: Use the EXACT category names from the data below. DO NOT create "Other" categories.**

${(() => {
  const totalPts = dataFrame.all_sprints_categories.reduce((sum, c) => sum + c.total_points, 0);
  return dataFrame.all_sprints_categories.length > 0
    ? dataFrame.all_sprints_categories.map(c => {
        const pct = totalPts > 0 ? Math.round((c.total_points / totalPts) * 100) : 0;
        return `- ${c.category_description}: ${pct}% (${c.total_points} pts across all sprints)`;
      }).join('\n')
    : '- No category data available';
})()}

- Non-Feature Work (Maintenance/Upgrade/Defect/Quality): ${dataFrame.non_feature_work_pct}% ${dataFrame.non_feature_work_pct > 50 ? '⚠️ MAJORITY OF CAPACITY ON NON-FEATURE WORK!' : ''}
- Feature vs Maintenance Ratio: ${dataFrame.feature_vs_maintenance_ratio}:1 ${dataFrame.feature_vs_maintenance_ratio < 1 ? '⚠️ MORE MAINTENANCE THAN FEATURES!' : ''}

### Sprint-by-Sprint History (for pattern identification)
${dataFrame.velocity_history.map((v, i) => {
  const gap = v.final_commitment - v.completed_work;
  const overcommit = gap > 0 ? `⚠️ Gap: ${gap}pts` : '✅';
  return `- Sprint ${i + 1} (${v.sprint_name}): Committed ${v.final_commitment}, Completed ${v.completed_work} (${v.completed_pct}%) ${overcommit}`;
}).join('\n')}

## ⭐ CROSS-SPRINT ANALYSIS REQUIRED (PRIORITY - Focus on ALL sprints, not just current!)
Analyze these patterns across ALL ${dataFrame.sprint_count} sprints:

1. **VELOCITY TREND**: Did velocity ${dataFrame.velocity_change_across_sprints < 0 ? 'DECLINE' : dataFrame.velocity_change_across_sprints > 0 ? 'IMPROVE' : 'stay STABLE'} from ${dataFrame.first_sprint_velocity} to ${dataFrame.last_sprint_velocity} points?
2. **OVERCOMMITMENT PATTERN**: Team overcommitted in ${dataFrame.overcommitment_sprints}/${dataFrame.sprint_count} sprints ${dataFrame.overcommitment_sprints === dataFrame.sprint_count ? '- CHRONIC PROBLEM!' : ''}
3. **WORK DISTRIBUTION**: ${dataFrame.non_feature_work_pct}% on non-feature work across ALL sprints
4. **RANKING CORRELATION**: Team ranked #${dataFrame.team_rank} of ${dataFrame.total_teams} (Top ${dataFrame.percentile}%)

Return EXACTLY 3 insights as a JSON array. Each insight MUST:
1. Reference patterns from MULTIPLE sprints (e.g., "across 6 sprints", "in 5/6 sprints")
2. Include specific numbers showing the cross-sprint trend
3. Provide actionable recommendations based on the pattern
`;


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
        { timeoutMs, operationName: "SprintDataTop3Insights" }
      );

      console.log(`[SprintDataAnalysisService] LLM response received, parsing...`);

      // Parse JSON array from response
      const jsonMatch = text.match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]);
        const insights: Top3Insight[] = parsed.slice(0, 3).map((item: any, index: number) => {
          // Parse recommendations if present
          const recommendations: InsightRecommendation[] = (item.recommendations || []).slice(0, 3).map((rec: any) => ({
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
              businessImpact: {
                roi: rec.scenario?.businessImpact?.roi || "",
                savings: rec.scenario?.businessImpact?.savings || "",
                benefit: rec.scenario?.businessImpact?.benefit || "",
                metric: rec.scenario?.businessImpact?.metric || "",
                metricValue: rec.scenario?.businessImpact?.metricValue || "",
              },
            },
          }));

          return {
            id: index + 1,
            title: item.title || `Insight ${index + 1}`,
            description: item.description || "No description available",
            severity: item.severity || "info",
            icon: item.icon || "sprint",
            recommendations: recommendations.length > 0 ? recommendations : this.generateDefaultRecommendations(dataFrame, item),
          };
        });

        const totalRecs = insights.reduce((sum, i) => sum + i.recommendations.length, 0);
        console.log(`[SprintDataAnalysisService] ✓ Generated ${insights.length} insights with ${totalRecs} recommendations: ${insights.map(i => i.title).join(', ')}`);

        return {
          insights,
          generatedAt: new Date().toISOString(),
          model: modelName,
        };
      }

      // Fallback if parsing fails
      console.warn(`[SprintDataAnalysisService] Failed to parse LLM response, using fallback insights`);
      return {
        insights: this.generateFallbackInsights(dataFrame),
        generatedAt: new Date().toISOString(),
        model: "fallback",
      };
    } catch (error: any) {
      // ✅ FIX CRITICAL-3: Handle timeout specifically
      if (error instanceof TimeoutError) {
        console.error(`[SprintDataAnalysisService] LLM call timed out after ${timeoutMs}ms`);
        return {
          insights: this.generateFallbackInsights(dataFrame),
          generatedAt: new Date().toISOString(),
          model: "fallback-timeout",
        };
      }

      console.error(`[SprintDataAnalysisService] LLM generation failed: ${error.message}`);
      return {
        insights: this.generateFallbackInsights(dataFrame),
        generatedAt: new Date().toISOString(),
        model: "fallback",
      };
    }
  }

  /**
   * Main analysis function - fetches data and generates insights
   */
  async analyzeSprintData(
    applicationName: string,
    modelName: SupportedModel = "gemini-2.5-flash"
  ): Promise<{
    dataFrame: SprintDataFrame;
    top3Insights: Top3InsightsResult;
  }> {
    console.log(`[SprintDataAnalysisService] Analyzing sprint data for: ${applicationName}`);

    // Fetch sprint data from database
    const sprintData = await this.sprintDataClient.getSprintData(applicationName);

    if (sprintData.error || !sprintData.teamInfo) {
      console.warn(`[SprintDataAnalysisService] Failed to fetch sprint data: ${sprintData.error}`);
      // Return empty dataframe with fallback insights
      const emptyDataFrame: SprintDataFrame = {
        application_name: applicationName,
        team_name: "Unknown",
        team_description: "No team mapping found",
        current_sprint_name: "N/A",
        current_commitment: 0,
        current_completed: 0,
        current_completed_pct: 0,
        current_velocity_change_pct: 0,
        previous_sprint_name: "N/A",
        previous_commitment: 0,
        previous_completed: 0,
        previous_completed_pct: 0,
        commitment_change: 0,
        completed_change: 0,
        completed_pct_change: 0,
        sprint_count: 0,
        avg_commitment: 0,
        avg_completed: 0,
        avg_completed_pct: 0,
        total_commitment: 0,
        total_completed: 0,
        min_completed: 0,
        max_completed: 0,
        velocity_variance: 0,
        velocity_trend: "stable",
        velocity_trend_sprints: 0,
        avg_commitment_gap: 0,
        current_commitment_gap: 0,
        overcommitment_sprints: 0,
        team_rank: 0,
        total_teams: 0,
        team_avg_velocity: 0,
        percentile: 0,
        total_categories: 0,
        total_story_count: 0,
        total_category_points: 0,
        total_resolved_points: 0,
        category_resolution_pct: 0,
        top_category_code: "N/A",
        top_category_points: 0,
        top_category_pct: 0,
        feature_work_pct: 0,
        upgrade_work_pct: 0,
        maintenance_work_pct: 0,
        defects_work_pct: 0,
        quality_work_pct: 0,
        other_work_pct: 0,
        // Cross-sprint analysis metrics
        first_sprint_velocity: 0,
        last_sprint_velocity: 0,
        velocity_change_across_sprints: 0,
        velocity_change_pct: 0,
        first_sprint_completion_pct: 0,
        last_sprint_completion_pct: 0,
        completion_rate_change: 0,
        consecutive_overcommit_sprints: 0,
        avg_overcommit_gap: 0,
        total_overcommit_points: 0,
        non_feature_work_pct: 0,
        feature_vs_maintenance_ratio: 0,
        velocity_history: [],
        work_categories: [],
        all_sprints_categories: [],
      };

      return {
        dataFrame: emptyDataFrame,
        top3Insights: {
          insights: [{
            id: 1,
            title: "No Sprint Data Available",
            description: `Unable to fetch sprint data for ${applicationName}. ${sprintData.error || "No team mapping found."}`,
            severity: "medium",
            icon: "warning",
            recommendations: [],  // Required field - empty when no data available
          }],
          generatedAt: new Date().toISOString(),
          model: "fallback",
        },
      };
    }

    // Convert to DataFrame format
    const dataFrame = this.convertToPandasDataFrame(sprintData, applicationName);

    console.log(`[SprintDataAnalysisService] DataFrame created: ${dataFrame.sprint_count} sprints, team rank #${dataFrame.team_rank}`);

    // Generate insights
    const top3Insights = await this.generateTop3Insights(dataFrame, modelName);

    return {
      dataFrame,
      top3Insights,
    };
  }

  /**
   * Cleanup resources (close database connections)
   * ✅ FIX CRITICAL-2: Add cleanup method for graceful shutdown
   */
  async cleanup(): Promise<void> {
    console.log("[SprintDataAnalysisService] Cleaning up resources...");
    if (this.sprintDataClient) {
      await this.sprintDataClient.close();
    }
    SprintDataAnalysisService.instance = null;
  }

  /**
   * Static cleanup method for singleton
   */
  static async cleanupAll(): Promise<void> {
    if (SprintDataAnalysisService.instance) {
      await SprintDataAnalysisService.instance.cleanup();
    }
  }
}

// Export singleton getter
export const getSprintDataAnalysisService = (): SprintDataAnalysisService => {
  return SprintDataAnalysisService.getInstance();
};
