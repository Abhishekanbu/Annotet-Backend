/**
 * SilverfortMetricsClient.ts
 *
 * Database client for Silverfort identity security metrics.
 * Queries silverfort_service_accounts, silverfort_policies,
 * silverfort_incidents, and silverfort_summary tables
 * populated by the scheduler sync handler.
 *
 * Used by cardsApi.ts to build the Silverfort dashboard card.
 * Pattern: matches SentinelOneMetricsClient.ts / UmbrellaMetricsClient.ts
 */

import pg from "pg";

const { Pool } = pg;

// ── Types ───────────────────────────────────────────────────────

export interface SilverfortSARow {
  display_name: string;
  upn: string | null;
  domain: string;
  category: string;
  risk_level: string;
  is_protected: boolean;
  is_highly_privileged: boolean;
  is_interactive_login: boolean;
  is_suspected_brute_force: boolean;
  account_type: string;
  auth_count: number;
  last_seen: string | null;
  last_baseline_change: string | null;
  comment: string | null;
}

export interface SilverfortIncidentRow {
  kind: string;
  severity: string;
  count: number;
}

export interface SilverfortSummarySnapshot {
  month: string;
  total_service_accounts: number;
  protected_count: number;
  unprotected_count: number;
  risk_low: number;
  risk_medium: number;
  risk_high: number;
  risk_critical: number;
  category_m2m: number;
  category_dormant: number;
  highly_privileged_count: number;
  total_open_incidents: number;
  incidents_critical: number;
  incidents_high: number;
  protection_pct: number;
}

export interface SilverfortServerRow {
  server_name: string;
  server_type: string;
  os: string;
  ip: string;
  location: string;
  risk_level: string | null;
  risk_reasons: string[];
  found: boolean;
  compliance_status: string;
}

export interface SilverfortAccessPathRow {
  identity_name: string;
  identity_type: string;
  asset_name: string;
  asset_type: string;
  asset_source: string;
  policy_action: string;
  policy_name: string | null;
  risk_level: string;
  incident_count: number;
  eff_blast: number;
  obs_blast: number;
  observed: boolean;
  status: string;
}

export interface SilverfortMetricsResult {
  // Summary KPIs
  total_service_accounts: number;
  protected_count: number;
  unprotected_count: number;
  protection_pct: number;
  // Risk
  risk_low: number;
  risk_medium: number;
  risk_high: number;
  risk_critical: number;
  // Categories
  category_m2m: number;
  category_hybrid: number;
  category_scanners: number;
  category_dormant: number;
  // Flags
  highly_privileged_count: number;
  interactive_login_count: number;
  suspected_brute_force_count: number;
  // Policies
  total_policies: number;
  policies_enabled: number;
  policies_disabled: number;
  total_policy_hits: number;
  // Incidents
  total_open_incidents: number;
  incidents_critical: number;
  incidents_high: number;
  incidents_medium: number;
  incident_types: SilverfortIncidentRow[];
  // Domain breakdown
  domain_breakdown: Record<string, number>;
  // SA detail rows (for table)
  service_account_rows: SilverfortSARow[];
  // Trend history
  trend_history: SilverfortSummarySnapshot[];
  // Sync health
  last_sync_at: string | null;
  last_sync_status: string | null;
  // Server compliance (CMDB cross-reference)
  total_cmdb_servers: number;
  servers_monitored: number;
  servers_not_in_silverfort: number;
  server_risk_low: number;
  server_risk_medium: number;
  server_risk_high: number;
  server_risk_critical: number;
  server_rows: SilverfortServerRow[];
  // Access paths (Critical Asset Protection)
  access_paths: SilverfortAccessPathRow[];
  policy_action_breakdown: { action: string; count: number; enabled: number }[];
  // Status determination
  status_color: string;
  status_explanation: string;
  // Error
  error?: string;
}

// ── Client ──────────────────────────────────────────────────────

export class SilverfortMetricsClient {
  private pool: InstanceType<typeof Pool>;

  constructor() {
    this.pool = new Pool({
      host: process.env.DB_HOST,
      port: parseInt(process.env.DB_PORT || "5432"),
      database: process.env.DB_NAME || "data-ingestion",
      user: process.env.DATA_DB_USER || process.env.DB_USER,
      password: process.env.DATA_DB_PASSWORD || process.env.DB_PASSWORD,
      ssl: { rejectUnauthorized: false },
      max: 5,
      idleTimeoutMillis: 30000,
    });
  }

