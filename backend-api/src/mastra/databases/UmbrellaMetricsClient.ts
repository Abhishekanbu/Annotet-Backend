/**
 * UmbrellaMetricsClient - Direct DB queries for Umbrella DNS Security Dashboard
 *
 * Replaces 3 MCP tool calls (security_summary, deployment_coverage, top_threats)
 * with direct PostgreSQL queries against scheduler-ingested tables.
 *
 * Tables used (all in public schema):
 *   - umbrella_roaming_computers   (4,950+ devices)
 *   - umbrella_networks            (2 networks)
 *   - umbrella_destination_lists   (25 lists)
 *   - umbrella_policy_categories   (211 categories)
 *
 * Performance: 100-400ms total (5 parallel queries) vs 5-30s (3 MCP→API calls)
 */

import { PostgresBaseClient } from "./PostgresBaseClient";

// =============================================================================
// TYPE DEFINITIONS
// =============================================================================

// Maps DB enum (lowercase) → display name (title case) used by buildPerOsScopeData
const OS_DISPLAY_NAMES: Record<string, string> = {
  windows: "Windows",
  macos: "macOS",
  linux: "Linux",
  chromeos: "ChromeOS",
  android: "Android",
  ios: "iOS",
  unknown: "Unknown",
};

export interface UmbrellaScopeMetrics {
  total: number;
  active: number;
  inactive: number;
  notInstalled: number;
  windows: number;
  macos: number;
  linux: number;
  coveragePct: number;
  versionCompliancePct: number;
  latestVersion: string;
  compliant: number;
  outdated: number;
  decommissioned: number;
  noData: number;
  swgProtected: number;
  swgCoveragePct: number;
}

export interface NonCompliantDevice {
  name: string;
  os: string;
  department: string;
  status: string;
  client_version: string;
  latest_for_os: string;
  last_sync: string;
  os_version_name: string;
  swg_status: string;
  days_since_sync: number;
}

export interface BlockListData {
  name: string;
  access: string;
  destination_count: number;
  domain_count: number;
  url_count: number;
  ip_count: number;
  is_global: boolean;
  list_type: string;
}

export interface SecurityCategoryData {
  name: string;
  id: number;
  category_type: string;
  description: string;
}

export interface UmbrellaMetricsResult {
  // Endpoint & security summary
  total_endpoints: number;
  active_endpoints: number;
  inactive_endpoints: number;
  not_installed: number;
  coverage_percent: number;
  version_compliance_percent: number;
  latest_client_version: string;
  os_distribution: Record<string, number>;
  status_distribution: Record<string, number>;
  version_distribution: Record<string, number>;
  off_count: number;
  off_percent: number;

  // Endpoint classification (Consider vs N/A)
  // "Consider"  = devices evaluated for compliance (Encrypted + Off + Open + Unknown)
  // "N/A"       = excluded from compliance (Transparent + Disabled + Uninstalled)
  // "Protected"  = actively securing (Encrypted + Transparent + Open)
  // "Not Protecting" = installed but off (Off + Disabled)
  consider_count: number;
  na_count: number;
  protected_count: number;       // Encrypted + Transparent + Open
  not_protecting_count: number;  // Off + Disabled

  // Compliance breakdown
  compliant_count: number;
  outdated_count: number;

  // Security posture
  swg_coverage_percent: number;
  swg_protected_endpoints: number;
  protected_networks: number;
  dns_block_lists: number;
  blocked_domains_total: number;
  security_categories_count: number;

  // CMDB compliance (from umbrella_compliance_summary)
  total_cmdb_workstations: number;
  decommissioned_count: number;
  no_cmdb_match_count: number;
  stale_count: number;
  cmdb_coverage_pct: number;
  cmdb_compliance_pct: number;
  compliance_trend: Array<{
    month: string;
    coverage_pct: number;
    compliance_pct: number;
    compliant: number;
    outdated: number;
    not_installed: number;
    inactive: number;
    decommissioned: number;
  }>;

  // Per-OS latest client version (e.g. {"Windows": "5.1.12.146", "macOS": "5.1.15.287"})
  latest_version_per_os: Record<string, string>;
  // Enriched: OS version distribution (granular Win11/Win10/macOS breakdown)
  os_version_distribution: Record<string, number>;
  // Enriched: SWG breakdown (protected/off/na)
  swg_distribution: { protected: number; off: number; na: number };
  // Enriched: Staleness buckets
  staleness_distribution: { last_24h: number; last_7d: number; stale_7_30d: number; stale_over_30d: number };
  // Enriched: Protection drift (devices that went Encrypted→Off)
  protection_lost_count: number;
  // Enriched: Content + policy categories
  content_categories_count: number;
  // Enriched: Allow lists
  allow_lists_count: number;
  allow_domains_total: number;
  // Enriched: All destination lists and categories
  all_destination_lists: BlockListData[];
  all_categories: SecurityCategoryData[];
  // Enriched: Sync health
  last_sync_run: { started_at: string; status: string; duration_ms: number; devices_fetched: number } | null;

  // Threat landscape
  malicious_count: number;
  uncategorized_count: number;
  high_dga_domains: number;
  critical_categories_count: number;
  critical_categories_list: string[];
  threat_rows: any[];
  threat_summary: Record<string, any>;

  // Bug 5 fix: aliases for UmbrellaAnalysisService compatibility
  malicious_domains: number;
  uncategorized_domains: number;

  // Device details (non-compliant table)
  device_rows: NonCompliantDevice[];

  // Timestamps & status
  last_sync_timestamp: string;
  security_status: { status: string; explanation: string; metric_name: string };
  deployment_status: { status: string; explanation: string; metric_name: string };
  threat_status: { status: string; explanation: string; metric_name: string };

  error?: string;
}

// =============================================================================
// CLIENT CLASS
// =============================================================================

