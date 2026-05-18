# UI Implementation Guide: 5 Dashboard Templates

**Document Version:** 1.0

---

## Overview

This document contains everything needed to implement 5 specialized dashboard templates on the frontend. Each template receives structured JSON from the backend and needs a corresponding React component to render it.

**Tech Stack:**
- React with TypeScript
- styled-components for styling
- Recharts for charts
- Dark theme (backgrounds: `#0f172a`, `#1e293b`, `#334155`)

**Integration Point:** `CardContentRenderer.tsx`
```tsx
// Add routing for each template
if (card.contentType === 'your-content-type') {
  return <YourCard card={card as any} />;
}
```

---

# Template 1: Performance Analysis

## Basic Info
| Field | Value |
|-------|-------|
| **contentType** | `performance-analysis` |
| **Trigger Queries** | "performance analysis", "show performance", "team performance" |
| **Component Name** | `PerformanceAnalysisCard.tsx` |

## TypeScript Interface

```typescript
interface PerformanceAnalysisResult {
  contentType: 'performance-analysis';
  title: string;
  subtitle: string;
  filters: {
    team: string;
    timeRange: string;
  };
  kpis: {
    velocity: {
      value: number;
      change: number;
      changePercent: number;
      trend: 'up' | 'down' | 'stable';
    };
    quality: {
      value: number;
      change: number;
      changePercent: number;
      trend: 'up' | 'down' | 'stable';
    };
    efficiency: {
      value: number;
      change: number;
      changePercent: number;
      trend: 'up' | 'down' | 'stable';
    };
    predictability: {
      value: number;
      change: number;
      changePercent: number;
      trend: 'up' | 'down' | 'stable';
    };
  };
  trendData: Array<{
    month: string;
    velocity: number;
    quality: number;
    efficiency: number;
  }>;
  recommendations: Array<{
    title: string;
    description: string;
    priority: 'high' | 'medium' | 'low';
  }>;
  generatedAt: string;
}
```

## Sample JSON Response

```json
{
  "contentType": "performance-analysis",
  "title": "Team Performance Analysis",
  "subtitle": "Analyzing performance metrics for the selected team",
  "filters": {
    "team": "Alpha Team",
    "timeRange": "Last 6 months"
  },
  "kpis": {
    "velocity": {
      "value": 42,
      "change": 5,
      "changePercent": 13.5,
      "trend": "up"
    },
    "quality": {
      "value": 94,
      "change": 2,
      "changePercent": 2.2,
      "trend": "up"
    },
    "efficiency": {
      "value": 87,
      "change": -3,
      "changePercent": -3.3,
      "trend": "down"
    },
    "predictability": {
      "value": 78,
      "change": 0,
      "changePercent": 0,
      "trend": "stable"
    }
  },
  "trendData": [
    { "month": "Aug", "velocity": 35, "quality": 90, "efficiency": 85 },
    { "month": "Sep", "velocity": 38, "quality": 91, "efficiency": 86 },
    { "month": "Oct", "velocity": 37, "quality": 92, "efficiency": 88 },
    { "month": "Nov", "velocity": 40, "quality": 93, "efficiency": 90 },
    { "month": "Dec", "velocity": 39, "quality": 92, "efficiency": 87 },
    { "month": "Jan", "velocity": 42, "quality": 94, "efficiency": 87 }
  ],
  "recommendations": [
    {
      "title": "Improve Sprint Planning",
      "description": "Consider breaking down larger stories to improve predictability",
      "priority": "high"
    },
    {
      "title": "Code Review Process",
      "description": "Quality metrics are strong, maintain current review practices",
      "priority": "low"
    }
  ],
  "generatedAt": "2026-01-31T10:00:00.000Z"
}
```

## UI Components Needed

1. **Header Section**
   - Title and subtitle
   - Filter chips showing team and time range

2. **KPI Cards Row** (4 cards)
   - Each card shows: metric name, value, change indicator (↑/↓/→), change percent
   - Green for positive, red for negative, gray for stable

3. **Trend Chart**
   - Multi-line chart showing velocity, quality, efficiency over time
   - Use Recharts `LineChart` or `AreaChart`

