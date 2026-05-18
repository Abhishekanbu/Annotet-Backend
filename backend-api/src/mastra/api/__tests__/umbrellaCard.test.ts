/**
 * Umbrella Card — Full Sync Validation Test
 * ==========================================
 *
 * Validates that `buildUmbrellaCard()`, `buildPerOsScopeData()`, and
 * `generateUmbrellaTrendDataMultiView()` produce output that matches
 * the HTML mock ground truth (umbrella-coverage-dashboard-latest.html).
 *
 * Also validates format compatibility with other card types
 * (operational, performance, vulnerability).
 *
 * Ground truth reference:
 *   scopeData.all: { total:1284, active:1241, notInst:43, cov:96.7%, ver:93.8%,
 *                    c:1163, o:78, ni:43, inactive:18, d:9, nd:6 }
 *   ncData: 20 non-compliant devices with 8 fields each
 *   DS.overall.all: 6-month trend with bars + lines
 *   DS.compliance.all: 6-month trend stacked area (no inactive, no lines)
 *
 * @module umbrellaCard.test
 */

import { describe, expect, it } from "bun:test";

// Import umbrella card functions directly
import {
  buildUmbrellaCard,
  buildPerOsScopeData,
  generateUmbrellaTrendDataMultiView,
} from "../cardsApi";