export class UmbrellaMetricsClient extends PostgresBaseClient {
  constructor() {
    super({
      host: process.env.DATA_DB_HOST || process.env.DB_HOST,
      port: Number(process.env.DATA_DB_PORT || process.env.DB_PORT),
      user: process.env.DATA_DB_USER || process.env.DB_USER,
      password: process.env.DATA_DB_PASSWORD || process.env.DB_PASSWORD,
      database: process.env.DATA_DB_NAME || process.env.DB_NAME,
    });
  }

  /**
   * Fetch all Umbrella metrics with 5 parallel queries.
   * Returns the same shape that getUmbrellaMetrics(toolsMap) previously returned.
   */
  async getUmbrellaMetrics(): Promise<UmbrellaMetricsResult> {
    console.log(`[UmbrellaMetricsClient] Fetching metrics from PostgreSQL...`);
    const t0 = Date.now();

    try {
      const [
        summaryRow,
        osDistRows,
        osVersionRows,
        verDistRows,
        deviceRows,
        blockListRows,
        categoryRows,
        syncHealth,
        complianceSummary,
        complianceTrend,
        latestVersionPerOs,
        cmdbClassification,
        versionDistTable,
      ] = await Promise.all([
        this.getSummaryData(),
        this.getOsDistribution(),
        this.getOsVersionDistribution(),
        this.getVersionDistribution(),
        this.getDeviceDetails(),
        this.getBlockListSummary(),
        this.getSecurityCategories(),
        this.getSyncHealth(),
        this.getComplianceSummary(),
        this.getComplianceTrend(),
        this.getLatestVersionPerOs(),
        this.getCmdbClassification(),
        this.getVersionDistributionTable(),
      ]);

      const elapsed = Date.now() - t0;
      console.log(`[UmbrellaMetricsClient] All queries completed in ${elapsed}ms`);

      // Summary data
      const total_endpoints = summaryRow.total_endpoints;
      const active_endpoints = summaryRow.active_endpoints;
      const inactive_endpoints = summaryRow.inactive_endpoints;
      const coverage_percent = summaryRow.coverage_pct;
      const version_compliance_percent = summaryRow.version_compliance_pct;
      const latest_client_version = summaryRow.latest_version || "Unknown";
      const swg_protected_endpoints = summaryRow.swg_protected;
      const swg_coverage_percent = summaryRow.swg_coverage_pct;
      const protected_networks = summaryRow.protected_networks;

      const status_distribution: Record<string, number> = {
        Encrypted: summaryRow.status_encrypted,
        Off: summaryRow.status_off,
        Transparent: summaryRow.status_transparent,
        Open: summaryRow.status_open,
        Disabled: summaryRow.status_disabled,
        Uninstalled: summaryRow.status_uninstalled,
        Other: Math.max(0, total_endpoints - summaryRow.status_encrypted - summaryRow.status_off - summaryRow.status_transparent - summaryRow.status_open - summaryRow.status_disabled - summaryRow.status_uninstalled),
      };

      const off_count = summaryRow.status_off;
      const off_percent = total_endpoints > 0 ? Math.round((off_count / total_endpoints) * 1000) / 10 : 0;
      const not_installed = total_endpoints - active_endpoints;

      // Endpoint classification: Consider vs N/A
      // Consider = Encrypted + Off + Open + Other/Unknown (evaluated for compliance)
      // N/A      = Transparent + Disabled + Uninstalled (excluded from compliance)
      const na_count = summaryRow.status_transparent + summaryRow.status_disabled + summaryRow.status_uninstalled;
      const consider_count = total_endpoints - na_count;
      // Protected = actively securing DNS traffic
      const protected_count = summaryRow.status_encrypted + summaryRow.status_transparent + summaryRow.status_open;
      // Not protecting = client installed but not securing
      const not_protecting_count = summaryRow.status_off + summaryRow.status_disabled;

      // Compliance
      const compliant_count = summaryRow.on_latest;
      const outdated_count = active_endpoints > 0
        ? active_endpoints - Math.min(compliant_count, active_endpoints)
        : 0;

      // OS distribution — map DB enum (lowercase) to display names (Bug 1 fix)
      const os_distribution: Record<string, number> = {};
      for (const row of osDistRows) {
        const displayName = OS_DISPLAY_NAMES[row.os_name] || row.os_name;
        os_distribution[displayName] = row.cnt;
      }

      // Version distribution
      const version_distribution: Record<string, number> = {};
      for (const row of verDistRows) {
        version_distribution[row.ver] = row.cnt;
      }

      // Block lists — compute totals from full list (all 25)
      const blockLists = blockListRows.filter(l => l.list_type === "block");
      const allowLists = blockListRows.filter(l => l.list_type === "allow");
      const dns_block_lists = blockLists.length;
      const blocked_domains_total = blockLists.reduce((sum, bl) => sum + bl.destination_count, 0);
      const allow_lists_count = allowLists.length;
      const allow_domains_total = allowLists.reduce((sum, bl) => sum + bl.destination_count, 0);

      // Categories — separate by type (all 211)
      const CRITICAL_CATEGORIES = new Set([
        "Malware", "Command and Control", "Phishing", "Cryptomining",
        "Potentially Harmful", "Dynamic DNS", "Newly Seen Domains",
      ]);
      const critical_categories_list: string[] = [];
      const securityCats = categoryRows.filter(c => c.category_type === "security");
      const contentCats = categoryRows.filter(c => c.category_type === "content");
      let security_categories_count = securityCats.length;
      const content_categories_count = contentCats.length;
      for (const cat of securityCats) {
        if (CRITICAL_CATEGORIES.has(cat.name)) {
          critical_categories_list.push(cat.name);
        }
      }

      // OS version distribution (granular)
      const os_version_distribution: Record<string, number> = {};
      for (const row of osVersionRows) {
        os_version_distribution[row.os_version_name] = row.cnt;
      }

      // SWG distribution
      const swg_distribution = {
        protected: summaryRow.swg_protected,
        off: summaryRow.swg_off,
        na: summaryRow.swg_na,
      };

      // Staleness distribution
      const synced_in_7d = summaryRow.synced_24h + (total_endpoints - summaryRow.synced_24h - summaryRow.synced_7_30d - summaryRow.stale_over_30d);
      const staleness_distribution = {
        last_24h: summaryRow.synced_24h,
        last_7d: synced_in_7d,
        stale_7_30d: summaryRow.synced_7_30d,
        stale_over_30d: summaryRow.stale_over_30d,
      };

      // Build block list table rows (for threat_rows) — include type + filters
      const threat_rows = blockListRows.map(bl => ({
        list_name: bl.name,
        list_type: bl.list_type,
        destination_count: bl.destination_count,
        domain_count: bl.domain_count,
        url_count: bl.url_count,
        ip_count: bl.ip_count,
        is_global: bl.is_global ? "Yes" : "No",
      }));

      const threat_summary = {
        total_blocked_domains: blocked_domains_total,
        total_block_lists: dns_block_lists,
        total_allow_lists: allow_lists_count,
        total_allowed_domains: allow_domains_total,
        total_destination_lists: blockListRows.length,
        critical_categories: critical_categories_list,
        security_categories_count,
        content_categories_count,
        total_categories: categoryRows.length,
        block_lists: blockLists.slice(0, 5).map(bl =>
          `${bl.name}: ${bl.destination_count} destinations`
        ).join(", "),
      };

      // === STATUS COLOR LOGIC ===

      // Security status
      const off_pct = total_endpoints > 0 ? (off_count / total_endpoints) * 100 : 0;
      let security_color: string;
      let security_explanation: string;
      if (coverage_percent < 95.0 || swg_coverage_percent < 80.0 || off_pct > 10) {
        security_color = "Red";
        security_explanation = `Protection gaps: ${coverage_percent.toFixed(1)}% coverage (target 95%), SWG ${swg_coverage_percent.toFixed(1)}% (${swg_distribution.protected} protected, ${swg_distribution.off} off, ${swg_distribution.na} N/A). ${off_count} devices in Off state (${off_pct.toFixed(1)}%).`;
        if (summaryRow.protection_lost_count > 0) {
          security_explanation += ` ${summaryRow.protection_lost_count} devices show protection drift (Encrypted→Off).`;
        }
        if (summaryRow.stale_over_30d > 0) {
          security_explanation += ` ${summaryRow.stale_over_30d} devices stale >30 days.`;
        }
      } else if (coverage_percent < 98.0 || swg_coverage_percent < 90.0 || off_pct > 5) {
        security_color = "Yellow";
        security_explanation = `Minor gaps: ${coverage_percent.toFixed(1)}% coverage, SWG ${swg_coverage_percent.toFixed(1)}% (${swg_distribution.protected} protected, ${swg_distribution.off} off). ${off_count} devices need attention.`;
        if (summaryRow.stale_over_30d > 0) {
          security_explanation += ` ${summaryRow.stale_over_30d} devices stale >30 days — investigate.`;
        }
      } else {
        security_color = "Green";
        security_explanation = `Strong posture: ${coverage_percent.toFixed(1)}% coverage, SWG ${swg_coverage_percent.toFixed(1)}% (${swg_distribution.protected} protected). ${protected_networks} networks, ${blocked_domains_total} domains blocked.`;
      }

      // Deployment status
      let deployment_color: string;
      let deployment_explanation: string;
      if (coverage_percent < 95.0 || version_compliance_percent < 87.0) {
        deployment_color = "Red";
        deployment_explanation = `Critical gaps: ${coverage_percent.toFixed(1)}% coverage (${active_endpoints}/${total_endpoints} active), ${version_compliance_percent.toFixed(1)}% version compliance (${compliant_count} on ${latest_client_version}). Fleet: ${summaryRow.os_win11} Win11, ${summaryRow.os_win10} Win10, ${total_endpoints - summaryRow.os_win11 - summaryRow.os_win10} macOS/other.`;
        if (summaryRow.stale_over_30d > 0) {
          deployment_explanation += ` ${summaryRow.stale_over_30d} devices stale >30 days.`;
        }
      } else if (version_compliance_percent < 90.0) {
        deployment_color = "Yellow";
        deployment_explanation = `Coverage OK (${coverage_percent.toFixed(1)}%) but version compliance low (${version_compliance_percent.toFixed(1)}%). ${total_endpoints - compliant_count} devices need updates to ${latest_client_version}.`;
      } else {
        deployment_color = "Green";
        deployment_explanation = `Healthy: ${coverage_percent.toFixed(1)}% coverage, ${version_compliance_percent.toFixed(1)}% compliance across ${total_endpoints} endpoints. ${summaryRow.synced_24h} synced within 24h.`;
      }

      // Threat status
      let threat_color: string;
      let threat_explanation: string;
      if (critical_categories_list.length > 5) {
        threat_color = "Red";
        threat_explanation = `${critical_categories_list.length} critical categories active (${critical_categories_list.slice(0, 4).join(", ")}...). ${blocked_domains_total} domains blocked across ${dns_block_lists} block lists. ${blockListRows.length} total destination lists (${dns_block_lists} block, ${allow_lists_count} allow). ${categoryRows.length} categories (${security_categories_count} security, ${content_categories_count} content).`;
      } else if (critical_categories_list.length >= 1) {
        threat_color = "Yellow";
        threat_explanation = `${critical_categories_list.length} critical categories: ${critical_categories_list.join(", ")}. ${blocked_domains_total} domains in ${dns_block_lists} block lists, ${allow_domains_total} in ${allow_lists_count} allow lists. Review periodically.`;
      } else {
        threat_color = "Green";
        threat_explanation = `DNS posture healthy: ${blocked_domains_total} domains blocked, no critical threat categories. ${blockListRows.length} destination lists configured.`;
      }

      return {
        total_endpoints,
        active_endpoints,
        inactive_endpoints,
        not_installed,
        coverage_percent,
        version_compliance_percent,
        latest_client_version,
        os_distribution,
        status_distribution,
        version_distribution,
        off_count,
        off_percent,
        consider_count,
        na_count,
        protected_count,
        not_protecting_count,
        compliant_count,
        outdated_count,
        // CMDB compliance data (from umbrella_compliance_summary)
        cmdb_compliant: complianceSummary?.count_compliant || 0,
        cmdb_outdated: complianceSummary?.count_version_outdated || 0,
        cmdb_not_installed: complianceSummary?.count_not_deployed || 0,
        kiosk_excluded: complianceSummary?.total_kiosk_excluded || 0,
        total_cmdb_workstations: complianceSummary?.total_cmdb_workstations || 0,
        decommissioned_count: cmdbClassification?.count_decommissioned || complianceSummary?.count_decommissioned || summaryRow.decommissioned_count || 0,
        no_cmdb_match_count: cmdbClassification?.count_cmdb_mismatch || Math.max(0, total_endpoints - ((complianceSummary?.total_cmdb_workstations || 0) - (complianceSummary?.count_not_deployed || 0))),
        stale_count: complianceSummary?.count_stale || 0,
        cmdb_classification: cmdbClassification || { count_off: 0, count_decommissioned: 0, count_cmdb_mismatch: 0 },
        cmdb_coverage_pct: complianceSummary?.coverage_pct || 0,
        cmdb_compliance_pct: complianceSummary?.version_compliance_pct || 0,
        compliance_trend: complianceTrend || [],
        latest_version_per_os: latestVersionPerOs || {},
        // Enriched data
        os_version_distribution,
        swg_distribution,
        staleness_distribution,
        protection_lost_count: summaryRow.protection_lost_count,
        content_categories_count,
        allow_lists_count,
        allow_domains_total,
        all_destination_lists: blockListRows,
        all_categories: categoryRows,
        last_sync_run: syncHealth,
        // Original fields
        swg_coverage_percent,
        swg_protected_endpoints,
        protected_networks,
        dns_block_lists,
        blocked_domains_total,
        security_categories_count,
        malicious_count: 0,
        uncategorized_count: 0,
        high_dga_domains: 0,
        // Bug 5 fix: aliases for UmbrellaAnalysisService (expects malicious_domains/uncategorized_domains)
        malicious_domains: 0,
        uncategorized_domains: 0,
        critical_categories_count: critical_categories_list.length,
        critical_categories_list,
        threat_rows,
        threat_summary,
        device_rows: deviceRows,
        version_distribution_table: versionDistTable,
        last_sync_timestamp: summaryRow.last_sync_ts || new Date().toISOString(),
        security_status: { status: security_color, explanation: security_explanation, metric_name: "DNS Security Posture" },
        deployment_status: { status: deployment_color, explanation: deployment_explanation, metric_name: "Endpoint Coverage & Compliance" },
        threat_status: { status: threat_color, explanation: threat_explanation, metric_name: "DNS Threat Activity" },
      };
    } catch (err: any) {
      console.error(`[UmbrellaMetricsClient] Error:`, err);
      return {
        total_endpoints: 0, active_endpoints: 0, inactive_endpoints: 0, not_installed: 0,
        coverage_percent: 0, version_compliance_percent: 0, latest_client_version: "Unknown",
        os_distribution: {}, status_distribution: {}, version_distribution: {},
        off_count: 0, off_percent: 0,
        consider_count: 0, na_count: 0, protected_count: 0, not_protecting_count: 0,
        compliant_count: 0, outdated_count: 0,
        cmdb_not_installed: 0, kiosk_excluded: 0,
        total_cmdb_workstations: 0, decommissioned_count: 0, no_cmdb_match_count: 0,
        stale_count: 0, cmdb_coverage_pct: 0, cmdb_compliance_pct: 0, compliance_trend: [],
        latest_version_per_os: {},
        os_version_distribution: {}, swg_distribution: { protected: 0, off: 0, na: 0 },
        staleness_distribution: { last_24h: 0, last_7d: 0, stale_7_30d: 0, stale_over_30d: 0 },
        protection_lost_count: 0, content_categories_count: 0,
        allow_lists_count: 0, allow_domains_total: 0,
        all_destination_lists: [], all_categories: [], last_sync_run: null,
        swg_coverage_percent: 0, swg_protected_endpoints: 0, protected_networks: 0,
        dns_block_lists: 0, blocked_domains_total: 0, security_categories_count: 0,
        malicious_count: 0, uncategorized_count: 0, high_dga_domains: 0,
        malicious_domains: 0, uncategorized_domains: 0,
        critical_categories_count: 0, critical_categories_list: [],
        threat_rows: [], threat_summary: {}, device_rows: [],
        last_sync_timestamp: new Date().toISOString(),
        security_status: { status: "Red", explanation: "Failed to fetch data", metric_name: "DNS Security Posture" },
        deployment_status: { status: "Red", explanation: "Failed to fetch data", metric_name: "Endpoint Coverage & Compliance" },
        threat_status: { status: "Red", explanation: "Failed to fetch data", metric_name: "DNS Threat Activity" },
        error: err.message,
      };
    }
  }

