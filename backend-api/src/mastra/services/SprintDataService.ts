import { v4 as uuidv4 } from "uuid";
import type { SprintDataResult } from "../databases/SprintDataClient";

// Category display names
export const CATEGORY_DISPLAY_NAMES: Record<string, string> = {
  F: 'Feature',
  U: 'Enhancement',
  E: 'Maintenance',
  D: 'Defect Fix',
  Q: 'Security/Perf',
};

// Category code order for display
export const CATEGORY_ORDER = ['F', 'U', 'E', 'D', 'Q'];

// Default number of sprints for functional defects graph
export const DEFAULT_DEFECT_GRAPH_SPRINTS = 12;

export function getSprintsFromTimePeriod(timePeriod: number | "NA" | undefined): number {
  if (timePeriod === "NA" || timePeriod === undefined) {
    return DEFAULT_DEFECT_GRAPH_SPRINTS;
  }
  // Convert days to sprints (approximate: 15 days per sprint for 2-week sprints)
  const sprints = Math.ceil(timePeriod / 15);
  // Ensure at least 1 sprint, max 12 sprints
  return Math.max(1, Math.min(sprints, 12));
}

// Helper function to get ordinal suffix (1st, 2nd, 3rd, etc.)
export function getOrdinal(n: number): string {
  const s = ["th", "st", "nd", "rd"];
  const v = n % 100;
  return n + (s[(v - 20) % 10] ?? s[v] ?? s[0] ?? "th");
}

export function buildSprintDataCard(sprintData: SprintDataResult, cmdb: any, projectName: string, teamLeadName: string = "NA") {
  const {
    application_owner,
    business_owner,
    business_criticality,
  } = cmdb;

  const criticalityType = business_criticality?.toUpperCase().includes("CRITICAL") ? "critical" : "good";

  // Team Information values
  const currentSprintName = sprintData.currentSprint?.sprint_name || "NA";

  // Ranking information
  const ranking = sprintData.ranking;
  const rankDisplay = ranking ? `${getOrdinal(ranking.rank)}` : "NA";

  // Current Sprint Metrics
  const velocity = sprintData.currentSprint?.completed_work ?? 0;
  const commitment = sprintData.currentSprint?.final_commitment ?? 0;
  const completedPct = sprintData.currentSprint?.completed_pct ?? 0;

  // Calculate velocity change vs last sprint (points difference)
  const previousSprint = sprintData.velocityTrend.length > 1 ? sprintData.velocityTrend[sprintData.velocityTrend.length - 2] : null;
  const velocityChangePoints = previousSprint ? velocity - previousSprint.completed_work : 0;

  // Determine status badges
  const commitmentAccuracyType = completedPct >= 90 ? "good" : completedPct >= 70 ? "warning" : "critical";
  const velocityChangeType = velocityChangePoints >= 0 ? "good" : "critical";

  // Build velocity trend graph data (last 6 sprints) - single line for "Story Points Completed"
  const velocityGraphData = sprintData.velocityTrend.map((sprint) => ({
    x: sprint.sprint_name,
    y: sprint.completed_work,
  }));

  // Build work distribution data with category codes (F, U, E, D, Q)
  const categoryMap = new Map<string, { points: number }>();

  // Initialize all categories with 0
  for (const code of CATEGORY_ORDER) {
    categoryMap.set(code, { points: 0 });
  }

  // Populate from actual data
  for (const cat of sprintData.workCategories) {
    const code = cat.category_code?.toUpperCase() || '';
    if (categoryMap.has(code)) {
      categoryMap.set(code, { points: cat.total_points });
    }
  }

  // Calculate total story points
  const totalPoints = Array.from(categoryMap.values()).reduce((sum, item) => sum + item.points, 0);

  // Build work distribution array in order (F, U, E, D, Q)
  const workDistribution = CATEGORY_ORDER.map(code => ({
    code,
    label: CATEGORY_DISPLAY_NAMES[code] || code,
    points: categoryMap.get(code)?.points ?? 0,
  }));

  return [
    // ----------------------------------------------------------
    // Team Information Block (matches mockup layout)
    // ----------------------------------------------------------
    {
      id: uuidv4(),
      type: "data",
      category: 2,
      title: projectName ? `Team Information - ${projectName.toUpperCase()}` : "Team Information",
      contentType: "multi-field-two-column",
      fields: [
        { label: "APPLICATION OWNER", value: application_owner || "NA" },
        {
          label: "BUSINESS CRITICALITY",
          value: business_criticality || "NA",
          type: business_criticality ? criticalityType : undefined,
        },
        { label: "BUSINESS OWNER", value: business_owner || "NA" },
        { label: "CURRENT SPRINT", value: currentSprintName },
        { label: "TEAM LEAD", value: teamLeadName },
        {
          label: "OVERALL RANKING",
          value: rankDisplay,
          badge: ranking ? `#${ranking.rank}` : undefined,
        },
      ],
    },

    // ----------------------------------------------------------
    // Current Sprint Metrics Block (matches exact format)
    // ----------------------------------------------------------
    {
      id: uuidv4(),
      cardKey: "sprint_metrics",
      type: "data",
      category: 2,
      contentType: "operational-metric",
      title: "Current Sprint Metrics",
      topLabel: "SPRINT VELOCITY",
      mainValue: `${velocity} points ${velocityChangePoints >= 0 ? '↑' : '↓'}`,
      mainValueColor: velocityChangeType === "good" ? "#10b981" : "#ef4444",
      badge: { label: `${velocityChangePoints >= 0 ? '↑' : '↓'} ${velocityChangePoints >= 0 ? '+' : ''}${velocityChangePoints} pts vs last sprint` },
      badgeType: velocityChangeType,
      metrics: [
        {
          label: "Commitment Accuracy",
          value: `${Math.round(completedPct)}% ${velocityChangePoints >= 0 ? '↑' : '↓'}`,
          valueColor: commitmentAccuracyType === "good" ? "#10b981" : commitmentAccuracyType === "warning" ? "#f59e0b" : "#ef4444",
        },
        {
          label: "Story Points Completed",
          value: `${velocity}/${commitment}`,
        },
      ],
      workDistribution: {
        title: "WORK DISTRIBUTION",
        items: workDistribution.map(item => ({
          label: item.label,
          value: `${item.points} pts`,
        })),
      },
    },

    // ----------------------------------------------------------
    // Velocity Trend Chart (Last 6 Sprints) - Single line as shown in mockup
    // ----------------------------------------------------------
    {
      id: uuidv4(),
      cardKey: "sprint_velocity_chart",
      type: "chart",
      category: 1,
      title: "Velocity Trend - Last 6 Sprints",
      xAxisLabel: "Sprint Number",
      yAxisLabel: "Story Points",
      graphType: "line",
      legend: {
        show: true,
        items: [{ key: "completed", name: "Story Points Completed", color: "#3b82f6" }],
      },
      data: {
        series: velocityGraphData.length > 0 ? velocityGraphData : [
          { x: "Sprint 19", y: 0 },
          { x: "Sprint 20", y: 0 },
          { x: "Sprint 21", y: 0 },
          { x: "Sprint 22", y: 0 },
          { x: "Sprint 23", y: 0 },
          { x: "Sprint 24", y: 0 },
        ],
        lineColor: "#3b82f6",
        fillColor: "rgba(59, 130, 246, 0.1)",
        showArea: true,
      },
    },
  ];
}