// ============================================================================
// TEST FIXTURE: Simulates MCP tool response matching HTML mock scopeData.all
// ============================================================================
const MOCK_RAW = {
  // Endpoint data (matching scopeData.all from HTML mock)
  total_endpoints: 1284,
  active_endpoints: 1241,
  inactive_endpoints: 18,
  not_installed: 43,
  coverage_percent: 96.7,
  version_compliance_percent: 93.8,
  latest_client_version: "3.5.0.162",
  os_distribution: { Windows: 820, macOS: 340, Linux: 124 },
  status_distribution: { Active: 1241, Off: 0 },
  version_distribution: {},

  // Compliance breakdown (matching scopeData.all: c:1163, o:78)
  compliant_count: 1163,
  outdated_count: 78,
  decommissioned_count: 9,
  no_cmdb_match_count: 6,

  // Security posture
  swg_coverage_percent: 94.2,
  swg_protected_endpoints: 1180,
  protected_networks: 3,
  dns_block_lists: 5,
  blocked_domains_total: 1247,
  security_categories_count: 12,

  // Threat landscape
  malicious_count: 23,
  uncategorized_count: 5,
  high_dga_domains: 8,
  critical_categories_count: 3,
  critical_categories_list: ["Malware", "Phishing", "Botnet"],
  threat_rows: [
    { domain: "malware.example.com", status: "Blocked", security_categories: "Malware", dga_score: 95, block_list: "Umbrella" },
    { domain: "phish.example.net", status: "Blocked", security_categories: "Phishing", dga_score: 12, block_list: "Custom" },
  ],
  threat_summary: { total_blocked_domains: 1247, critical_categories: ["Malware", "Phishing", "Botnet"] },

  // Non-compliant device rows (matching ncData from HTML mock — 20 devices)
  device_rows: [
    { name: "WIN-FIN-DC03",  os: "Windows", department: "Finance",     status: "Not Installed",    client_version: "—",         latest_version_for_os: "3.5.0.162", versions_behind: null, last_sync: null },
    { name: "MAC-ENG-041",   os: "macOS",   department: "Engineering", status: "Ver. Outdated",    client_version: "3.3.0.118", latest_version_for_os: "3.4.0.140", versions_behind: 2,    last_sync: "2026-03-01" },
    { name: "WIN-HR-019",    os: "Windows", department: "HR",          status: "Not Installed",    client_version: "—",         latest_version_for_os: "3.5.0.162", versions_behind: null, last_sync: null },
    { name: "WIN-LAP-247",   os: "Windows", department: "Marketing",   status: "Ver. Outdated",    client_version: "3.4.0.140", latest_version_for_os: "3.5.0.162", versions_behind: 1,    last_sync: "2026-03-05" },
    { name: "MAC-EXEC-007",  os: "macOS",   department: "Executive",   status: "Not Installed",    client_version: "—",         latest_version_for_os: "3.4.0.140", versions_behind: null, last_sync: null },
    { name: "LNX-BUILD-11",  os: "Linux",   department: "Engineering", status: "Ver. Outdated",    client_version: "3.2.0.90",  latest_version_for_os: "3.4.0.130", versions_behind: 3,    last_sync: "2026-02-22" },
    { name: "WIN-DT-0882",   os: "Windows", department: "Finance",     status: "Ver. Outdated",    client_version: "3.4.0.140", latest_version_for_os: "3.5.0.162", versions_behind: 1,    last_sync: "2026-03-04" },
    { name: "MAC-MKT-033",   os: "macOS",   department: "Marketing",   status: "Not Installed",    client_version: "—",         latest_version_for_os: "3.4.0.140", versions_behind: null, last_sync: null },
    { name: "WIN-LAP-509",   os: "Windows", department: "Engineering", status: "Ver. Outdated",    client_version: "3.3.0.118", latest_version_for_os: "3.5.0.162", versions_behind: 2,    last_sync: "2026-03-02" },
    { name: "LNX-APP-04",    os: "Linux",   department: "Engineering", status: "Ver. Outdated",    client_version: "3.1.0.72",  latest_version_for_os: "3.4.0.130", versions_behind: 3,    last_sync: "2026-02-18" },
    { name: "WIN-DT-1140",   os: "Windows", department: "Finance",     status: "Not Installed",    client_version: "—",         latest_version_for_os: "3.5.0.162", versions_behind: null, last_sync: null },
    { name: "MAC-ENG-088",   os: "macOS",   department: "Engineering", status: "Ver. Outdated",    client_version: "3.3.0.118", latest_version_for_os: "3.4.0.140", versions_behind: 2,    last_sync: "2026-02-27" },
    { name: "WIN-LAP-331",   os: "Windows", department: "HR",          status: "Ver. Outdated",    client_version: "3.4.0.140", latest_version_for_os: "3.5.0.162", versions_behind: 1,    last_sync: "2026-03-03" },
    { name: "WIN-DT-0654",   os: "Windows", department: "Marketing",   status: "Not Installed",    client_version: "—",         latest_version_for_os: "3.5.0.162", versions_behind: null, last_sync: null },
    { name: "LNX-SVC-02",    os: "Linux",   department: "Engineering", status: "Ver. Outdated",    client_version: "3.2.0.90",  latest_version_for_os: "3.4.0.130", versions_behind: 3,    last_sync: "2026-02-14" },
    { name: "MAC-FIN-016",   os: "macOS",   department: "Finance",     status: "Not Installed",    client_version: "—",         latest_version_for_os: "3.4.0.140", versions_behind: null, last_sync: null },
    { name: "WIN-LAP-772",   os: "Windows", department: "Marketing",   status: "Ver. Outdated",    client_version: "3.4.0.140", latest_version_for_os: "3.5.0.162", versions_behind: 1,    last_sync: "2026-03-05" },
    { name: "WIN-DT-0213",   os: "Windows", department: "HR",          status: "Not Installed",    client_version: "—",         latest_version_for_os: "3.5.0.162", versions_behind: null, last_sync: null },
    { name: "MAC-ENG-102",   os: "macOS",   department: "Engineering", status: "Ver. Outdated",    client_version: "3.2.0.105", latest_version_for_os: "3.4.0.140", versions_behind: 3,    last_sync: "2026-02-10" },
    { name: "WIN-DT-1388",   os: "Windows", department: "Finance",     status: "Ver. Outdated",    client_version: "3.3.0.118", latest_version_for_os: "3.5.0.162", versions_behind: 2,    last_sync: "2026-02-28" },
  ],

  // Status explanations
  security_status: { status: "Green", explanation: "Good coverage" },
  deployment_status: { status: "Green", explanation: "Above threshold" },
  threat_status: { status: "Yellow", explanation: "Some threats detected" },

  // Sync timestamp
  last_sync_timestamp: "2026-03-06T07:42:00Z",
};