  // =========================================================================
  // PRIVATE QUERY METHODS
  // =========================================================================

  private async getSummaryData() {
    // Per-OS version compliance: join each device against the latest version
    // for its OS type from umbrella_agent_versions. Falls back to a global
    // highest-version CTE when the agent_versions table is empty.
    const sql = `
      WITH per_os_latest AS (
          SELECT os_type::text as os, version as latest_version
          FROM umbrella_agent_versions
          WHERE is_latest = TRUE
      ),
      per_os_previous AS (
          SELECT os_type::text as os, version as prev_version
          FROM umbrella_agent_versions
          WHERE is_latest = FALSE
      ),
      global_latest AS (
          SELECT agent_version as latest_version
          FROM umbrella_roaming_computers
          WHERE agent_version IS NOT NULL AND agent_version != ''
          GROUP BY agent_version
          ORDER BY string_to_array(
              regexp_replace(agent_version, '[^0-9.]', '', 'g'), '.'
          )::int[] DESC NULLS LAST
          LIMIT 1
      )
      SELECT
          COUNT(*) as total_endpoints,
          COUNT(*) FILTER (WHERE r.is_active = true) as active_endpoints,
          COUNT(*) FILTER (WHERE r.is_active = false) as inactive_endpoints,
          ROUND(100.0 * COUNT(*) FILTER (WHERE r.is_active = true) / NULLIF(COUNT(*), 0), 2) as coverage_pct,
          COUNT(*) FILTER (WHERE r.agent_version = COALESCE(pol.latest_version, gl.latest_version)
                              OR r.agent_version = COALESCE(pop.prev_version, '')) as on_latest,
          ROUND(100.0 * COUNT(*) FILTER (WHERE r.agent_version = COALESCE(pol.latest_version, gl.latest_version)
                              OR r.agent_version = COALESCE(pop.prev_version, '')) / NULLIF(COUNT(*), 0), 2) as version_compliance_pct,
          COUNT(*) FILTER (
              WHERE r.raw_payload->>'swgStatus' IN ('Protected', 'protected', 'on', 'enabled')
          ) as swg_protected,
          ROUND(100.0 * COUNT(*) FILTER (
              WHERE r.raw_payload->>'swgStatus' IN ('Protected', 'protected', 'on', 'enabled')
          ) / NULLIF(COUNT(*), 0), 2) as swg_coverage_pct,
          COUNT(*) FILTER (WHERE r.status::text = 'encrypted' OR r.raw_payload->>'status' = 'Encrypted') as status_encrypted,
          COUNT(*) FILTER (WHERE r.status::text = 'off' OR r.raw_payload->>'status' = 'Off') as status_off,
          COUNT(*) FILTER (WHERE r.status::text = 'transparent' OR r.raw_payload->>'status' = 'Transparent') as status_transparent,
          COUNT(*) FILTER (WHERE r.status::text = 'open' OR r.raw_payload->>'status' = 'Open') as status_open,
          COUNT(*) FILTER (WHERE r.status::text = 'disabled') as status_disabled,
          COUNT(*) FILTER (WHERE r.status::text = 'uninstalled') as status_uninstalled,
          COUNT(*) FILTER (WHERE r.is_decommissioned = true) as decommissioned_count,
          -- Enriched: SWG breakdown
          COUNT(*) FILTER (WHERE raw_payload->>'swgStatus' = 'Off') as swg_off,
          COUNT(*) FILTER (WHERE raw_payload->>'swgStatus' NOT IN ('Protected', 'protected', 'on', 'enabled', 'Off') OR raw_payload->>'swgStatus' IS NULL) as swg_na,
          -- Enriched: Staleness buckets
          COUNT(*) FILTER (WHERE r.last_sync >= NOW() - INTERVAL '24 hours') as synced_24h,
          COUNT(*) FILTER (WHERE r.last_sync < NOW() - INTERVAL '7 days' AND r.last_sync >= NOW() - INTERVAL '30 days') as synced_7_30d,
          COUNT(*) FILTER (WHERE r.last_sync < NOW() - INTERVAL '30 days') as stale_over_30d,
          -- Enriched: Protection drift (Encrypted→Off)
          COUNT(*) FILTER (
              WHERE raw_payload->>'lastSyncStatus' = 'Encrypted'
              AND raw_payload->>'status' != 'Encrypted'
          ) as protection_lost_count,
          -- Enriched: OS version breakdown
          COUNT(*) FILTER (WHERE raw_payload->>'osVersionName' LIKE 'Windows 11%%') as os_win11,
          COUNT(*) FILTER (WHERE raw_payload->>'osVersionName' LIKE 'Windows 10%%') as os_win10,
          COALESCE((SELECT latest_version FROM per_os_latest WHERE os = 'windows'), gl.latest_version) as latest_version,
          (SELECT COUNT(*) FROM umbrella_networks) as protected_networks,
          MAX(r.last_sync)::text as last_sync_ts
      FROM umbrella_roaming_computers r
      LEFT JOIN per_os_latest pol ON pol.os = r.os_type::text
      LEFT JOIN per_os_previous pop ON pop.os = r.os_type::text
      CROSS JOIN global_latest gl
      GROUP BY gl.latest_version;
    `;

    const { rows } = await this.safeQuery<any>(sql);
    if (!rows.length) {
      return {
        total_endpoints: 0, active_endpoints: 0, inactive_endpoints: 0,
        coverage_pct: 0, on_latest: 0, version_compliance_pct: 0,
        swg_protected: 0, swg_coverage_pct: 0,
        status_encrypted: 0, status_off: 0, status_transparent: 0, status_open: 0,
        status_disabled: 0, status_uninstalled: 0, decommissioned_count: 0,
        swg_off: 0, swg_na: 0, synced_24h: 0, synced_7_30d: 0, stale_over_30d: 0,
        protection_lost_count: 0, os_win11: 0, os_win10: 0,
        latest_version: "unknown", protected_networks: 0, last_sync_ts: null,
      };
    }

    const r = rows[0];
    return {
      total_endpoints: Number(r.total_endpoints) || 0,
      active_endpoints: Number(r.active_endpoints) || 0,
      inactive_endpoints: Number(r.inactive_endpoints) || 0,
      coverage_pct: Number(r.coverage_pct) || 0,
      on_latest: Number(r.on_latest) || 0,
      version_compliance_pct: Number(r.version_compliance_pct) || 0,
      swg_protected: Number(r.swg_protected) || 0,
      swg_coverage_pct: Number(r.swg_coverage_pct) || 0,
      status_encrypted: Number(r.status_encrypted) || 0,
      status_off: Number(r.status_off) || 0,
      status_transparent: Number(r.status_transparent) || 0,
      status_open: Number(r.status_open) || 0,
      status_disabled: Number(r.status_disabled) || 0,
      status_uninstalled: Number(r.status_uninstalled) || 0,
      decommissioned_count: Number(r.decommissioned_count) || 0,
      swg_off: Number(r.swg_off) || 0,
      swg_na: Number(r.swg_na) || 0,
      synced_24h: Number(r.synced_24h) || 0,
      synced_7_30d: Number(r.synced_7_30d) || 0,
      stale_over_30d: Number(r.stale_over_30d) || 0,
      protection_lost_count: Number(r.protection_lost_count) || 0,
      os_win11: Number(r.os_win11) || 0,
      os_win10: Number(r.os_win10) || 0,
      latest_version: r.latest_version || "unknown",
      protected_networks: Number(r.protected_networks) || 0,
      last_sync_ts: r.last_sync_ts || null,
    };
  }

