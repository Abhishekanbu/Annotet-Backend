/**
 * SentinelOneMetricsClient.ts
 *
 * Database client for SentinelOne endpoint security metrics.
 * Queries the sentinelone_* tables populated by the scheduler sync handler.
 *
 * Used by cardsApi.ts to build the SentinelOne dashboard card.
 */

import pg from "pg";

const { Pool } = pg;

// ── Types ───────────────────────────────────────────────────────

export interface SentinelOneComplianceSummary {
    coverage_pct: number;
    version_compliance_pct: number;
    total_cmdb_workstations: number;
    total_s1_agents_active: number;
    count_compliant: number;
    count_version_outdated: number;
    count_not_installed: number;
    count_uninstalled: number;
    count_decommissioned: number;
    count_inactive: number;
    count_unknown: number;
}

export interface SentinelOneOsDistribution {
    os_type: string;
    count: number;
}

export interface SentinelOneThreatSummary {
    infected_agents: number;
    total_threats: number;
    agents_with_threats: number;
}

export interface SentinelOneNetworkStatus {
    status: string;
    count: number;
}

export interface SentinelOneLatestVersion {
    os_type: string;
    latest_version: string | null;
    previous_version: string | null;
}

export interface SentinelOneNonCompliantWorkstation {
    cmdb_computer_name: string;
    cmdb_os_type: string;
    compliance_status: string;
    s1_agent_version: string | null;
    latest_version_for_os: string | null;
    versions_behind: number | null;
    s1_last_active_date: string | null;
}

export interface SentinelOneSyncHealth {
    last_run_status: string;
    last_run_at: string;
    duration_ms: number | null;
    agents_fetched: number | null;
}

export interface SentinelOneAgentCounts {
    total: number;
    active: number;
    decommissioned: number;
    uninstalled: number;
    inactive: number;
}

export interface SentinelOneVersionDistribution {
    version: string;
    count: number;
}

export interface SentinelOneComplianceHistory {
    month: string;
    coverage_pct: number;
    version_compliance_pct: number;
    count_compliant: number;
    count_version_outdated: number;
    count_not_installed: number;
    count_inactive: number;
}

export interface SentinelOneSiteCount {
    site_name: string;
    count: number;
}

export interface SentinelOneCmdbClassification {
    count_off: number;
    count_decommissioned: number;
    count_cmdb_mismatch: number;
}

export interface SentinelOneMetricsResult {
    compliance_summary: SentinelOneComplianceSummary;
    os_distribution: SentinelOneOsDistribution[];
    threat_summary: SentinelOneThreatSummary;
    network_status: SentinelOneNetworkStatus[];
    latest_versions: SentinelOneLatestVersion[];
    non_compliant_workstations: SentinelOneNonCompliantWorkstation[];
    sync_health: SentinelOneSyncHealth;
    agent_counts: SentinelOneAgentCounts;
    version_distribution: SentinelOneVersionDistribution[];
    compliance_history: SentinelOneComplianceHistory[];
    site_counts: SentinelOneSiteCount[];
    cmdb_classification: SentinelOneCmdbClassification;
    no_cmdb_match_agents: SentinelOneNonCompliantWorkstation[];
    status_color: string;
    status_explanation: string;
}

// ── Client ──────────────────────────────────────────────────────

export class SentinelOneMetricsClient {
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