  async getSilverfortMetrics(): Promise<SilverfortMetricsResult> {
    const client = await this.pool.connect();
    try {
      const [
        summaryRes,
        saRowsRes,
        categoryRes,
        domainRes,
        incidentTypesRes,
        policyRes,
        syncHealthRes,
        trendRes,
        serverSummaryRes,
        serverRowsRes,
        accessPathsRes,
        policyActionRes,
      ] = await Promise.all([
        // 1. Latest summary (pre-computed by scheduler)
        client.query(`
          SELECT * FROM silverfort_summary
          ORDER BY generated_at DESC LIMIT 1
        `),
        // 2. SA detail rows (for filterable table)
        client.query(`
          SELECT display_name, upn, domain, category, risk_level,
                 is_protected, is_highly_privileged, is_interactive_login,
                 is_suspected_brute_force, account_type, auth_count,
                 last_seen, last_baseline_change, comment
          FROM silverfort_service_accounts
          WHERE is_active = TRUE
          ORDER BY
            CASE WHEN is_protected = FALSE THEN 0 ELSE 1 END,
            CASE risk_level
              WHEN 'critical' THEN 0 WHEN 'high' THEN 1
              WHEN 'medium' THEN 2 ELSE 3
            END,
            auth_count DESC
        `),
        // 3. Category breakdown
        client.query(`
          SELECT category, COUNT(*)::INT as count
          FROM silverfort_service_accounts
          WHERE is_active = TRUE
          GROUP BY category ORDER BY count DESC
        `),
        // 4. Domain breakdown
        client.query(`
          SELECT domain, COUNT(*)::INT as count
          FROM silverfort_service_accounts
          WHERE is_active = TRUE
          GROUP BY domain ORDER BY count DESC
        `),
        // 5. Incident type breakdown
        client.query(`
          SELECT kind, severity, COUNT(*)::INT as count
          FROM silverfort_incidents
          WHERE status = 'open'
          GROUP BY kind, severity
          ORDER BY count DESC
        `),
        // 6. Policy summary
        client.query(`
          SELECT
            COUNT(*)::INT as total,
            COUNT(*) FILTER (WHERE is_enabled = TRUE)::INT as enabled,
            COUNT(*) FILTER (WHERE is_enabled = FALSE)::INT as disabled,
            COALESCE(SUM(hit_count), 0)::INT as total_hits
          FROM silverfort_policies
          WHERE is_active = TRUE
        `),
        // 7. Sync health
        client.query(`
          SELECT status, started_at::TEXT, duration_ms
          FROM silverfort_sync_runs
          WHERE status IN ('success', 'partial_success')
          ORDER BY started_at DESC LIMIT 1
        `),
        // 8. Trend history (last 6 monthly snapshots)
        client.query(`
          SELECT DISTINCT ON (TO_CHAR(generated_at, 'YYYY-MM'))
            TO_CHAR(generated_at, 'YYYY-MM') as month,
            total_service_accounts, protected_count, unprotected_count,
            risk_low, risk_medium, risk_high, risk_critical,
            category_m2m, category_dormant, highly_privileged_count,
            total_open_incidents, incidents_critical, incidents_high,
            protection_pct
          FROM silverfort_summary
          WHERE generated_at >= NOW() - INTERVAL '6 months'
          ORDER BY TO_CHAR(generated_at, 'YYYY-MM') DESC, generated_at DESC
          LIMIT 6
        `),
        // 9. Server compliance summary (from silverfort_summary — columns may not exist yet)
        client.query(`
          SELECT COALESCE(total_cmdb_servers, 0) as total_cmdb_servers,
                 COALESCE(servers_monitored, 0) as servers_monitored,
                 COALESCE(servers_not_in_silverfort, 0) as servers_not_in_silverfort,
                 COALESCE(server_risk_low, 0) as server_risk_low,
                 COALESCE(server_risk_medium, 0) as server_risk_medium,
                 COALESCE(server_risk_high, 0) as server_risk_high,
                 COALESCE(server_risk_critical, 0) as server_risk_critical
          FROM silverfort_summary ORDER BY generated_at DESC LIMIT 1
        `).catch(() => ({ rows: [] })),
        // 10. Server detail rows (table may not exist yet — safe fallback)
        client.query(`
          SELECT cmdb_server_name, cmdb_server_type, cmdb_os, cmdb_ip,
                 cmdb_location, sf_risk_level, sf_risk_reasons, sf_found, compliance_status
          FROM silverfort_server_compliance
          WHERE sync_run_id = (SELECT MAX(sync_run_id) FROM silverfort_server_compliance)
          ORDER BY sf_found ASC,
            CASE LOWER(COALESCE(sf_risk_level, 'z'))
              WHEN 'critical' THEN 0 WHEN 'high' THEN 1
              WHEN 'medium' THEN 2 ELSE 3
            END,
            cmdb_server_name
        `).catch(() => ({ rows: [] })),
        // 11. Access paths (Critical Asset Protection — identity→asset paths)
        client.query(`
          SELECT identity_name, identity_type, asset_name, asset_type, asset_source,
                 policy_action, policy_name, risk_level, incident_count,
                 eff_blast, obs_blast, observed, status
          FROM silverfort_access_paths
          WHERE sync_run_id = (SELECT MAX(sync_run_id) FROM silverfort_access_paths)
          ORDER BY
            CASE status
              WHEN 'active_unprotected' THEN 0
              WHEN 'latent_unprotected' THEN 1
              WHEN 'weak_active' THEN 2
              ELSE 3
            END,
            eff_blast DESC
        `).catch(() => ({ rows: [] })),
        // 12. Policy action breakdown (for dashboard policy summary)
        client.query(`
          SELECT action, COUNT(*)::INT as count,
                 COUNT(*) FILTER (WHERE is_enabled)::INT as enabled
          FROM silverfort_policy_details
          WHERE is_active = TRUE
          GROUP BY action
        `).catch(() => ({ rows: [] })),
      ]);

      const summary = summaryRes.rows[0] || {};
      const policy = policyRes.rows[0] || {};
      const syncHealth = syncHealthRes.rows[0] || {};
      const srvSummary = serverSummaryRes.rows[0] || {};

      const total = parseInt(summary.total_service_accounts || "0");
      const protectedCount = parseInt(summary.protected_count || "0");
      const unprotectedCount = parseInt(summary.unprotected_count || "0");
      const protectionPct = parseFloat(summary.protection_pct || "0");
      const riskHigh = parseInt(summary.risk_high || "0");
      const riskCritical = parseInt(summary.risk_critical || "0");

      const { color, explanation } = this.determineStatus(
        protectionPct, riskHigh + riskCritical, parseInt(summary.total_open_incidents || "0")
      );

      return {
        total_service_accounts: total,
        protected_count: protectedCount,
        unprotected_count: unprotectedCount,
        protection_pct: protectionPct,
        risk_low: parseInt(summary.risk_low || "0"),
        risk_medium: parseInt(summary.risk_medium || "0"),
        risk_high: riskHigh,
        risk_critical: riskCritical,
        category_m2m: parseInt(summary.category_m2m || "0"),
        category_hybrid: parseInt(summary.category_hybrid || "0"),
        category_scanners: parseInt(summary.category_scanners || "0"),
        category_dormant: parseInt(summary.category_dormant || "0"),
        highly_privileged_count: parseInt(summary.highly_privileged_count || "0"),
        interactive_login_count: parseInt(summary.interactive_login_count || "0"),
        suspected_brute_force_count: 0,
        total_policies: parseInt(policy.total || "0"),
        policies_enabled: parseInt(policy.enabled || "0"),
        policies_disabled: parseInt(policy.disabled || "0"),
        total_policy_hits: parseInt(policy.total_hits || "0"),
        total_open_incidents: parseInt(summary.total_open_incidents || "0"),
        incidents_critical: parseInt(summary.incidents_critical || "0"),
        incidents_high: parseInt(summary.incidents_high || "0"),
        incidents_medium: parseInt(summary.incidents_medium || "0"),
        incident_types: incidentTypesRes.rows.map(r => ({
          kind: r.kind, severity: r.severity, count: parseInt(r.count || "0"),
        })),
        domain_breakdown: Object.fromEntries(
          domainRes.rows.map(r => [r.domain, parseInt(r.count || "0")])
        ),
        service_account_rows: saRowsRes.rows.map(r => ({
          display_name: r.display_name || "",
          upn: r.upn,
          domain: r.domain || "",
          category: r.category || "unknown",
          risk_level: r.risk_level || "low",
          is_protected: r.is_protected || false,
          is_highly_privileged: r.is_highly_privileged || false,
          is_interactive_login: r.is_interactive_login || false,
          is_suspected_brute_force: r.is_suspected_brute_force || false,
          account_type: r.account_type || "Service Account",
          auth_count: parseInt(r.auth_count || "0"),
          last_seen: r.last_seen,
          last_baseline_change: r.last_baseline_change,
          comment: r.comment,
        })),
        trend_history: trendRes.rows.map(r => ({
          month: r.month,
          total_service_accounts: parseInt(r.total_service_accounts || "0"),
          protected_count: parseInt(r.protected_count || "0"),
          unprotected_count: parseInt(r.unprotected_count || "0"),
          risk_low: parseInt(r.risk_low || "0"),
          risk_medium: parseInt(r.risk_medium || "0"),
          risk_high: parseInt(r.risk_high || "0"),
          risk_critical: parseInt(r.risk_critical || "0"),
          category_m2m: parseInt(r.category_m2m || "0"),
          category_dormant: parseInt(r.category_dormant || "0"),
          highly_privileged_count: parseInt(r.highly_privileged_count || "0"),
          total_open_incidents: parseInt(r.total_open_incidents || "0"),
          incidents_critical: parseInt(r.incidents_critical || "0"),
          incidents_high: parseInt(r.incidents_high || "0"),
          protection_pct: parseFloat(r.protection_pct || "0"),
        })).reverse(), // oldest first for trend charts
        // Server compliance (CMDB cross-reference)
        total_cmdb_servers: parseInt(srvSummary.total_cmdb_servers || "0"),
        servers_monitored: parseInt(srvSummary.servers_monitored || "0"),
        servers_not_in_silverfort: parseInt(srvSummary.servers_not_in_silverfort || "0"),
        server_risk_low: parseInt(srvSummary.server_risk_low || "0"),
        server_risk_medium: parseInt(srvSummary.server_risk_medium || "0"),
        server_risk_high: parseInt(srvSummary.server_risk_high || "0"),
        server_risk_critical: parseInt(srvSummary.server_risk_critical || "0"),
        server_rows: serverRowsRes.rows.map(r => ({
          server_name: r.cmdb_server_name || "",
          server_type: r.cmdb_server_type || "",
          os: r.cmdb_os || "",
          ip: r.cmdb_ip || "",
          location: r.cmdb_location || "",
          risk_level: r.sf_risk_level || null,
          risk_reasons: r.sf_risk_reasons || [],
          found: r.sf_found || false,
          compliance_status: r.compliance_status || "unknown",
        })),
        // Access paths (Critical Asset Protection)
        access_paths: accessPathsRes.rows.map(r => ({
          identity_name: r.identity_name || "",
          identity_type: r.identity_type || "Service Account",
          asset_name: r.asset_name || "",
          asset_type: r.asset_type || "unknown",
          asset_source: r.asset_source || "",
          policy_action: r.policy_action || "none",
          policy_name: r.policy_name || null,
          risk_level: r.risk_level || "unknown",
          incident_count: parseInt(r.incident_count || "0"),
          eff_blast: parseInt(r.eff_blast || "0"),
          obs_blast: parseInt(r.obs_blast || "0"),
          observed: r.observed || false,
          status: r.status || "latent_unprotected",
        })),
        policy_action_breakdown: policyActionRes.rows.map(r => ({
          action: r.action || "none",
          count: parseInt(r.count || "0"),
          enabled: parseInt(r.enabled || "0"),
        })),
        last_sync_at: syncHealth.started_at || null,
        last_sync_status: syncHealth.status || null,
        status_color: color,
        status_explanation: explanation,
      };
    } finally {
      client.release();
    }
  }