  private async getOsDistribution(): Promise<Array<{ os_name: string; cnt: number }>> {
    const sql = `
      SELECT os_type::text as os_name, COUNT(*)::int as cnt
      FROM umbrella_roaming_computers
      WHERE os_type IS NOT NULL
      GROUP BY os_type
      ORDER BY cnt DESC
      LIMIT 5;
    `;
    const { rows } = await this.safeQuery<{ os_name: string; cnt: number }>(sql);
    // Bug 1 fix: map DB enum (lowercase) → display names for buildPerOsScopeData
    return rows.map(r => ({
      os_name: OS_DISPLAY_NAMES[r.os_name] || r.os_name,
      cnt: Number(r.cnt),
    }));
  }

  private async getVersionDistribution(): Promise<Array<{ ver: string; cnt: number }>> {
    const sql = `
      SELECT agent_version as ver, COUNT(*)::int as cnt
      FROM umbrella_roaming_computers
      WHERE agent_version IS NOT NULL AND agent_version != ''
      GROUP BY agent_version
      ORDER BY cnt DESC
      LIMIT 3;
    `;
    const { rows } = await this.safeQuery<{ ver: string; cnt: number }>(sql);
    return rows.map(r => ({ ver: r.ver, cnt: Number(r.cnt) }));
  }