    async getSentinelOneMetrics(): Promise<SentinelOneMetricsResult> {
        const client = await this.pool.connect();
        try {
            // Run all queries in parallel for performance
            const [
                complianceRes,
                osDistRes,
                threatRes,
                netStatusRes,
                latestVersionsRes,
                nonCompliantRes,
                syncHealthRes,
                agentCountsRes,
                versionDistRes,
                complianceHistoryRes,
                siteCountsRes,
                cmdbClassRes,
                noCmdbMatchRes,
                perOsComplianceRes,
            ] = await Promise.all([
                // 1. Compliance summary
                client.query(`
                    SELECT cs.*, sr.status as run_status
                    FROM sentinelone_compliance_summary cs
                    JOIN sentinelone_sync_runs sr ON sr.id = cs.sync_run_id
                    WHERE sr.status IN ('success', 'partial_success')
                    ORDER BY cs.generated_at DESC
                    LIMIT 1
                `),
                // 2. OS distribution (workstations only: desktop + laptop, operationalState='na')
                client.query(`
                    SELECT os_type::TEXT, COUNT(*)::INT as count
                    FROM sentinelone_agents
                    WHERE raw_payload->>'operationalState' = 'na'
                      AND machine_type IN ('desktop', 'laptop')
                    GROUP BY os_type ORDER BY count DESC
                `),
                // 3. Threat summary (workstations only: desktop + laptop, operationalState='na')
                client.query(`
                    SELECT
                        COUNT(*) FILTER (WHERE infected = TRUE)::INT as infected_agents,
                        COALESCE(SUM(threat_count), 0)::INT as total_threats,
                        COUNT(*) FILTER (WHERE threat_count > 0)::INT as agents_with_threats
                    FROM sentinelone_agents
                    WHERE raw_payload->>'operationalState' = 'na'
                      AND machine_type IN ('desktop', 'laptop')
                `),
                // 4. Network status (workstations only: desktop + laptop, operationalState='na')
                client.query(`
                    SELECT network_status::TEXT as status, COUNT(*)::INT as count
                    FROM sentinelone_agents
                    WHERE raw_payload->>'operationalState' = 'na'
                      AND machine_type IN ('desktop', 'laptop')
                    GROUP BY network_status ORDER BY count DESC
                `),
                // 5. Latest versions per OS (inline dedup to handle duplicate rows in agent_versions)
                client.query(`
                    WITH dv AS (
                        SELECT DISTINCT ON (os_type, version)
                            os_type, version, version_major, version_minor, version_patch, version_build
                        FROM sentinelone_agent_versions
                        WHERE is_active = TRUE AND LOWER(status) IN ('ga')
                        ORDER BY os_type, version, released_at DESC NULLS LAST
                    ),
                    ranked AS (
                        SELECT os_type, version,
                            ROW_NUMBER() OVER (
                                PARTITION BY os_type
                                ORDER BY version_major DESC, version_minor DESC,
                                         version_patch DESC, version_build DESC NULLS LAST
                            ) AS rn
                        FROM dv
                    )
                    SELECT os_type::TEXT,
                        MAX(version) FILTER (WHERE rn = 1) AS latest_version,
                        MAX(version) FILTER (WHERE rn = 2) AS previous_version
                    FROM ranked WHERE rn <= 2 GROUP BY os_type
                `),
                // 6. Non-compliant workstations (all — version_outdated first, then not_installed)
                client.query(`
                    SELECT cmdb_computer_name, cmdb_os_type,
                           compliance_status::TEXT, s1_agent_version,
                           latest_version_for_os, versions_behind,
                           s1_last_active_date::TEXT
                    FROM v_s1_non_compliant_workstations
                    ORDER BY
                        CASE compliance_status
                            WHEN 'version_outdated' THEN 0
                            WHEN 'not_installed' THEN 1
                            ELSE 2
                        END,
                        s1_last_active_date DESC NULLS LAST
                `),
                // 7. Sync health
                client.query(`
                    SELECT status::TEXT as last_run_status,
                           TO_CHAR(started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS+00') as last_run_at,
                           duration_ms,
                           total_agents_fetched as agents_fetched
                    FROM sentinelone_sync_runs
                    ORDER BY started_at DESC LIMIT 1
                `),
                // 8. Agent counts (workstations only: desktop + laptop, using operationalState)
                client.query(`
                    SELECT
                        COUNT(*)::INT as total,
                        COUNT(*) FILTER (WHERE raw_payload->>'operationalState' = 'na')::INT as active,
                        COUNT(*) FILTER (WHERE is_decommissioned = TRUE)::INT as decommissioned,
                        COUNT(*) FILTER (WHERE is_uninstalled = TRUE)::INT as uninstalled,
                        COUNT(*) FILTER (WHERE raw_payload->>'operationalState' != 'na')::INT as inactive
                    FROM sentinelone_agents
                    WHERE machine_type IN ('desktop', 'laptop')
                `),
                // 9. Version distribution (workstations only: desktop + laptop, operationalState='na')
                client.query(`
                    SELECT agent_version as version, COUNT(*)::INT as count
                    FROM sentinelone_agents
                    WHERE raw_payload->>'operationalState' = 'na'
                      AND machine_type IN ('desktop', 'laptop')
                      AND agent_version IS NOT NULL
                    GROUP BY agent_version ORDER BY count DESC LIMIT 10
                `),
                // 10. Compliance history (6 months)
                client.query(`
                    SELECT DISTINCT ON (DATE_TRUNC('month', cs.generated_at))
                        TO_CHAR(DATE_TRUNC('month', cs.generated_at), 'YYYY-MM') as month,
                        cs.coverage_pct::FLOAT, cs.version_compliance_pct::FLOAT,
                        cs.count_compliant::INT, cs.count_version_outdated::INT,
                        cs.count_not_installed::INT,
                        (SELECT COUNT(*) FILTER (WHERE raw_payload->>'operationalState' != 'na')
                         FROM sentinelone_agents WHERE machine_type IN ('desktop', 'laptop'))::INT as count_inactive
                    FROM sentinelone_compliance_summary cs
                    JOIN sentinelone_sync_runs sr ON sr.id = cs.sync_run_id
                    WHERE sr.status IN ('success', 'partial_success')
                      AND cs.generated_at >= NOW() - INTERVAL '6 months'
                    ORDER BY DATE_TRUNC('month', cs.generated_at) DESC, cs.generated_at DESC
                    LIMIT 6
                `),
                // 11. Per-site workstation counts (desktop + laptop, operationalState='na')
                client.query(`
                    SELECT site_name, COUNT(*)::INT as count
                    FROM sentinelone_agents
                    WHERE raw_payload->>'operationalState' = 'na'
                      AND machine_type IN ('desktop', 'laptop')
                    GROUP BY site_name
                    ORDER BY count DESC
                `),
                // 12. CMDB classification (inactive/decommissioned/mismatch based on CMDB presence + staleness)
                // Includes ALL agents (active + inactive) to classify the full fleet
                client.query(`
                    SELECT
                        COUNT(*) FILTER (WHERE ci.ci_sys_id IS NOT NULL
                            AND sa.last_active_date < NOW() - INTERVAL '30 days')::INT as count_off,
                        COUNT(*) FILTER (WHERE ci.ci_sys_id IS NULL
                            AND sa.last_active_date < NOW() - INTERVAL '30 days')::INT as count_decommissioned,
                        COUNT(*) FILTER (WHERE ci.ci_sys_id IS NULL
                            AND (sa.last_active_date >= NOW() - INTERVAL '30 days' OR sa.last_active_date IS NULL))::INT as count_cmdb_mismatch
                    FROM sentinelone_agents sa
                    LEFT JOIN cmdb_workstations ci
                        ON LOWER(ci.computer_name) = LOWER(sa.computer_name)
                        AND ci.is_active = TRUE
                    WHERE sa.machine_type IN ('desktop', 'laptop')
                `),
                // 13. Agents with NO CMDB workstation match (for "No CMDB Match" filter in non-compliant table)
                client.query(`
                    SELECT
                        sa.computer_name as cmdb_computer_name,
                        sa.os_type::TEXT as cmdb_os_type,
                        'no_cmdb_match'::TEXT as compliance_status,
                        sa.agent_version as s1_agent_version,
                        NULL::TEXT as latest_version_for_os,
                        NULL::INT as versions_behind,
                        sa.last_active_date::TEXT as s1_last_active_date
                    FROM sentinelone_agents sa
                    LEFT JOIN cmdb_workstations ci
                        ON LOWER(ci.computer_name) = LOWER(sa.computer_name) AND ci.is_active = TRUE
                    WHERE sa.machine_type IN ('desktop', 'laptop')
                      AND ci.ci_sys_id IS NULL
                    ORDER BY sa.last_active_date DESC NULLS LAST
                `),
                // 14. Per-OS compliance breakdown (ground truth from compliance table)
                client.query(`
                    SELECT cmdb_os_type,
                        COUNT(*) FILTER (WHERE compliance_status = 'compliant')::INT as compliant,
                        COUNT(*) FILTER (WHERE compliance_status = 'version_outdated')::INT as outdated,
                        COUNT(*) FILTER (WHERE compliance_status = 'not_installed')::INT as not_installed,
                        COUNT(*) FILTER (WHERE compliance_status = 'inactive')::INT as inactive,
                        COUNT(*)::INT as total
                    FROM v_s1_compliance_latest
                    WHERE cmdb_os_type IS NOT NULL
                    GROUP BY cmdb_os_type
                `),
            ]);

            const compliance = complianceRes.rows[0] || {};
            const threats = threatRes.rows[0] || {};
            const agentCounts = agentCountsRes.rows[0] || {};
            const syncHealth = syncHealthRes.rows[0] || {};
            const cmdbClass = cmdbClassRes.rows[0] || {};

            const coveragePct = parseFloat(compliance.coverage_pct || "0");
            const versionCompliancePct = parseFloat(compliance.version_compliance_pct || "0");
            const infectedCount = parseInt(threats.infected_agents || "0");
            const totalThreats = parseInt(threats.total_threats || "0");

            const { color, explanation } = this.determineStatus(
                coveragePct, versionCompliancePct, infectedCount, totalThreats
            );

            return {
                compliance_summary: {
                    coverage_pct: coveragePct,
                    version_compliance_pct: versionCompliancePct,
                    total_cmdb_workstations: parseInt(compliance.total_cmdb_workstations || "0"),
                    total_s1_agents_active: parseInt(compliance.total_s1_agents_active || "0"),
                    count_compliant: parseInt(compliance.count_compliant || "0"),
                    count_version_outdated: parseInt(compliance.count_version_outdated || "0"),
                    count_not_installed: parseInt(compliance.count_not_installed || "0"),
                    count_uninstalled: parseInt(compliance.count_uninstalled || "0"),
                    count_decommissioned: parseInt(compliance.count_decommissioned || "0"),
                    count_inactive: parseInt(compliance.count_inactive || "0"),
                    count_unknown: parseInt(compliance.count_unknown || "0"),
                },
                os_distribution: osDistRes.rows.map(r => ({
                    os_type: r.os_type || "unknown",
                    count: parseInt(r.count || "0"),
                })),
                threat_summary: {
                    infected_agents: infectedCount,
                    total_threats: totalThreats,
                    agents_with_threats: parseInt(threats.agents_with_threats || "0"),
                },
                network_status: netStatusRes.rows.map(r => ({
                    status: r.status || "unknown",
                    count: parseInt(r.count || "0"),
                })),
                latest_versions: latestVersionsRes.rows.map(r => ({
                    os_type: r.os_type || "unknown",
                    latest_version: r.latest_version,
                    previous_version: r.previous_version,
                })),
                non_compliant_workstations: nonCompliantRes.rows.map(r => ({
                    cmdb_computer_name: r.cmdb_computer_name || "",
                    cmdb_os_type: r.cmdb_os_type || "",
                    compliance_status: r.compliance_status || "",
                    s1_agent_version: r.s1_agent_version,
                    latest_version_for_os: r.latest_version_for_os,
                    versions_behind: r.versions_behind ? parseInt(r.versions_behind) : null,
                    s1_last_active_date: r.s1_last_active_date,
                })),
                sync_health: {
                    last_run_status: syncHealth.last_run_status || "unknown",
                    last_run_at: syncHealth.last_run_at || "",
                    duration_ms: syncHealth.duration_ms ? parseInt(syncHealth.duration_ms) : null,
                    agents_fetched: syncHealth.agents_fetched ? parseInt(syncHealth.agents_fetched) : null,
                },
                agent_counts: {
                    total: parseInt(agentCounts.total || "0"),
                    active: parseInt(agentCounts.active || "0"),
                    decommissioned: parseInt(agentCounts.decommissioned || "0"),
                    uninstalled: parseInt(agentCounts.uninstalled || "0"),
                    inactive: parseInt(agentCounts.inactive || "0"),
                },
                version_distribution: versionDistRes.rows.map(r => ({
                    version: r.version || "",
                    count: parseInt(r.count || "0"),
                })),
                compliance_history: complianceHistoryRes.rows.map(r => ({
                    month: r.month || "",
                    coverage_pct: parseFloat(r.coverage_pct || "0"),
                    version_compliance_pct: parseFloat(r.version_compliance_pct || "0"),
                    count_compliant: parseInt(r.count_compliant || "0"),
                    count_version_outdated: parseInt(r.count_version_outdated || "0"),
                    count_not_installed: parseInt(r.count_not_installed || "0"),
                    count_inactive: parseInt(r.count_inactive || "0"),
                })),
                site_counts: siteCountsRes.rows.map(r => ({
                    site_name: r.site_name || "Unknown",
                    count: parseInt(r.count || "0"),
                })),
                cmdb_classification: {
                    count_off: parseInt(cmdbClass.count_off || "0"),
                    count_decommissioned: parseInt(cmdbClass.count_decommissioned || "0"),
                    count_cmdb_mismatch: parseInt(cmdbClass.count_cmdb_mismatch || "0"),
                },
                no_cmdb_match_agents: noCmdbMatchRes.rows.map(r => ({
                    cmdb_computer_name: r.cmdb_computer_name || "",
                    cmdb_os_type: r.cmdb_os_type || "",
                    compliance_status: r.compliance_status || "no_cmdb_match",
                    s1_agent_version: r.s1_agent_version,
                    latest_version_for_os: r.latest_version_for_os,
                    versions_behind: r.versions_behind ? parseInt(r.versions_behind) : null,
                    s1_last_active_date: r.s1_last_active_date,
                })),
                per_os_compliance: perOsComplianceRes.rows.map(r => ({
                    cmdb_os_type: (r.cmdb_os_type || "").toLowerCase(),
                    compliant: parseInt(r.compliant || "0"),
                    outdated: parseInt(r.outdated || "0"),
                    not_installed: parseInt(r.not_installed || "0"),
                    inactive: parseInt(r.inactive || "0"),
                    total: parseInt(r.total || "0"),
                })),
                status_color: color,
                status_explanation: explanation,
            };
        } finally {
            client.release();
        }
    }