  private determineStatus(
    protectionPct: number,
    highCriticalCount: number,
    openIncidents: number,
  ): { color: string; explanation: string } {
    // KPI thresholds from requirements doc Section 10.4
    if (protectionPct < 88) {
      return {
        color: "Red",
        explanation: `Protection coverage critically low at ${protectionPct.toFixed(1)}% (threshold: 88%). ${highCriticalCount} high/critical risk accounts.`,
      };
    }
    if (protectionPct < 95) {
      return {
        color: "Yellow",
        explanation: `Protection coverage below target at ${protectionPct.toFixed(1)}% (target: 95%). ${highCriticalCount} high/critical risk accounts.`,
      };
    }
    if (highCriticalCount > 0) {
      return {
        color: "Yellow",
        explanation: `Coverage healthy at ${protectionPct.toFixed(1)}% but ${highCriticalCount} high/critical risk accounts need attention.`,
      };
    }
    return {
      color: "Green",
      explanation: `Identity security healthy. Coverage: ${protectionPct.toFixed(1)}%, no high/critical risk accounts.`,
    };
  }
}

// Singleton
let _instance: SilverfortMetricsClient | null = null;
export function getSilverfortMetricsClient(): SilverfortMetricsClient {
  if (!_instance) {
    _instance = new SilverfortMetricsClient();
  }
  return _instance;
}