  private async getDeviceDetails(): Promise<NonCompliantDevice[]> {
    // Per-OS version comparison: a Windows device is outdated only if it's
    // behind the latest Windows version, not the latest macOS version.
    const sql = `
      WITH per_os_latest AS (
          SELECT os_type::text as os, version as latest_version
          FROM umbrella_agent_versions
          WHERE is_latest = TRUE
      ),
      ver_ranks AS (
          SELECT DISTINCT version,
              ROW_NUMBER() OVER (ORDER BY
                  split_part(version,'.',1)::int DESC,
                  split_part(version,'.',2)::int DESC,
                  split_part(version,'.',3)::int DESC
              ) AS rank
          FROM (
              SELECT DISTINCT agent_version AS version
              FROM umbrella_roaming_computers
              WHERE agent_version IS NOT NULL AND agent_version != '' AND is_active = TRUE
          ) v
      ),
      global_latest AS (
          SELECT version as latest_version FROM ver_ranks WHERE rank = 1
      )
      SELECT
          COALESCE(LEFT(r.name, 50), 'Unknown') as name,
          CASE r.os_type::text
            WHEN 'windows' THEN 'Windows'
            WHEN 'macos' THEN 'macOS'
            WHEN 'linux' THEN 'Linux'
            WHEN 'chromeos' THEN 'ChromeOS'
            ELSE COALESCE(r.os_type::text, 'Unknown')
          END as os,
          COALESCE(ci.department, '') as department,
          CASE
            WHEN r.is_decommissioned = true THEN 'decommissioned'
            WHEN r.is_active = false THEN 'inactive'
            WHEN COALESCE(vr.rank, 99) > 2 THEN 'version_outdated'
            ELSE 'unknown'
          END as status,
          COALESCE(r.agent_version, '--') as client_version,
          COALESCE(pol.latest_version, gl.latest_version, '--') as latest_for_os,
          COALESCE(TO_CHAR(r.last_sync, 'YYYY-MM-DD"T"HH24:MI:SS'), '—') as last_sync,
          COALESCE(r.raw_payload->>'osVersionName', 'Unknown') as os_version_name,
          COALESCE(r.raw_payload->>'swgStatus', 'Unknown') as swg_status,
          COALESCE(EXTRACT(DAY FROM (NOW() - r.last_sync))::int, -1) as days_since_sync
      FROM umbrella_roaming_computers r
      LEFT JOIN per_os_latest pol ON pol.os = r.os_type::text
      LEFT JOIN ver_ranks vr ON vr.version = r.agent_version
      CROSS JOIN global_latest gl
      LEFT JOIN cmdb_workstations ci ON LOWER(ci.computer_name) = LOWER(r.name)
      WHERE COALESCE(vr.rank, 99) > 2
         OR r.is_active = false
         OR r.is_decommissioned = true
      UNION ALL
      SELECT
          LEFT(cid.computer_name, 50) as name,
          CASE cid.os_type
            WHEN 'windows' THEN 'Windows'
            WHEN 'macos' THEN 'macOS'
            WHEN 'linux' THEN 'Linux'
            ELSE COALESCE(cid.os_type, 'Unknown')
          END as os,
          COALESCE(cid.department, '') as department,
          'not_installed' as status,
          '--' as client_version,
          COALESCE(pol2.latest_version, gl.latest_version, '--') as latest_for_os,
          '—' as last_sync,
          '' as os_version_name,
          'N/A' as swg_status,
          -1 as days_since_sync
      FROM (
          SELECT DISTINCT ON (LOWER(computer_name))
              computer_name, os_type, department
          FROM cmdb_workstations
          WHERE is_active = TRUE AND is_kiosk = FALSE
          ORDER BY LOWER(computer_name),
              CASE asset_class WHEN 'Computer' THEN 1 WHEN 'Endpoint Compliance' THEN 2 ELSE 3 END,
              snow_updated_on DESC NULLS LAST
      ) cid
      LEFT JOIN umbrella_roaming_computers u
          ON LOWER(u.host_name) = LOWER(cid.computer_name)
          OR LOWER(u.name) = LOWER(cid.computer_name)
      LEFT JOIN per_os_latest pol2 ON pol2.os = cid.os_type
      CROSS JOIN global_latest gl
      WHERE u.id IS NULL
      UNION ALL
      SELECT
          COALESCE(LEFT(r3.name, 50), 'Unknown') as name,
          CASE r3.os_type::text
            WHEN 'windows' THEN 'Windows'
            WHEN 'macos' THEN 'macOS'
            WHEN 'linux' THEN 'Linux'
            WHEN 'chromeos' THEN 'ChromeOS'
            ELSE COALESCE(r3.os_type::text, 'Unknown')
          END as os,
          '' as department,
          'no_cmdb_match' as status,
          COALESCE(r3.agent_version, '--') as client_version,
          COALESCE(pol3.latest_version, gl.latest_version, '--') as latest_for_os,
          COALESCE(TO_CHAR(r3.last_sync, 'YYYY-MM-DD"T"HH24:MI:SS'), '—') as last_sync,
          COALESCE(r3.raw_payload->>'osVersionName', 'Unknown') as os_version_name,
          COALESCE(r3.raw_payload->>'swgStatus', 'Unknown') as swg_status,
          COALESCE(EXTRACT(DAY FROM (NOW() - r3.last_sync))::int, -1) as days_since_sync
      FROM umbrella_roaming_computers r3
      LEFT JOIN per_os_latest pol3 ON pol3.os = r3.os_type::text
      CROSS JOIN global_latest gl
      LEFT JOIN cmdb_workstations ci3
          ON (LOWER(ci3.computer_name) = LOWER(r3.name) OR LOWER(ci3.computer_name) = LOWER(r3.host_name))
          AND ci3.is_active = TRUE AND ci3.is_kiosk = FALSE
      WHERE r3.is_active = TRUE AND ci3.ci_sys_id IS NULL
      ORDER BY status DESC, last_sync ASC NULLS FIRST;
    `;
    const { rows } = await this.safeQuery<NonCompliantDevice>(sql);
    return rows;
  }