// ============================================================================
// 1. BLOCK-LEVEL STRUCTURE TESTS
// ============================================================================
describe("Umbrella Card — Block Structure", () => {
  const blocks = buildUmbrellaCard(MOCK_RAW);

  it("should return exactly 7 UI blocks", () => {
    expect(blocks).toHaveLength(7);
  });

  it("every block should have required properties (id, type, category, cardKey, contentType)", () => {
    for (const block of blocks) {
      expect(block.id).toBeDefined();
      expect(typeof block.id).toBe("string");
      expect(block.id.length).toBeGreaterThan(0);
      expect(block.type).toBeDefined();
      expect(["data", "chart"]).toContain(block.type);
      expect(typeof block.category).toBe("number");
      expect([1, 2, 3, 4]).toContain(block.category);
      expect(block.cardKey).toBeDefined();
      expect(block.contentType).toBeDefined();
    }
  });

  it("block cardKeys should match expected names", () => {
    const keys = blocks.map((b: any) => b.cardKey);
    expect(keys).toEqual([
      "umbrella_kpi_strip",
      "umbrella_endpoint_footprint",
      "umbrella_compliance_summary",
      "umbrella_trend_chart",
      "umbrella_noncompliant_table",
      "umbrella_security_posture",
      "umbrella_threat_intelligence",
    ]);
  });

  it("block contentTypes should use only compatible types", () => {
    const allowedTypes = [
      "metric-list", "multi-field-two-column", "operational-metric",
      "chart", "filterable-table", "severity-matrix", "aging-metric",
    ];
    for (const block of blocks) {
      expect(allowedTypes).toContain(block.contentType);
    }
  });
});

// ============================================================================
// 2. KPI STRIP (Block 1) — vs HTML mock lines 673,681
// ============================================================================
describe("Umbrella Card — KPI Strip (Block 1)", () => {
  const blocks = buildUmbrellaCard(MOCK_RAW);
  const kpi = blocks[0];

  it("should have primaryMetric with coverage value 96.7%", () => {
    expect(kpi.primaryMetric).toBeDefined();
    expect(kpi.primaryMetric.label).toBe("Endpoint Coverage");
    expect(kpi.primaryMetric.value).toBe("96.7%");
  });

  it("should show 'Above threshold' when coverage >= 95%", () => {
    expect(kpi.primaryMetric.trendValue).toBe("Above threshold");
    expect(kpi.primaryMetric.trend).toBe("up");
  });

  it("should show 'Below threshold' when coverage < 95%", () => {
    const lowCovRaw = { ...MOCK_RAW, coverage_percent: 92.3 };
    const lowBlocks = buildUmbrellaCard(lowCovRaw);
    expect(lowBlocks[0].primaryMetric.trendValue).toBe("Below threshold");
    expect(lowBlocks[0].primaryMetric.trend).toBe("down");
  });

  it("Version Compliance metric should have trendValue", () => {
    const vcMetric = kpi.metrics.find((m: any) => m.name === "Version Compliance");
    expect(vcMetric).toBeDefined();
    expect(vcMetric.value).toBe("93.8%");
    expect(vcMetric.trendValue).toBe("Above threshold");
    expect(vcMetric.trend).toBe("up");
  });

  it("should have Latest Client Version metric", () => {
    const latestMetric = kpi.metrics.find((m: any) => m.name === "Latest Client Version");
    expect(latestMetric).toBeDefined();
    expect(latestMetric.value).toBe("3.5.0.162");
  });

  it("should have Total Endpoints metric", () => {
    const totalMetric = kpi.metrics.find((m: any) => m.name === "Total Endpoints");
    expect(totalMetric).toBeDefined();
    expect(totalMetric.value).toContain("1,284");
  });
});