4. **Recommendations Section**
   - List of recommendation cards
   - Priority badge (high=red, medium=yellow, low=green)

---

# Template 2: Performance Comparison

## Basic Info
| Field | Value |
|-------|-------|
| **contentType** | `performance-comparison` |
| **Trigger Queries** | "compare team performance", "performance comparison", "compare teams" |
| **Component Name** | `PerformanceComparisonCard.tsx` |

## TypeScript Interface

```typescript
interface TeamPerformance {
  name: string;
  velocity: number;
  quality: number;
  efficiency: number;
  throughput: number;
  predictability: number;
  rank: number;
  score: number;
  color: string;
}

interface PerformanceComparisonResult {
  contentType: 'performance-comparison';
  title: string;
  subtitle: string;
  teams: TeamPerformance[];
  radarData: Array<{
    metric: string;
    fullMark: number;
    [teamName: string]: number | string;
  }>;
  barChartData: Array<{
    metric: string;
    [teamName: string]: number | string;
  }>;
  insights: Array<{
    title: string;
    description: string;
    type: 'positive' | 'negative' | 'neutral';
  }>;
  summary: {
    totalTeams: number;
    topPerformer: string;
    avgVelocity: number;
    avgQuality: number;
  };
  generatedAt: string;
}
```

## Sample JSON Response

```json
{
  "contentType": "performance-comparison",
  "title": "Team Performance Comparison",
  "subtitle": "Comparing 4 teams across key performance metrics",
  "teams": [
    {
      "name": "Alpha Team",
      "velocity": 42,
      "quality": 94,
      "efficiency": 87,
      "throughput": 156,
      "predictability": 78,
      "rank": 1,
      "score": 89,
      "color": "#10b981"
    },
    {
      "name": "Beta Team",
      "velocity": 38,
      "quality": 91,
      "efficiency": 82,
      "throughput": 142,
      "predictability": 75,
      "rank": 2,
      "score": 82,
      "color": "#3b82f6"
    },
    {
      "name": "Gamma Team",
      "velocity": 35,
      "quality": 88,
      "efficiency": 79,
      "throughput": 128,
      "predictability": 72,
      "rank": 3,
      "score": 76,
      "color": "#f59e0b"
    },
    {
      "name": "Delta Team",
      "velocity": 32,
      "quality": 85,
      "efficiency": 75,
      "throughput": 115,
      "predictability": 68,
      "rank": 4,
      "score": 71,
      "color": "#ef4444"
    }
  ],
  "radarData": [
    { "metric": "Velocity", "fullMark": 100, "Alpha Team": 84, "Beta Team": 76, "Gamma Team": 70, "Delta Team": 64 },
    { "metric": "Quality", "fullMark": 100, "Alpha Team": 94, "Beta Team": 91, "Gamma Team": 88, "Delta Team": 85 },
    { "metric": "Efficiency", "fullMark": 100, "Alpha Team": 87, "Beta Team": 82, "Gamma Team": 79, "Delta Team": 75 },
    { "metric": "Throughput", "fullMark": 100, "Alpha Team": 78, "Beta Team": 71, "Gamma Team": 64, "Delta Team": 58 },
    { "metric": "Predictability", "fullMark": 100, "Alpha Team": 78, "Beta Team": 75, "Gamma Team": 72, "Delta Team": 68 }
  ],
  "barChartData": [
    { "metric": "Velocity", "Alpha Team": 42, "Beta Team": 38, "Gamma Team": 35, "Delta Team": 32 },
    { "metric": "Quality", "Alpha Team": 94, "Beta Team": 91, "Gamma Team": 88, "Delta Team": 85 },
    { "metric": "Efficiency", "Alpha Team": 87, "Beta Team": 82, "Gamma Team": 79, "Delta Team": 75 }
  ],
  "insights": [
    {
      "title": "Top Performer",
      "description": "Alpha Team leads in 4 out of 5 metrics",
      "type": "positive"
    },
    {
      "title": "Quality Gap",
      "description": "9-point spread between top and bottom teams in quality",
      "type": "neutral"
    }
  ],
  "summary": {
    "totalTeams": 4,
    "topPerformer": "Alpha Team",
    "avgVelocity": 36.75,
    "avgQuality": 89.5
  },
  "generatedAt": "2026-01-31T10:00:00.000Z"
}
```