    private determineStatus(
        coveragePct: number,
        versionCompliancePct: number,
        infectedCount: number,
        totalThreats: number,
    ): { color: string; explanation: string } {
        if (infectedCount > 0) {
            return { color: "Red", explanation: `${infectedCount} infected agent(s) detected — immediate action required` };
        }
        if (coveragePct < 85) {
            return { color: "Red", explanation: `Coverage critically low at ${coveragePct.toFixed(1)}% (threshold: 85%)` };
        }
        if (coveragePct < 90) {
            return { color: "Yellow", explanation: `Coverage below target at ${coveragePct.toFixed(1)}% (target: 95%)` };
        }
        if (versionCompliancePct < 85) {
            return { color: "Yellow", explanation: `Version compliance low at ${versionCompliancePct.toFixed(1)}% (threshold: 85%)` };
        }
        if (coveragePct < 95 || versionCompliancePct < 90) {
            return { color: "Yellow", explanation: `Approaching targets — Coverage: ${coveragePct.toFixed(1)}%, Compliance: ${versionCompliancePct.toFixed(1)}%` };
        }
        return {
            color: "Green",
            explanation: `Endpoint security healthy. Coverage: ${coveragePct.toFixed(1)}%, Compliance: ${versionCompliancePct.toFixed(1)}%, No infections.`,
        };
    }
}

// Singleton
let _instance: SentinelOneMetricsClient | null = null;
export function getSentinelOneMetricsClient(): SentinelOneMetricsClient {
    if (!_instance) {
        _instance = new SentinelOneMetricsClient();
    }
    return _instance;
}