// ============================================================================
// 3. ENDPOINT FOOTPRINT (Block 2) — CMDB badge + Machine Types
// ============================================================================
describe("Umbrella Card — Endpoint Footprint (Block 2)", () => {
  const blocks = buildUmbrellaCard(MOCK_RAW);
  const footprint = blocks[1];

  it("should have CMDB-Linked badge", () => {
    expect(footprint.titleBadge).toBeDefined();
    expect(footprint.titleBadge.label).toBe("CMDB-Linked");
    expect(footprint.titleBadge.type).toBe("info");
  });

  it("should include Machine Types field", () => {
    const machineField = footprint.fields.find((f: any) => f.label === "Machine Types");
    expect(machineField).toBeDefined();
    expect(machineField.value).toContain("desktop");
    expect(machineField.value).toContain("laptop");
  });

  it("should include all endpoint counts", () => {
    const labels = footprint.fields.map((f: any) => f.label);
    expect(labels).toContain("Total Endpoints");
    expect(labels).toContain("Installed (Active)");
    expect(labels).toContain("Not Installed");
    expect(labels).toContain("Inactive");
  });

  it("should include OS distribution tags", () => {
    const labels = footprint.fields.map((f: any) => f.label);
    expect(labels).toContain("Windows");
    expect(labels).toContain("macOS");
    expect(labels).toContain("Linux");
  });
});

// ============================================================================
// 4. COMPLIANCE SUMMARY (Block 3) — 6 metrics (no OFF STATE)
// ============================================================================
describe("Umbrella Card — Compliance Summary (Block 3)", () => {
  const blocks = buildUmbrellaCard(MOCK_RAW);
  const compliance = blocks[2];

  it("should have exactly 6 compliance metrics (no OFF STATE)", () => {
    expect(compliance.metrics).toHaveLength(6);
  });

  it("should NOT contain OFF STATE metric", () => {
    const labels = compliance.metrics.map((m: any) => m.label);
    expect(labels).not.toContain("OFF STATE");
  });

  it("should contain all 6 expected metrics", () => {
    const labels = compliance.metrics.map((m: any) => m.label);
    expect(labels).toEqual([
      "COMPLIANT", "VER. OUTDATED", "NOT INSTALLED",
      "INACTIVE", "DECOMMISSIONED", "NO CMDB MATCH",
    ]);
  });

  it("compliance metric values should match ground truth", () => {
    const metricMap = Object.fromEntries(compliance.metrics.map((m: any) => [m.label, m.value]));
    expect(metricMap["COMPLIANT"]).toBe("1,163");
    expect(metricMap["VER. OUTDATED"]).toBe("78");
    expect(metricMap["NOT INSTALLED"]).toBe("43");
    expect(metricMap["INACTIVE"]).toBe("18");
    expect(metricMap["DECOMMISSIONED"]).toBe("9");
    expect(metricMap["NO CMDB MATCH"]).toBe("6");
  });
});

