/**
 * Centralized status thresholds — single source of truth.
 *
 * AUTHORITATIVE SOURCE: MCP Server codebase (annotetsec-agentic-mcp-servers-repo-main)
 * Referenced by: DatadogPerformanceClient, SnykVulnerabilityClient, prompts.ts (DOMAIN_GUIDANCE_*),
 *   cardsApi.ts, handler_reports.ts, PerformanceAnalysisService.ts, performanceComparisonTemplate.ts
 *
 * Last audited: 2026-04-03 (deep dive — all Datadog P95 calculations and status thresholds aligned)
 */

// ── Performance (Datadog) ──────────────────────────────────
// Source: datadog_config.py:112-123, server_datadog.py:482-495
export const PERF_THRESHOLDS = {
  apm: {
    red: 500,      // >500ms → Red
    yellow: 300,   // >300ms → Yellow
    green: 300,    // ≤300ms → Green
    unit: "ms" as const,
    metric: "P95 Backend Service Latency",
  },
  rum: {
    red: 4000,     // >4000ms → Red
    yellow: 2500,  // >2500ms → Yellow
    green: 2500,   // ≤2500ms → Green
    unit: "ms" as const,
    metric: "P95 Page Load Time",
  },
  rumOnly: {
    red: 8000,     // >8000ms → Red (RUM-only projects, no APM — client-side only)
    yellow: 4000,  // >4000ms → Yellow
    green: 4000,   // ≤4000ms → Green
    unit: "ms" as const,
    metric: "Average Page Load (RUM-only, no APM)",
  },
  errorRate: {
    red: 0.05,     // >5% → Red   (server_datadog.py:493)
    yellow: 0.01,  // >1% → Yellow (server_datadog.py:494)
    green: 0.01,   // ≤1% → Green  (server_datadog.py:495)
    unit: "%" as const,
    metric: "Error Rate",
  },
} as const;

// ── Vulnerability (Snyk) ───────────────────────────────────
// Source: snyk_adapter.py:231-235, snyk_config.py:862-895
export const VULN_THRESHOLDS = {
  severity: {
    red: "blocker OR critical > 0",
    yellow: "major (HIGH) > 0",
    green: "only medium/low",
  },
  cvss: {
    red: 9.0,      // maxCvss >= 9.0 → Red  (client-side enrichment)
    yellow: 7.0,   // avgCvss >= 7.0 → Yellow (client-side enrichment)
  },
  matureExploits: {
    red: 1,        // any mature exploit → Red (client-side enrichment)
  },
} as const;

// ── Code Quality (SonarQube) ───────────────────────────────
// Source: sonar_config.py:1230-1357, sonar_adapter.py:1070-1140
export const CODE_QUALITY_THRESHOLDS = {
  gradeToStatus: {
    A: "Green", B: "Yellow", C: "Yellow", D: "Red", E: "Red",
  } as Record<string, string>,
  coverage: {
    green: 80,     // ≥80% → Green  (server: sonar_config.py:1339)
    yellow: 50,    // ≥50% → Yellow
    red: 50,       // <50% → Red    (server: sonar_config.py:1330)
    unit: "%" as const,
  },
  criticalIssues: {
    red: 1,        // >0 critical → Red
  },
  highIssues: {
    yellow: 10,    // >10 high → Yellow (client-side)
  },
  bugCount: {
    red: 10,       // >10 bugs → Red  (server fallback: sonar_config.py:1351)
    yellow: 0,     // >0 bugs → Yellow (server fallback: sonar_config.py:1353)
  },
} as const;

// ── Defects (Jira) ─────────────────────────────────────────
// Source: jira_config.py:986-994, jira_config.py:1025-1030
export const DEFECT_THRESHOLDS = {
  critical: {
    red: 1,        // ≥1 critical/blocker → Red
  },
  major: {
    yellow: 3,     // ≥3 major/high → Yellow
  },
  sprintCompletion: {
    green: 95,     // ≥95% → Green   (server: jira_config.py SPRINT_GREEN_THRESHOLD)
    yellow: 80,    // ≥80% → Yellow  (server: jira_config.py SPRINT_YELLOW_THRESHOLD)
    red: 80,       // <80% → Red
    unit: "%" as const,
  },
} as const;

// ── Operational (ServiceNow + Statuspage) ──────────────────
// Source: servicenow_api.py:417-427,533-546; statuspage_api.py:380-388
export const OPERATIONAL_THRESHOLDS = {
  emergencyChanges: {
    yellow: 1,     // ≥1 emergency changes → Yellow (server: <=2 → Yellow)
    red: 3,        // ≥3 emergency changes → Red   (server: >2 → Red)
  },
  incidents: {
    red: "P1",     // any P1 incident → Red   (server: servicenow_api.py:417-419)
    yellow: "P2",  // any P2/P3 incident → Yellow (server: servicenow_api.py:421-423)
  },
  uptime: {
    green: 99.5,   // ≥99.5% → Green  (server: statuspage_api.py:380)
    yellow: 99.0,  // ≥99.0% → Yellow (server: statuspage_api.py:383)
    red: 99.0,     // <99.0% → Red    (server: statuspage_api.py:387)
    unit: "%" as const,
  },
} as const;

const ALL_THRESHOLDS = {
  performance: PERF_THRESHOLDS,
  vulnerability: VULN_THRESHOLDS,
  codeQuality: CODE_QUALITY_THRESHOLDS,
  defects: DEFECT_THRESHOLDS,
  operational: OPERATIONAL_THRESHOLDS,
};

export default ALL_THRESHOLDS;