  private async getBlockListSummary(): Promise<BlockListData[]> {
    const sql = `
      SELECT
          name,
          access,
          COALESCE(destination_count, 0)::int as destination_count,
          COALESCE((raw_payload->'meta'->>'domainCount')::int, 0) as domain_count,
          COALESCE((raw_payload->'meta'->>'urlCount')::int, 0) as url_count,
          COALESCE((raw_payload->'meta'->>'ipCount')::int, 0) as ip_count,
          COALESCE(is_global, false) as is_global,
          CASE
            WHEN access = 'block' THEN 'block'
            WHEN access = 'allow' THEN 'allow'
            ELSE 'policy'
          END as list_type
      FROM umbrella_destination_lists
      ORDER BY
          CASE access WHEN 'block' THEN 1 WHEN 'allow' THEN 2 ELSE 3 END,
          destination_count DESC;
    `;
    const { rows } = await this.safeQuery<any>(sql);
    return rows.map(r => ({
      name: r.name,
      access: r.access,
      destination_count: Number(r.destination_count) || 0,
      domain_count: Number(r.domain_count) || 0,
      url_count: Number(r.url_count) || 0,
      ip_count: Number(r.ip_count) || 0,
      is_global: r.is_global === true || r.is_global === "t",
      list_type: r.list_type || "policy",
    }));
  }