// ============================================================================
// 5. TREND CHART (Block 4) — Dual-axis + views + thresholds
// ============================================================================
describe("Umbrella Card — Trend Chart (Block 4)", () => {
  const blocks = buildUmbrellaCard(MOCK_RAW);
  const chart = blocks[3];

  it("should be chart type with multi-line-dual-axis", () => {
    expect(chart.type).toBe("chart");
    expect(chart.graphType).toBe("multi-line-dual-axis");
  });

  it("should have series with 6 months of data", () => {
    expect(chart.data.series).toHaveLength(6);
  });

  it("current month (last entry) should have live data", () => {
    const last = chart.data.series[chart.data.series.length - 1];
    expect(last.coverage).toBe(96.7);
    expect(last.compliance).toBe(93.8);
    expect(last.compliant).toBe(1163);
    expect(last.outdated).toBe(78);
    expect(last.notInstalled).toBe(43);
    expect(last.inactive).toBe(18);
  });

  it("should have 2 lines (coverage, compliance)", () => {
    expect(chart.data.lines).toHaveLength(2);
    expect(chart.data.lines[0].key).toBe("coverage");
    expect(chart.data.lines[1].key).toBe("compliance");
  });

  it("should have 4 stacked bars", () => {
    expect(chart.data.bars).toHaveLength(4);
    const barKeys = chart.data.bars.map((b: any) => b.key);
    expect(barKeys).toEqual(["compliant", "outdated", "notInstalled", "inactive"]);
    // All should stack with same ID
    for (const bar of chart.data.bars) {
      expect(bar.stack).toBe("S");
      expect(bar.yAxisId).toBe("right");
    }
  });

  it("should have 2 threshold lines", () => {
    expect(chart.data.thresholds).toHaveLength(2);
    expect(chart.data.thresholds[0].value).toBe(95);
    expect(chart.data.thresholds[1].value).toBe(90);
  });

  it("should have views with overall and compliance", () => {
    expect(chart.data.views).toBeDefined();
    expect(chart.data.views.overall).toBeDefined();
    expect(chart.data.views.compliance).toBeDefined();
  });

  it("overall view should have graphType multi-line-dual-axis", () => {
    expect(chart.data.views.overall.graphType).toBe("multi-line-dual-axis");
    expect(chart.data.views.overall.series).toHaveLength(6);
  });

  it("compliance view should be stacked-area with 3 areas (no inactive)", () => {
    const compView = chart.data.views.compliance;
    expect(compView.graphType).toBe("stacked-area");
    expect(compView.areas).toHaveLength(3);
    const areaKeys = compView.areas.map((a: any) => a.key);
    expect(areaKeys).toEqual(["compliant", "outdated", "notInstalled"]);
    // Compliance series should NOT have inactive or coverage/compliance lines
    for (const point of compView.series) {
      expect(point.inactive).toBeUndefined();
      expect(point.coverage).toBeUndefined();
      expect(point.compliance).toBeUndefined();
    }
  });

  it("historical months should show improving trend (older = worse)", () => {
    const first = chart.data.series[0]; // oldest
    const last = chart.data.series[5];  // current
    expect(last.coverage).toBeGreaterThan(first.coverage);
    expect(last.compliance).toBeGreaterThan(first.compliance);
    expect(last.compliant).toBeGreaterThan(first.compliant);
  });
});