## UI Components Needed

1. **Team Rankings Card**
   - Ranked list of teams with score and color indicator
   - Show rank badge (#1, #2, etc.)

2. **Radar Chart**
   - Multi-series radar chart comparing all teams
   - Use Recharts `RadarChart`

3. **Bar Chart Comparison**
   - Grouped bar chart comparing teams across metrics
   - Use Recharts `BarChart`

4. **Insights Section**
   - Cards showing key insights with type-based styling

5. **Summary Footer**
   - Quick stats: total teams, top performer, averages

---

# Template 3: Sprint Comparison

## Basic Info
| Field | Value |
|-------|-------|
| **contentType** | `sprint-comparison` |
| **Trigger Queries** | "sprint comparison", "compare sprints", "sprint analysis" |
| **Component Name** | `SprintComparisonCard.tsx` |

## TypeScript Interface

```typescript
interface SprintTeam {
  name: string;
  rank: number;
  score: number;
  velocity: number;
  completionRate: number;
  qualityScore: number;
  color: string;
  metrics: {
    planned: number;
    completed: number;
    carryover: number;
    defects: number;
  };
  workBreakdown: {
    feature: number;
    enhancement: number;
    maintenance: number;
    defect: number;
    security: number;
  };
}

interface SprintComparisonResult {
  contentType: 'sprint-comparison';
  title: string;
  subtitle: string;
  teams: SprintTeam[];
  velocityTrend: Array<{
    sprint: string;
    [teamName: string]: number | string;
  }>;
  radarData: Array<{
    metric: string;
    fullMark: number;
    [teamName: string]: number | string;
  }>;
  insights: Array<{
    title: string;
    description: string;
  }>;
  summary: {
    totalTeams: number;
    avgVelocity: number;
    avgCompletionRate: number;
    topPerformer: string;
  };
  generatedAt: string;
}
```

## Sample JSON Response

```json
{
  "contentType": "sprint-comparison",
  "title": "Sprint Comparison Analysis",
  "subtitle": "Comparing team performance across recent sprints",
  "teams": [
    {
      "name": "Platform Team",
      "rank": 1,
      "score": 92,
      "velocity": 48,
      "completionRate": 95,
      "qualityScore": 96,
      "color": "#10b981",
      "metrics": {
        "planned": 50,
        "completed": 48,
        "carryover": 2,
        "defects": 3
      },
      "workBreakdown": {
        "feature": 40,
        "enhancement": 25,
        "maintenance": 15,
        "defect": 15,
        "security": 5
      }
    },
    {
      "name": "Mobile Team",
      "rank": 2,
      "score": 85,
      "velocity": 42,
      "completionRate": 88,
      "qualityScore": 91,
      "color": "#3b82f6",
      "metrics": {
        "planned": 45,
        "completed": 40,
        "carryover": 5,
        "defects": 4
      },
      "workBreakdown": {
        "feature": 35,
        "enhancement": 30,
        "maintenance": 20,
        "defect": 10,
        "security": 5
      }
    },
    {
      "name": "Backend Team",
      "rank": 3,
      "score": 78,
      "velocity": 38,
      "completionRate": 82,
      "qualityScore": 88,
      "color": "#f59e0b",
      "metrics": {
        "planned": 42,
        "completed": 35,
        "carryover": 7,
        "defects": 5
      },
      "workBreakdown": {
        "feature": 30,
        "enhancement": 25,
        "maintenance": 25,
        "defect": 15,
        "security": 5
      }
    }
  ],
  "velocityTrend": [
    { "sprint": "Sprint 18", "Platform Team": 45, "Mobile Team": 40, "Backend Team": 35 },
    { "sprint": "Sprint 19", "Platform Team": 46, "Mobile Team": 41, "Backend Team": 36 },
    { "sprint": "Sprint 20", "Platform Team": 44, "Mobile Team": 39, "Backend Team": 37 },
    { "sprint": "Sprint 21", "Platform Team": 47, "Mobile Team": 43, "Backend Team": 38 },
    { "sprint": "Sprint 22", "Platform Team": 48, "Mobile Team": 42, "Backend Team": 38 }
  ],
  "radarData": [
    { "metric": "Velocity", "fullMark": 100, "Platform Team": 96, "Mobile Team": 84, "Backend Team": 76 },
    { "metric": "Quality", "fullMark": 100, "Platform Team": 96, "Mobile Team": 91, "Backend Team": 88 },
    { "metric": "Completion", "fullMark": 100, "Platform Team": 95, "Mobile Team": 88, "Backend Team": 82 },
    { "metric": "Consistency", "fullMark": 100, "Platform Team": 90, "Mobile Team": 85, "Backend Team": 78 },
    { "metric": "Efficiency", "fullMark": 100, "Platform Team": 88, "Mobile Team": 82, "Backend Team": 75 }
  ],
  "insights": [
    {
      "title": "Strong Sprint Execution",
      "description": "Platform Team maintains 95%+ completion rate for 3 consecutive sprints"
    },
    {
      "title": "Carryover Concern",
      "description": "Backend Team shows increasing carryover trend - consider capacity planning"
    }
  ],
  "summary": {
    "totalTeams": 3,
    "avgVelocity": 42.7,
    "avgCompletionRate": 88.3,
    "topPerformer": "Platform Team"
  },
  "generatedAt": "2026-01-31T10:00:00.000Z"
}
```

## UI Components Needed

1. **Team Rankings List**
   - Ranked cards showing team name, score, rank badge
   - Color-coded by performance

2. **Velocity Trend Chart**
   - Multi-line chart showing velocity over sprints
   - Use Recharts `LineChart`

3. **Radar Chart**
   - Compare top teams across 5 dimensions
   - Use Recharts `RadarChart`

4. **Work Type Breakdown**
   - Stacked bar or pie chart showing work distribution
   - Colors: feature=#10b981, enhancement=#3b82f6, maintenance=#a855f7, defect=#f97316, security=#ec4899

5. **Insights Box**
   - Key insights with icon and description

6. **Summary Stats**
   - Grid showing total teams, avg velocity, avg completion, top performer

---

# Template 4: Vulnerability Remediation Trend

## Basic Info
| Field | Value |
|-------|-------|
| **contentType** | `vulnerability-remediation-trend` |
| **Trigger Queries** | "vulnerability trend", "remediation trend", "vuln trend analysis" |
| **Component Name** | `VulnerabilityRemediationCard.tsx` |

## TypeScript Interface

```typescript
interface VulnTrendKPIs {
  totalOpen: { value: number; change: number; changePercent: number };
  critical: { value: number; change: number; changePercent: number };
  high: { value: number; change: number; changePercent: number };
  fixedLast30Days: { value: number };
  avgTimeToFix: { value: number; unit: string };
}

interface TrendDataPoint {
  month: string;
  total: number;
  critical: number;
  high: number;
  medium: number;
  low: number;
  fixed: number;
}

interface SeverityBreakdown {
  name: string;
  value: number;
  color: string;
}

interface VulnTrendAnalysisResult {
  contentType: 'vulnerability-remediation-trend';
  title: string;
  subtitle: string;
  filters: {
    platform: string;
    vulnerabilityType: string;
    location: string;
    timeRange: string;
  };
  kpis: VulnTrendKPIs;
  trendData: TrendDataPoint[];
  severityBreakdown: SeverityBreakdown[];
  insights: Array<{
    title: string;
    description: string;
    type: 'positive' | 'negative' | 'neutral';
  }>;
  generatedAt: string;
}
```

## Sample JSON Response

```json
{
  "contentType": "vulnerability-remediation-trend",
  "title": "Vulnerability Remediation Trend Analysis",
  "subtitle": "Tracking vulnerability remediation progress over time",
  "filters": {
    "platform": "All Platforms",
    "vulnerabilityType": "All Types",
    "location": "All Locations",
    "timeRange": "Last 6 months"
  },
  "kpis": {
    "totalOpen": { "value": 12450, "change": -2340, "changePercent": -15.8 },
    "critical": { "value": 156, "change": -45, "changePercent": -22.4 },
    "high": { "value": 1823, "change": -312, "changePercent": -14.6 },
    "fixedLast30Days": { "value": 892 },
    "avgTimeToFix": { "value": 18, "unit": "days" }
  },
  "trendData": [
    { "month": "Aug 2025", "total": 14790, "critical": 201, "high": 2135, "medium": 5420, "low": 7034, "fixed": 456 },
    { "month": "Sep 2025", "total": 14200, "critical": 189, "high": 2050, "medium": 5200, "low": 6761, "fixed": 590 },
    { "month": "Oct 2025", "total": 13650, "critical": 178, "high": 1980, "medium": 4950, "low": 6542, "fixed": 650 },
    { "month": "Nov 2025", "total": 13100, "critical": 168, "high": 1900, "medium": 4750, "low": 6282, "fixed": 720 },
    { "month": "Dec 2025", "total": 12780, "critical": 162, "high": 1860, "medium": 4600, "low": 6158, "fixed": 810 },
    { "month": "Jan 2026", "total": 12450, "critical": 156, "high": 1823, "medium": 4450, "low": 6021, "fixed": 892 }
  ],
  "severityBreakdown": [
    { "name": "Critical", "value": 156, "color": "#ef4444" },
    { "name": "High", "value": 1823, "color": "#f97316" },
    { "name": "Medium", "value": 4450, "color": "#eab308" },
    { "name": "Low", "value": 6021, "color": "#6b7280" }
  ],
  "insights": [
    {
      "title": "Strong Remediation Progress",
      "description": "Total open vulnerabilities decreased by 15.8% over 6 months",
      "type": "positive"
    },
    {
      "title": "Critical Focus",
      "description": "Critical vulnerabilities reduced by 22.4% - exceeding target",
      "type": "positive"
    },
    {
      "title": "Fixing Velocity Improving",
      "description": "Monthly fixed count increased from 456 to 892 (+95%)",
      "type": "positive"
    }
  ],
  "generatedAt": "2026-01-31T10:00:00.000Z"
}
```

## UI Components Needed

1. **Filter Chips Row**
   - Display active filters: Platform, Type, Location, Time Range

2. **KPI Cards Row** (5 cards)
   - Total Open (with change indicator)
   - Critical (with change indicator)
   - High (with change indicator)
   - Fixed Last 30 Days
   - Avg Time to Fix

3. **Trend Chart**
   - Toggle between Line Chart and Stacked Bar Chart
   - Show total, critical, high, medium, low, fixed
   - Use Recharts `LineChart` / `BarChart`

4. **Severity Breakdown**
   - Donut/Pie chart showing current distribution
   - Use Recharts `PieChart`

5. **Insights Section**
   - Cards with type-based styling (positive=green, negative=red, neutral=gray)

---

# Template 5: Remediation Progress

## Basic Info
| Field | Value |
|-------|-------|
| **contentType** | `remediation-progress` |
| **Trigger Queries** | "remediation progress analysis", "remediation progress", "progress analysis" |
| **Component Name** | `RemediationProgressCard.tsx` |

## TypeScript Interface

```typescript
interface AgeBreakdown {
  age0: number;   // 0-60 days
  age60: number;  // 60-90 days
  age90: number;  // 90+ days
}

interface SeverityAgeBreakdown {
  zeroDay: AgeBreakdown;
  critical: AgeBreakdown;
  high: AgeBreakdown;
  others: AgeBreakdown;  // medium + low + none
}

type RemediationStatus = 'improving' | 'steady' | 'stagnant' | 'declining';

interface RemediationCombination {
  platform: string;        // "Windows", "Linux", "AS400"
  vulnType: string;        // "OS", "Non-OS"
  location: string;        // "AWS", "OnPrem", "Oracle", "Ashburn"
  lastMonth: SeverityAgeBreakdown;
  current: SeverityAgeBreakdown;
  trend: number[];         // 6 data points for sparkline
  status: RemediationStatus;
}

interface RemediationSummary {
  netChange: number;           // Total vulns reduced (positive = good)
  avgChangePercent: number;    // Average % change across combinations
  improvingCount: number;      // Number of improving combinations
  decliningCount: number;      // Number of declining combinations
  steadyCount: number;         // Number of steady combinations
  stagnantCount: number;       // Number of stagnant combinations
  totalCombinations: number;   // Total combinations analyzed
}

interface PeriodLabels {
  lastMonth: string;    // e.g., "Dec 2025"
  currentMonth: string; // e.g., "Jan 2026"
}

interface RemediationProgressResult {
  contentType: 'remediation-progress';
  title: string;
  subtitle: string;
  summary: RemediationSummary;
  periodLabels: PeriodLabels;
  combinations: RemediationCombination[];
  topPerformers: RemediationCombination[];     // Top 3 by weighted improvement
  bottomPerformers: RemediationCombination[];  // Bottom 3 by weighted change
  generatedAt: string;
}
```

## Sample JSON Response

```json
{
  "contentType": "remediation-progress",
  "title": "Remediation Progress Analysis",
  "subtitle": "Comparing vulnerability changes over past 30 days · Weighted by severity & age",
  "summary": {
    "netChange": 4901,
    "avgChangePercent": -30.8,
    "improvingCount": 5,
    "decliningCount": 0,
    "steadyCount": 0,
    "stagnantCount": 0,
    "totalCombinations": 5
  },
  "periodLabels": {
    "lastMonth": "Dec 2025",
    "currentMonth": "Jan 2026"
  },
  "combinations": [
    {
      "platform": "Windows",
      "vulnType": "Non-OS",
      "location": "AWS",
      "lastMonth": {
        "zeroDay": { "age0": 0, "age60": 0, "age90": 0 },
        "critical": { "age0": 10, "age60": 25, "age90": 31 },
        "high": { "age0": 50, "age60": 120, "age90": 177 },
        "others": { "age0": 200, "age60": 400, "age90": 1260 }
      },
      "current": {
        "zeroDay": { "age0": 0, "age60": 0, "age90": 0 },
        "critical": { "age0": 5, "age60": 15, "age90": 46 },
        "high": { "age0": 30, "age60": 80, "age90": 237 },
        "others": { "age0": 150, "age60": 300, "age90": 614 }
      },
      "trend": [2273, 2273, 2273, 1477, 1477, 1477],
      "status": "improving"
    },
    {
      "platform": "Windows",
      "vulnType": "Non-OS",
      "location": "OnPrem",
      "lastMonth": {
        "zeroDay": { "age0": 0, "age60": 0, "age90": 0 },
        "critical": { "age0": 100, "age60": 200, "age90": 280 },
        "high": { "age0": 300, "age60": 800, "age90": 1042 },
        "others": { "age0": 1500, "age60": 3000, "age90": 4254 }
      },
      "current": {
        "zeroDay": { "age0": 0, "age60": 0, "age90": 0 },
        "critical": { "age0": 80, "age60": 150, "age90": 350 },
        "high": { "age0": 250, "age60": 600, "age90": 1292 },
        "others": { "age0": 1200, "age60": 2200, "age90": 1483 }
      },
      "trend": [11476, 11476, 11476, 7605, 7605, 7605],
      "status": "improving"
    },
    {
      "platform": "Linux",
      "vulnType": "Non-OS",
      "location": "OnPrem",
      "lastMonth": {
        "zeroDay": { "age0": 0, "age60": 0, "age90": 0 },
        "critical": { "age0": 1, "age60": 1, "age90": 1 },
        "high": { "age0": 2, "age60": 2, "age90": 2 },
        "others": { "age0": 100, "age60": 200, "age90": 445 }
      },
      "current": {
        "zeroDay": { "age0": 0, "age60": 0, "age90": 0 },
        "critical": { "age0": 0, "age60": 1, "age90": 2 },
        "high": { "age0": 1, "age60": 2, "age90": 3 },
        "others": { "age0": 80, "age60": 150, "age90": 323 }
      },
      "trend": [754, 754, 754, 562, 562, 562],
      "status": "improving"
    },
    {
      "platform": "Windows",
      "vulnType": "Non-OS",
      "location": "Ashburn",
      "lastMonth": {
        "zeroDay": { "age0": 0, "age60": 0, "age90": 0 },
        "critical": { "age0": 0, "age60": 1, "age90": 1 },
        "high": { "age0": 5, "age60": 8, "age90": 9 },
        "others": { "age0": 20, "age60": 30, "age90": 30 }
      },
      "current": {
        "zeroDay": { "age0": 0, "age60": 0, "age90": 0 },
        "critical": { "age0": 0, "age60": 0, "age90": 2 },
        "high": { "age0": 3, "age60": 5, "age90": 7 },
        "others": { "age0": 15, "age60": 20, "age90": 19 }
      },
      "trend": [104, 104, 104, 71, 71, 71],
      "status": "improving"
    },
    {
      "platform": "Windows",
      "vulnType": "Non-OS",
      "location": "Oracle",
      "lastMonth": {
        "zeroDay": { "age0": 0, "age60": 0, "age90": 0 },
        "critical": { "age0": 0, "age60": 2, "age90": 4 },
        "high": { "age0": 5, "age60": 10, "age90": 14 },
        "others": { "age0": 10, "age60": 10, "age90": 12 }
      },
      "current": {
        "zeroDay": { "age0": 0, "age60": 0, "age90": 0 },
        "critical": { "age0": 0, "age60": 1, "age90": 5 },
        "high": { "age0": 4, "age60": 8, "age90": 12 },
        "others": { "age0": 8, "age60": 10, "age90": 10 }
      },
      "trend": [67, 67, 67, 58, 58, 58],
      "status": "improving"
    }
  ],
  "topPerformers": [
    {
      "platform": "Windows",
      "vulnType": "Non-OS",
      "location": "AWS",
      "status": "improving"
    },
    {
      "platform": "Windows",
      "vulnType": "Non-OS",
      "location": "OnPrem",
      "status": "improving"
    },
    {
      "platform": "Linux",
      "vulnType": "Non-OS",
      "location": "OnPrem",
      "status": "improving"
    }
  ],
  "bottomPerformers": [
    {
      "platform": "Windows",
      "vulnType": "Non-OS",
      "location": "Oracle",
      "status": "improving"
    },
    {
      "platform": "Windows",
      "vulnType": "Non-OS",
      "location": "Ashburn",
      "status": "improving"
    },
    {
      "platform": "Linux",
      "vulnType": "Non-OS",
      "location": "OnPrem",
      "status": "improving"
    }
  ],
  "generatedAt": "2026-01-31T10:00:00.000Z"
}
```

## UI Components Needed

1. **Summary Cards Row** (4 cards)
   - Net Change (show as "+4901 vulnerabilities reduced")
   - Avg Change % (show as "-30.8%")
   - Improving Count (green badge showing "5")
   - Declining Count (red badge showing "0")

2. **Top/Bottom Performers Section**
   - Two side-by-side cards showing top 3 and bottom 3 combinations
   - Each item shows: Platform | VulnType | Location | Status badge

3. **Filter Buttons**
   - All | Improving | Steady | Stagnant | Declining
   - Filter the table below based on selection

4. **Data Table**
   - Columns:
     - Platform
     - Vuln Type
     - Location
     - Last Month (total count calculated from breakdown)
     - Current (total count calculated from breakdown)
     - Change (absolute and percentage)
     - Severity Bar (horizontal stacked bar showing zeroDay/critical/high/others)
     - Weighted Change %
     - Status (color-coded badge)

   - **Calculating totals from breakdown:**
     ```typescript
     const getTotal = (data: SeverityAgeBreakdown): number => {
       let total = 0;
       for (const sev of ['zeroDay', 'critical', 'high', 'others']) {
         total += data[sev].age0 + data[sev].age60 + data[sev].age90;
       }
       return total;
     };
     ```

   - **Calculating weighted change:**
     ```typescript
     const SEVERITY_WEIGHTS = { zeroDay: 4, critical: 3, high: 2, others: 1 };
     const AGE_WEIGHTS = { age0: 1, age60: 2, age90: 3 };

     const getWeightedTotal = (data: SeverityAgeBreakdown): number => {
       let total = 0;
       for (const sev of ['zeroDay', 'critical', 'high', 'others']) {
         for (const age of ['age0', 'age60', 'age90']) {
           total += data[sev][age] * SEVERITY_WEIGHTS[sev] * AGE_WEIGHTS[age];
         }
       }
       return total;
     };

     const weightedChange = ((currWeighted - lastWeighted) / lastWeighted) * 100;
     ```

5. **Severity Bar Component**
   - Horizontal stacked bar showing distribution
   - Colors: zeroDay=#dc2626, critical=#f97316, high=#eab308, others=#6b7280
   - Show count labels on hover or inline

6. **Status Badge**
   - improving: green (#10b981)
   - steady: gray (#6b7280)
   - stagnant: yellow (#eab308)
   - declining: red (#ef4444)

7. **Legend Footer**
   - Show severity weights: "Zero Day (4x) · Critical (3x) · High (2x) · Others (1x)"
   - Show age weights: "90+ (3x) · 60-90 (2x) · 0-60 (1x)"

---

# Common Styling Guidelines

## Color Palette

```typescript
const COLORS = {
  // Backgrounds
  bgPrimary: '#0f172a',
  bgSecondary: '#1e293b',
  bgCard: '#1e293b',
  bgHover: '#334155',

  // Borders
  border: '#334155',
  borderLight: '#475569',

  // Text
  textPrimary: '#f8fafc',
  textSecondary: '#94a3b8',
  textMuted: '#64748b',

  // Status
  positive: '#10b981',
  negative: '#ef4444',
  warning: '#f59e0b',
  neutral: '#6b7280',

  // Severity
  critical: '#ef4444',
  high: '#f97316',
  medium: '#eab308',
  low: '#6b7280',

  // Charts
  chart1: '#10b981',
  chart2: '#3b82f6',
  chart3: '#8b5cf6',
  chart4: '#f59e0b',
  chart5: '#ec4899',
};
```

## Common Styled Components

```typescript
import styled from 'styled-components';

const Container = styled.div`
  padding: 24px;
  background: #0f172a;
  border-radius: 12px;
  color: #f8fafc;
`;

const Card = styled.div`
  background: #1e293b;
  border: 1px solid #334155;
  border-radius: 12px;
  padding: 20px;
`;

const CardHeader = styled.div`
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 16px;
  padding-bottom: 12px;
  border-bottom: 1px solid #334155;
`;

const Title = styled.h2`
  font-size: 18px;
  font-weight: 600;
  color: #f8fafc;
  margin: 0;
`;

const Subtitle = styled.p`
  font-size: 14px;
  color: #94a3b8;
  margin: 4px 0 0 0;
`;

const Badge = styled.span<{ variant: 'positive' | 'negative' | 'warning' | 'neutral' }>`
  padding: 4px 12px;
  border-radius: 20px;
  font-size: 12px;
  font-weight: 600;
  background: ${({ variant }) => ({
    positive: 'rgba(16, 185, 129, 0.2)',
    negative: 'rgba(239, 68, 68, 0.2)',
    warning: 'rgba(245, 158, 11, 0.2)',
    neutral: 'rgba(107, 114, 128, 0.2)',
  }[variant])};
  color: ${({ variant }) => ({
    positive: '#10b981',
    negative: '#ef4444',
    warning: '#f59e0b',
    neutral: '#6b7280',
  }[variant])};
`;
```

---

# Testing Instructions

After implementing each template, test with these queries:

| Template | Test Query |
|----------|------------|
| Performance Analysis | "show performance analysis" |
| Performance Comparison | "compare team performance" |
| Sprint Comparison | "sprint comparison" |
| Vulnerability Remediation Trend | "vulnerability trend analysis" |
| Remediation Progress | "remediation progress analysis" |

---

# Questions?

Contact the backend team for:
- Sample JSON responses (can be captured from API)
- Clarification on data structure
- Additional fields needed

---

**End of Document**