  private async getSecurityCategories(): Promise<SecurityCategoryData[]> {
    const sql = `
      SELECT
          label as name,
          umbrella_category_id::int as id,
          category_type,
          COALESCE(description, '') as description
      FROM umbrella_policy_categories
      ORDER BY category_type, label;
    `;
    const { rows } = await this.safeQuery<SecurityCategoryData>(sql);
    return rows;
  }

  private async getOsVersionDistribution(): Promise<Array<{ os_version_name: string; cnt: number }>> {
    const sql = `
      SELECT
          COALESCE(raw_payload->>'osVersionName', 'Unknown') as os_version_name,
          COUNT(*)::int as cnt
      FROM umbrella_roaming_computers
      GROUP BY raw_payload->>'osVersionName'
      ORDER BY cnt DESC
      LIMIT 10;
    `;
    const { rows } = await this.safeQuery<{ os_version_name: string; cnt: number }>(sql);
    return rows.map(r => ({ os_version_name: r.os_version_name, cnt: Number(r.cnt) }));
  }

  private async getSyncHealth(): Promise<{ started_at: string; status: string; duration_ms: number; devices_fetched: number } | null> {
    const sql = `
      SELECT started_at::text, status, roaming_computers_fetched, duration_ms
      FROM umbrella_sync_runs
      WHERE status = 'success'
      ORDER BY started_at DESC
      LIMIT 1;
    `;
    const { rows } = await this.safeQuery<any>(sql);
    if (!rows.length) return null;
    const r = rows[0];
    return {
      started_at: r.started_at || "",
      status: r.status || "unknown",
      duration_ms: Number(r.duration_ms) || 0,
      devices_fetched: Number(r.roaming_computers_fetched) || 0,
    };
  }

  private async getComplianceSummary(): Promise<any> {
    const sql = `
      SELECT total_cmdb_workstations, total_umbrella_devices, total_active_devices,
             count_compliant, count_stale, count_version_outdated,
             count_not_deployed, count_decommissioned, count_inactive, count_unknown,
             coverage_pct, version_compliance_pct,
             COALESCE(total_kiosk_excluded, 0) as total_kiosk_excluded
      FROM umbrella_compliance_summary
      ORDER BY generated_at DESC LIMIT 1;
    `;
    const { rows } = await this.safeQuery<any>(sql);
    if (!rows.length) return null;
    const r = rows[0];
    return {
      total_cmdb_workstations: Number(r.total_cmdb_workstations) || 0,
      count_compliant: Number(r.count_compliant) || 0,
      count_stale: Number(r.count_stale) || 0,
      count_version_outdated: Number(r.count_version_outdated) || 0,
      count_not_deployed: Number(r.count_not_deployed) || 0,
      count_decommissioned: Number(r.count_decommissioned) || 0,
      count_inactive: Number(r.count_inactive) || 0,
      count_unknown: Number(r.count_unknown) || 0,
      coverage_pct: Number(r.coverage_pct) || 0,
      version_compliance_pct: Number(r.version_compliance_pct) || 0,
      total_kiosk_excluded: Number(r.total_kiosk_excluded) || 0,
    };
  }