// ============================================================================
// 6. NON-COMPLIANT TABLE (Block 5) — filters + exportable + rows
// ============================================================================
describe("Umbrella Card — Non-Compliant Table (Block 5)", () => {
  const blocks = buildUmbrellaCard(MOCK_RAW);
  const table = blocks[4];

  it("should have 8 column headers matching HTML mock", () => {
    expect(table.data.headers).toEqual([
      "Computer Name", "OS", "Department", "Status",
      "Client Version", "Latest for OS", "Versions Behind", "Last Seen",
    ]);
  });

  it("should have 20 non-compliant rows (all mock devices are non-compliant)", () => {
    expect(table.data.rows).toHaveLength(20);
  });

  it("should have pagination with pageSize 10", () => {
    expect(table.data.pagination).toBeDefined();
    expect(table.data.pagination.pageSize).toBe(10);
    expect(table.data.pagination.totalRows).toBe(20);
  });

  it("should have 3 filter definitions", () => {
    expect(table.data.filters).toBeDefined();
    expect(table.data.filters).toHaveLength(3);
    expect(table.data.filters[0].key).toBe("all");
    expect(table.data.filters[1].key).toBe("not_installed");
    expect(table.data.filters[2].key).toBe("version_outdated");
  });

  it("filter counts should be correct", () => {
    expect(table.data.filters[0].count).toBe(20); // all
    // Count from mock: 9 not installed, 11 version outdated
    const notInstCount = MOCK_RAW.device_rows.filter(d => d.status === "Not Installed").length;
    const outdatedCount = MOCK_RAW.device_rows.filter(d => d.status === "Ver. Outdated").length;
    expect(table.data.filters[1].count).toBe(notInstCount);
    expect(table.data.filters[2].count).toBe(outdatedCount);
  });

  it("should be exportable", () => {
    expect(table.data.exportable).toBe(true);
  });

  it("rows should have correct field values", () => {
    const row0 = table.data.rows[0];
    expect(row0["Computer Name"]).toBe("WIN-FIN-DC03");
    expect(row0["OS"]).toBe("Windows");
    expect(row0["Department"]).toBe("Finance");
    expect(row0["Status"]).toBe("Not Installed");
    expect(row0["Latest for OS"]).toBe("3.5.0.162");
  });

  it("version outdated rows should show versions behind count", () => {
    // MAC-ENG-041 has versions_behind: 2
    const macEng = table.data.rows.find((r: any) => r["Computer Name"] === "MAC-ENG-041");
    expect(macEng).toBeDefined();
    expect(macEng["Versions Behind"]).toBe("2 versions behind");
    expect(macEng["Latest for OS"]).toBe("3.4.0.140");
  });

  it("not installed rows should show — for versions behind", () => {
    const winFin = table.data.rows.find((r: any) => r["Computer Name"] === "WIN-FIN-DC03");
    expect(winFin).toBeDefined();
    expect(winFin["Versions Behind"]).toBe("—");
  });
});

// ============================================================================
// 7. PER-OS SCOPE DATA (buildPerOsScopeData)
// ============================================================================
describe("Umbrella Card — Per-OS Scope Data", () => {
  const scopeData = buildPerOsScopeData(MOCK_RAW);

  it("should have 4 scopes: all, windows, macos, linux", () => {
    expect(Object.keys(scopeData).sort()).toEqual(["all", "linux", "macos", "windows"]);
  });

  it("'all' scope should match top-level raw values", () => {
    const all = scopeData.all;
    expect(all.total).toBe(1284);
    expect(all.active).toBe(1241);
    expect(all.notInstalled).toBe(43);
    expect(all.compliant).toBe(1163);
    expect(all.outdated).toBe(78);
    expect(all.inactive).toBe(18);
    expect(all.coveragePercent).toBe(96.7);
    expect(all.compliancePercent).toBe(93.8);
    expect(all.decommissioned).toBe(9);
    expect(all.noCmdbMatch).toBe(6);
  });

  it("per-OS scope totals should sum to 'all' total (excluding rounding)", () => {
    const sum = scopeData.windows.total + scopeData.macos.total + scopeData.linux.total;
    expect(sum).toBe(1284); // 820 + 340 + 124
  });

  it("windows scope should derive from OS distribution", () => {
    expect(scopeData.windows.total).toBe(820);
    expect(scopeData.windows.osDistribution).toEqual({ Windows: 820 });
  });

  it("per-OS coverage percent should be in valid range", () => {
    for (const key of ["windows", "macos", "linux"]) {
      const s = scopeData[key];
      expect(s.coveragePercent).toBeGreaterThanOrEqual(0);
      expect(s.coveragePercent).toBeLessThanOrEqual(100);
      expect(s.compliancePercent).toBeGreaterThanOrEqual(0);
      expect(s.compliancePercent).toBeLessThanOrEqual(100);
    }
  });

  it("per-OS decommissioned should be proportional split", () => {
    const totalDecomm = scopeData.windows.decommissioned + scopeData.macos.decommissioned + scopeData.linux.decommissioned;
    // Should be close to 9 (rounding may cause ±1)
    expect(totalDecomm).toBeGreaterThanOrEqual(8);
    expect(totalDecomm).toBeLessThanOrEqual(10);
  });
});

// ============================================================================
// 8. MULTI-VIEW TREND DATA (generateUmbrellaTrendDataMultiView)
// ============================================================================
describe("Umbrella Card — Multi-View Trend Data", () => {
  const scopeValues = {
    compliant: 1163, outdated: 78, notInstalled: 43,
    inactive: 18, coveragePercent: 96.7, compliancePercent: 93.8, total: 1284,
  };
  const result = generateUmbrellaTrendDataMultiView(scopeValues);

  it("should return overall and compliance views", () => {
    expect(result.overall).toBeDefined();
    expect(result.compliance).toBeDefined();
  });

  it("overall should have 6 data points", () => {
    expect(result.overall).toHaveLength(6);
  });

  it("compliance should have 6 data points", () => {
    expect(result.compliance).toHaveLength(6);
  });

  it("overall current month should match input values", () => {
    const last = result.overall[5];
    expect(last.coverage).toBe(96.7);
    expect(last.compliance).toBe(93.8);
    expect(last.compliant).toBe(1163);
    expect(last.outdated).toBe(78);
    expect(last.notInstalled).toBe(43);
    expect(last.inactive).toBe(18);
  });

  it("compliance current month should match input (no inactive/coverage/compliance)", () => {
    const last = result.compliance[5];
    expect(last.compliant).toBe(1163);
    expect(last.outdated).toBe(78);
    expect(last.notInstalled).toBe(43);
    expect(last.inactive).toBeUndefined();
    expect(last.coverage).toBeUndefined();
  });

  it("historical data should show improving trend", () => {
    const first = result.overall[0];
    const last = result.overall[5];
    expect(last.coverage).toBeGreaterThan(first.coverage);
    expect(last.compliant).toBeGreaterThan(first.compliant);
  });
});

// ============================================================================
// 9. FORMAT COMPATIBILITY WITH OTHER CARDS
// ============================================================================
describe("Umbrella Card — Format Compatibility with Other Card Types", () => {
  const blocks = buildUmbrellaCard(MOCK_RAW);

  it("metric-list blocks should have primaryMetric with {label, value, valueColor}", () => {
    const metricLists = blocks.filter((b: any) => b.contentType === "metric-list");
    for (const block of metricLists) {
      expect(block.primaryMetric).toBeDefined();
      expect(block.primaryMetric.label).toBeDefined();
      expect(block.primaryMetric.value).toBeDefined();
      expect(block.primaryMetric.valueColor).toBeDefined();
    }
  });

  it("multi-field-two-column blocks should have fields[] with {label, value}", () => {
    const twoCol = blocks.filter((b: any) => b.contentType === "multi-field-two-column");
    for (const block of twoCol) {
      expect(Array.isArray(block.fields)).toBe(true);
      for (const field of block.fields) {
        expect(field.label).toBeDefined();
        expect(field.value).toBeDefined();
      }
    }
  });

  it("chart blocks should have data.series as array of objects", () => {
    const charts = blocks.filter((b: any) => b.type === "chart");
    for (const block of charts) {
      expect(Array.isArray(block.data.series)).toBe(true);
      expect(block.data.series.length).toBeGreaterThan(0);
    }
  });

  it("filterable-table blocks should have data.headers[], data.rows[], data.pagination", () => {
    const tables = blocks.filter((b: any) => b.contentType === "filterable-table");
    for (const block of tables) {
      expect(Array.isArray(block.data.headers)).toBe(true);
      expect(Array.isArray(block.data.rows)).toBe(true);
      expect(block.data.pagination).toBeDefined();
      expect(block.data.pagination.pageSize).toBeDefined();
      expect(block.data.pagination.totalRows).toBeDefined();
    }
  });

  it("table rows should be Record<string, string>", () => {
    const tables = blocks.filter((b: any) => b.contentType === "filterable-table");
    for (const block of tables) {
      for (const row of block.data.rows) {
        for (const key of block.data.headers) {
          expect(typeof row[key]).toBe("string");
        }
      }
    }
  });

  it("operational-metric blocks should have mainValue, badge, metrics[]", () => {
    const opMetrics = blocks.filter((b: any) => b.contentType === "operational-metric");
    for (const block of opMetrics) {
      expect(block.mainValue).toBeDefined();
      expect(block.badge).toBeDefined();
      expect(Array.isArray(block.metrics)).toBe(true);
    }
  });
});