  private async getComplianceTrend(): Promise<Array<any>> {
    const sql = `
      SELECT month::text, total_cmdb_workstations,
             count_compliant, count_version_outdated, count_not_deployed,
             count_inactive, count_decommissioned,
             coverage_pct, version_compliance_pct
      FROM v_umb_coverage_trend
      ORDER BY month DESC
      LIMIT 6;
    `;
    const { rows } = await this.safeQuery<any>(sql);
    return rows.map(r => ({
      month: r.month || "",
      coverage_pct: Number(r.coverage_pct) || 0,
      compliance_pct: Number(r.version_compliance_pct) || 0,
      compliant: Number(r.count_compliant) || 0,
      outdated: Number(r.count_version_outdated) || 0,
      not_installed: Number(r.count_not_deployed) || 0,
      inactive: Number(r.count_inactive) || 0,
      decommissioned: Number(r.count_decommissioned) || 0,
    }));
  }

  private async getLatestVersionPerOs(): Promise<Record<string, string>> {
    const sql = `
      SELECT os_type::text as os, version
      FROM umbrella_agent_versions
      WHERE is_latest = TRUE;
    `;
    const { rows } = await this.safeQuery<{ os: string; version: string }>(sql);
    const result: Record<string, string> = {};
    for (const r of rows) {
      const display = OS_DISPLAY_NAMES[r.os] || r.os;
      result[display] = r.version;
    }
    return result;
  }

  /**
   * CMDB classification: inactive/decommissioned/mismatch based on CMDB presence + 30-day staleness.
   * - In CMDB + last_sync > 30d → "off" (inactive)
   * - NOT in CMDB + last_sync > 30d → "decommissioned"
   * - NOT in CMDB + last_sync ≤ 30d → "cmdb_mismatch"
   */
  private async getCmdbClassification(): Promise<{ count_off: number; count_decommissioned: number; count_cmdb_mismatch: number }> {
    const sql = `
      SELECT
        COUNT(*) FILTER (WHERE ci.ci_sys_id IS NOT NULL
            AND u.last_sync < NOW() - INTERVAL '30 days')::INT as count_off,
        COUNT(*) FILTER (WHERE ci.ci_sys_id IS NULL
            AND u.last_sync < NOW() - INTERVAL '30 days')::INT as count_decommissioned,
        COUNT(*) FILTER (WHERE ci.ci_sys_id IS NULL
            AND (u.last_sync >= NOW() - INTERVAL '30 days' OR u.last_sync IS NULL))::INT as count_cmdb_mismatch
      FROM umbrella_roaming_computers u
      LEFT JOIN cmdb_workstations ci
          ON (LOWER(ci.computer_name) = LOWER(u.name) OR LOWER(ci.computer_name) = LOWER(u.host_name))
          AND ci.is_active = TRUE AND ci.is_kiosk = FALSE
      WHERE u.is_active = TRUE
    `;
    const { rows } = await this.safeQuery<any>(sql);
    const r = rows[0] || {};
    return {
      count_off: Number(r.count_off) || 0,
      count_decommissioned: Number(r.count_decommissioned) || 0,
      count_cmdb_mismatch: Number(r.count_cmdb_mismatch) || 0,
    };
  }

  /**
   * Version distribution table: version × OS with aging (rank-based).
   * Returns ALL active devices (not just CMDB-matched).
   */
  private async getVersionDistributionTable(): Promise<any[]> {
    const sql = `
      WITH ver_ranks AS (
          SELECT DISTINCT version,
              ROW_NUMBER() OVER (ORDER BY
                  split_part(version,'.',1)::int DESC,
                  split_part(version,'.',2)::int DESC,
                  split_part(version,'.',3)::int DESC
              ) AS rank
          FROM (
              SELECT DISTINCT agent_version AS version
              FROM umbrella_roaming_computers
              WHERE agent_version IS NOT NULL AND agent_version != '' AND is_active = TRUE
          ) v
      )
      SELECT
          r.agent_version AS version,
          COUNT(*) FILTER (WHERE LOWER(r.os_type::text) = 'macos') AS mac,
          COUNT(*) FILTER (WHERE LOWER(r.os_type::text) = 'windows') AS windows,
          COUNT(*) AS grand_total,
          vr.rank,
          CASE vr.rank WHEN 1 THEN 'Latest (N)' WHEN 2 THEN 'N-1' WHEN 3 THEN 'N-2'
              ELSE 'N-' || (vr.rank-1) || '+' END AS aging
      FROM umbrella_roaming_computers r
      JOIN ver_ranks vr ON vr.version = r.agent_version
      WHERE r.is_active = TRUE AND r.agent_version IS NOT NULL AND r.agent_version != ''
      GROUP BY r.agent_version, vr.rank
      ORDER BY vr.rank
    `;
    const { rows } = await this.safeQuery<any>(sql);
    return rows.map(r => ({
      version: r.version,
      mac: Number(r.mac) || 0,
      windows: Number(r.windows) || 0,
      grand_total: Number(r.grand_total) || 0,
      rank: Number(r.rank) || 0,
      aging: r.aging || "Unknown",
    }));
  }
}

// =============================================================================
// SINGLETON
// =============================================================================
let sharedInstance: UmbrellaMetricsClient | null = null;

export function getUmbrellaMetricsClient(): UmbrellaMetricsClient {
  if (!sharedInstance) {
    sharedInstance = new UmbrellaMetricsClient();
  }
  return sharedInstance;
}