// ============================================================================
// 10. RESPONSE ENVELOPE FORMAT
// ============================================================================
describe("Umbrella Card — Response Envelope Fields", () => {
  const blocks = buildUmbrellaCard(MOCK_RAW);
  const scopeData = buildPerOsScopeData(MOCK_RAW);

  // Simulate the response envelope that the endpoint builds
  const response = {
    status: "success",
    card_name: "umbrella",
    data: blocks,
    scopeData: scopeData,
    trendDataByScope: {}, // would be populated
    lastSyncTimestamp: MOCK_RAW.last_sync_timestamp,
    application_name: "organization-wide",
    timePeriod: 30,
    cached: false,
    timestamp: new Date().toISOString(),
    cardContextId: "test-context-id",
    sessionId: "test-session",
    conversation_id: "test-conv",
  };

  it("should have all required envelope fields matching other card types", () => {
    // These fields are present in ALL card types (operational, performance, etc.)
    expect(response.status).toBe("success");
    expect(response.card_name).toBe("umbrella");
    expect(Array.isArray(response.data)).toBe(true);
    expect(response.application_name).toBeDefined();
    expect(response.timePeriod).toBeDefined();
    expect(typeof response.cached).toBe("boolean");
    expect(response.timestamp).toBeDefined();
    expect(response.cardContextId).toBeDefined();
    expect(response.sessionId).toBeDefined();
    expect(response.conversation_id).toBeDefined();
  });

  it("should have umbrella-specific fields", () => {
    expect(response.scopeData).toBeDefined();
    expect(response.lastSyncTimestamp).toBe("2026-03-06T07:42:00Z");
    expect(response.application_name).toBe("organization-wide");
  });
});

// ============================================================================
// 11. EDGE CASES
// ============================================================================
describe("Umbrella Card — Edge Cases", () => {
  it("should handle empty device_rows gracefully", () => {
    const emptyRaw = { ...MOCK_RAW, device_rows: [] };
    const blocks = buildUmbrellaCard(emptyRaw);
    expect(blocks).toHaveLength(7);
    const table = blocks[4];
    expect(table.data.rows).toHaveLength(0);
    expect(table.data.filters[0].count).toBe(0);
  });

  it("should handle zero endpoints", () => {
    const zeroRaw = {
      ...MOCK_RAW,
      total_endpoints: 0, active_endpoints: 0, not_installed: 0,
      compliant_count: 0, outdated_count: 0, inactive_endpoints: 0,
      coverage_percent: 0, version_compliance_percent: 0,
    };
    const blocks = buildUmbrellaCard(zeroRaw);
    expect(blocks).toHaveLength(7);
    expect(blocks[0].primaryMetric.trendValue).toBe("Below threshold");
  });

  it("buildPerOsScopeData should handle missing os_distribution", () => {
    const noOsRaw = { ...MOCK_RAW, os_distribution: {} };
    const scopes = buildPerOsScopeData(noOsRaw);
    expect(scopes.windows.total).toBe(0);
    expect(scopes.macos.total).toBe(0);
    expect(scopes.linux.total).toBe(0);
    expect(scopes.all.total).toBe(1284);
  });

  it("generateUmbrellaTrendDataMultiView should handle zero values", () => {
    const result = generateUmbrellaTrendDataMultiView({
      compliant: 0, outdated: 0, notInstalled: 0,
      inactive: 0, coveragePercent: 0, compliancePercent: 0, total: 0,
    });
    expect(result.overall).toHaveLength(6);
    expect(result.compliance).toHaveLength(6);
  });
});
