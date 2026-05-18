"""
Cisco Umbrella PostgreSQL Database Client
==========================================
Replaces live Umbrella API calls with direct PostgreSQL queries
against scheduler-ingested tables. Performance: 50-200ms (vs 3-30s API).

Tables used (all in public schema):
  - umbrella_roaming_computers   (4,950+ devices)
  - umbrella_networks            (2 networks)
  - umbrella_destination_lists   (25 lists)
  - umbrella_policy_categories   (211 categories)

Data is refreshed daily by the scheduler (umbrella_sync.py).
"""

import asyncio
import logging
from typing import Dict, List, Optional

from api.db_pool import DatabasePool
from api.schema import (
    APIResponseModel,
    IssuesCountNGroup,
    StatusNExplanation,
)

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

# Security categories that warrant immediate attention
CRITICAL_CATEGORIES = {
    "Malware", "Command and Control", "Phishing", "Cryptomining",
    "Potentially Harmful", "Dynamic DNS", "Newly Seen Domains",
}


class UmbrellaDBClient:
    """
    Database-backed Umbrella client for MCP tools 1-3.

    Uses the shared DatabasePool singleton (initialized at app startup).
    All queries run against scheduler-ingested tables in the public schema.
    """

    def __init__(self):
        self._pool = DatabasePool.get_instance()

    # ------------------------------------------------------------------
    # SHARED: CMDB Compliance Summary (used by Tool 1 and Tool 2)
    # ------------------------------------------------------------------
    async def _get_compliance_summary(self) -> dict:
        """Fetch latest CMDB compliance summary. Returns empty dict if not yet computed."""
        sql = """
        SELECT total_cmdb_workstations, total_umbrella_devices, total_active_devices,
               count_compliant, count_stale, count_version_outdated,
               count_not_deployed, count_decommissioned, count_inactive, count_unknown,
               coverage_pct, version_compliance_pct, healthy_pct,
               count_windows, count_macos, count_linux, count_other_os
        FROM umbrella_compliance_summary
        ORDER BY generated_at DESC LIMIT 1;
        """
        try:
            results, _ = await self._pool.execute_query_async(sql, timeout_seconds=10)
            if not results:
                return {}
            row = results[0]
            return {
                "total_cmdb_workstations": row["total_cmdb_workstations"] or 0,
                "total_umbrella_devices": row["total_umbrella_devices"] or 0,
                "count_compliant": row["count_compliant"] or 0,
                "count_stale": row["count_stale"] or 0,
                "count_version_outdated": row["count_version_outdated"] or 0,
                "count_not_deployed": row["count_not_deployed"] or 0,
                "count_decommissioned": row["count_decommissioned"] or 0,
                "count_inactive": row["count_inactive"] or 0,
                "count_unknown": row["count_unknown"] or 0,
                "cmdb_coverage_pct": float(row["coverage_pct"] or 0),
                "cmdb_compliance_pct": float(row["version_compliance_pct"] or 0),
                "cmdb_healthy_pct": float(row["healthy_pct"] or 0),
            }
        except Exception as e:
            logger.warning(f"CMDB compliance summary not available: {e}")
            return {}

    async def _get_non_compliant_workstations(self, limit_per_os: int = 200) -> list:
        """Fetch non-compliant workstations sample (per-OS 100 — aggregations have full counts)."""
        sql = """
        WITH ranked_nc AS (
            SELECT *, ROW_NUMBER() OVER (
                PARTITION BY COALESCE(cmdb_os_type, 'unknown')
                ORDER BY days_since_last_sync DESC NULLS LAST
            ) AS rn
            FROM v_umb_non_compliant_workstations
        )
        SELECT cmdb_computer_name, cmdb_os_type, cmdb_department,
               compliance_status::TEXT, compliance_detail,
               umbrella_agent_version, latest_version_for_os, versions_behind,
               days_since_last_sync, match_method, match_confidence
        FROM ranked_nc WHERE rn <= %s;
        """
        try:
            results, _ = await self._pool.execute_query_async(sql, params=(limit_per_os,), timeout_seconds=30)
            return [dict(r) for r in results] if results else []
        except Exception as e:
            logger.warning(f"Non-compliant workstations query failed: {e}")
            return []

    async def _get_per_os_aggregation(self) -> list:
        """Per-OS version compliance aggregation (complete summary for LLM)."""
        sql = """
        SELECT COALESCE(umbrella_os_type::text, cmdb_os_type) AS os,
            umbrella_agent_version AS version,
            compliance_status::TEXT AS status,
            COUNT(*) AS device_count
        FROM umbrella_cmdb_compliance
        WHERE umbrella_agent_version IS NOT NULL AND umbrella_agent_version != ''
        GROUP BY 1, 2, 3
        ORDER BY device_count DESC
        """
        try:
            results, _ = await self._pool.execute_query_async(sql, timeout_seconds=10)
            return [dict(r) for r in results] if results else []
        except Exception as e:
            logger.warning(f"Per-OS aggregation query failed: {e}")
            return []

    async def _get_department_aggregation(self) -> list:
        """Per-department compliance aggregation (complete for LLM)."""
        sql = """
        SELECT cmdb_department AS department,
            compliance_status::TEXT AS status,
            COUNT(*) AS device_count
        FROM umbrella_cmdb_compliance
        WHERE cmdb_department IS NOT NULL AND cmdb_department != ''
        GROUP BY 1, 2
        ORDER BY device_count DESC
        """
        try:
            results, _ = await self._pool.execute_query_async(sql, timeout_seconds=10)
            return [dict(r) for r in results] if results else []
        except Exception as e:
            logger.warning(f"Department aggregation query failed: {e}")
            return []

    # ------------------------------------------------------------------
    # TOOL 1: Security Summary (DB-backed)
    # ------------------------------------------------------------------
    async def get_security_summary(self, lookback_days: int = 7) -> APIResponseModel:
        """
        Fetch organization-wide DNS security posture from PostgreSQL.

        Replaces 4 sequential API calls (deployments, networks, dest lists, categories)
        with a single CTE query. Performance: 50-200ms vs 5-15s.
        """
        logger.info(f"=> [UMBRELLA-DB] Security summary (lookback={lookback_days}d)")

        sql = """
        WITH device_stats AS (
            SELECT
                COUNT(*) as total_endpoints,
                COUNT(*) FILTER (WHERE is_active = true) as active_endpoints,
                COUNT(*) FILTER (WHERE is_active = false) as inactive_endpoints,
                ROUND(100.0 * COUNT(*) FILTER (WHERE is_active = true) / NULLIF(COUNT(*), 0), 2) as endpoint_coverage_pct,
                COUNT(*) FILTER (
                    WHERE raw_payload->>'swgStatus' IN ('Protected', 'protected', 'on', 'enabled')
                ) as swg_protected,
                ROUND(100.0 * COUNT(*) FILTER (
                    WHERE raw_payload->>'swgStatus' IN ('Protected', 'protected', 'on', 'enabled')
                ) / NULLIF(COUNT(*), 0), 2) as swg_coverage_pct,
                COUNT(*) FILTER (WHERE raw_payload->>'status' = 'Encrypted') as status_encrypted,
                COUNT(*) FILTER (WHERE raw_payload->>'status' = 'Off') as status_off,
                COUNT(*) FILTER (WHERE raw_payload->>'status' = 'Transparent') as status_transparent,
                COUNT(*) FILTER (WHERE raw_payload->>'status' = 'Open') as status_open,
                -- Enriched: SWG breakdown
                COUNT(*) FILTER (WHERE raw_payload->>'swgStatus' = 'Off') as swg_off,
                COUNT(*) FILTER (WHERE raw_payload->>'swgStatus' NOT IN ('Protected', 'protected', 'on', 'enabled', 'Off') OR raw_payload->>'swgStatus' IS NULL) as swg_na,
                -- Enriched: Staleness buckets
                COUNT(*) FILTER (WHERE last_sync >= NOW() - INTERVAL '24 hours') as synced_24h,
                COUNT(*) FILTER (WHERE last_sync < NOW() - INTERVAL '30 days') as stale_over_30d,
                -- Enriched: Protection drift
                COUNT(*) FILTER (
                    WHERE raw_payload->>'lastSyncStatus' = 'Encrypted'
                    AND raw_payload->>'status' != 'Encrypted'
                ) as protection_lost_count,
                -- Enriched: OS version breakdown
                COUNT(*) FILTER (WHERE raw_payload->>'osVersionName' LIKE 'Windows 11%%') as os_win11,
                COUNT(*) FILTER (WHERE raw_payload->>'osVersionName' LIKE 'Windows 10%%') as os_win10
            FROM umbrella_roaming_computers
        ),
        network_stats AS (
            SELECT COUNT(*) as protected_networks
            FROM umbrella_networks
        ),
        block_stats AS (
            SELECT
                COUNT(*) as dns_block_lists,
                COALESCE(SUM(destination_count), 0) as blocked_domains_total
            FROM umbrella_destination_lists
            WHERE access = 'block' OR LOWER(name) LIKE '%%block%%'
        ),
        cat_stats AS (
            SELECT
                COUNT(*) as total_categories,
                COUNT(*) FILTER (WHERE category_type = 'security') as security_categories_count,
                COUNT(*) FILTER (WHERE category_type = 'content') as content_categories_count
            FROM umbrella_policy_categories
        )
        SELECT
            d.total_endpoints, d.active_endpoints, d.inactive_endpoints,
            d.endpoint_coverage_pct, d.swg_protected, d.swg_coverage_pct,
            d.status_encrypted, d.status_off, d.status_transparent, d.status_open,
            d.swg_off, d.swg_na, d.synced_24h, d.stale_over_30d,
            d.protection_lost_count, d.os_win11, d.os_win10,
            n.protected_networks,
            b.dns_block_lists, b.blocked_domains_total,
            c.total_categories, c.security_categories_count, c.content_categories_count
        FROM device_stats d, network_stats n, block_stats b, cat_stats c;
        """

        try:
            results, runtime_ms = await self._pool.execute_query_async(sql, timeout_seconds=30)
            logger.info(f"=> [UMBRELLA-DB] Security summary query: {runtime_ms:.1f}ms")

            if not results:
                return APIResponseModel(
                    status="error",
                    projectName_fromUser="Demo (Organization-wide)",
                    errorMsg="No data — run scheduler sync first",
                    projectsData=None,
                    totalProjectCount=0,
                    issueCount=None,
                    statusNExplanation=None,
                )

            row = results[0]
            total_endpoints = row["total_endpoints"] or 0
            active_endpoints = row["active_endpoints"] or 0
            inactive_endpoints = row["inactive_endpoints"] or 0
            coverage_pct = float(row["endpoint_coverage_pct"] or 0)
            swg_protected = row["swg_protected"] or 0
            swg_coverage_pct = float(row["swg_coverage_pct"] or 0)
            status_off = row["status_off"] or 0
            protected_networks = row["protected_networks"] or 0
            dns_block_lists = row["dns_block_lists"] or 0
            blocked_domains_total = int(row["blocked_domains_total"] or 0)
            total_categories = row["total_categories"] or 0
            security_categories_count = row["security_categories_count"] or 0
            content_categories_count = row["content_categories_count"] or 0

            # Enriched fields
            swg_off = row["swg_off"] or 0
            swg_na = row["swg_na"] or 0
            synced_24h = row["synced_24h"] or 0
            stale_over_30d = row["stale_over_30d"] or 0
            protection_lost_count = row["protection_lost_count"] or 0
            os_win11 = row["os_win11"] or 0
            os_win10 = row["os_win10"] or 0

            status_counts = {
                "Encrypted": row["status_encrypted"] or 0,
                "Off": status_off,
                "Transparent": row["status_transparent"] or 0,
                "Open": row["status_open"] or 0,
                "Other": max(0, total_endpoints - (row["status_encrypted"] or 0) - status_off - (row["status_transparent"] or 0) - (row["status_open"] or 0)),
            }

            # Color status logic (identical to umbrella_api.py)
            off_pct = (status_off / total_endpoints * 100) if total_endpoints > 0 else 0.0

            if coverage_pct < 95.0 or swg_coverage_pct < 80.0 or off_pct > 10:
                status_color = "Red"
                explanation = (
                    f"Protection gaps: {coverage_pct:.1f}% coverage (target 95%), "
                    f"SWG {swg_coverage_pct:.1f}% ({swg_protected} protected, {swg_off} off, {swg_na} N/A). "
                    f"{status_off} devices in Off state ({off_pct:.1f}%)."
                )
                if protection_lost_count > 0:
                    explanation += f" {protection_lost_count} devices show protection drift (Encrypted→Off)."
                if stale_over_30d > 0:
                    explanation += f" {stale_over_30d} devices stale >30 days."
            elif coverage_pct < 98.0 or swg_coverage_pct < 90.0 or off_pct > 5:
                status_color = "Yellow"
                explanation = (
                    f"Minor gaps: {coverage_pct:.1f}% coverage, "
                    f"SWG {swg_coverage_pct:.1f}% ({swg_protected} protected, {swg_off} off). "
                    f"{status_off} devices need attention."
                )
                if stale_over_30d > 0:
                    explanation += f" {stale_over_30d} devices stale >30 days — investigate."
            else:
                status_color = "Green"
                explanation = (
                    f"Strong posture: {coverage_pct:.1f}% coverage, "
                    f"SWG {swg_coverage_pct:.1f}% ({swg_protected} protected). "
                    f"{protected_networks} networks, {blocked_domains_total} domains blocked."
                )

            # Fetch CMDB compliance summary + aggregations (non-blocking, graceful fallback)
            compliance, per_os_agg, dept_agg = await asyncio.gather(
                self._get_compliance_summary(),
                self._get_per_os_aggregation(),
                self._get_department_aggregation(),
            )

            return APIResponseModel(
                status="success",
                projectName_fromUser="Demo (Organization-wide)",
                projectsData={
                    "organization_summary": {
                        "lookback_days": lookback_days,
                        "total_endpoints": total_endpoints,
                        "active_endpoints": active_endpoints,
                        "inactive_endpoints": inactive_endpoints,
                        "endpoint_coverage_percent": coverage_pct,
                        "swg_protected_endpoints": swg_protected,
                        "swg_coverage_percent": swg_coverage_pct,
                        "protected_networks": protected_networks,
                        "dns_block_lists": dns_block_lists,
                        "blocked_domains_total": blocked_domains_total,
                        "policy_categories_total": total_categories,
                        "security_categories_count": security_categories_count,
                        "status_distribution": status_counts,
                        # Enriched fields
                        "swg_off": swg_off,
                        "swg_na": swg_na,
                        "swg_distribution": {"protected": swg_protected, "off": swg_off, "na": swg_na},
                        "synced_24h": synced_24h,
                        "stale_over_30d": stale_over_30d,
                        "protection_lost_count": protection_lost_count,
                        "os_version_summary": {"windows_11": os_win11, "windows_10": os_win10, "macos": max(0, total_endpoints - os_win11 - os_win10)},
                        "content_categories_count": content_categories_count,
                        # CMDB compliance (empty dict if not yet computed)
                        "cmdb_compliance": compliance,
                    },
                    "aggregations": {
                        "per_os_version_compliance": per_os_agg,
                        "per_department_compliance": dept_agg,
                    },
                },
                totalProjectCount=1,
                issueCount=IssuesCountNGroup(
                    total_count_dict={
                        "total_endpoints": total_endpoints,
                        "active_endpoints": active_endpoints,
                        "endpoint_coverage_percent": coverage_pct,
                        "blocked_domains_total": blocked_domains_total,
                        "protected_networks": protected_networks,
                        "swg_off": swg_off,
                        "stale_over_30d": stale_over_30d,
                        "protection_lost_count": protection_lost_count,
                    },
                    project_level_counts=None,
                ),
                statusNExplanation=[
                    StatusNExplanation(
                        status=status_color,
                        explanation=explanation,
                        grade=None,
                        metric_name="DNS Security Posture",
                    )
                ],
            )

        except Exception as e:
            logger.error(f"❌ [UMBRELLA-DB] Security summary failed: {e}", exc_info=True)
            return APIResponseModel(
                status="error",
                projectName_fromUser="Demo (Organization-wide)",
                errorMsg=f"Database query failed: {e}",
                projectsData=None,
                totalProjectCount=0,
                issueCount=None,
                statusNExplanation=None,
            )

    # ------------------------------------------------------------------
    # TOOL 2: Deployment Coverage (DB-backed)
    # ------------------------------------------------------------------
    async def get_deployment_coverage(self, include_device_details: bool = False) -> APIResponseModel:
        """
        Fetch endpoint deployment coverage and version compliance from PostgreSQL.

        Replaces paginated API calls (up to 50 pages) with a single query.
        Performance: 50-200ms vs 3-10s.
        """
        logger.info(f"=> [UMBRELLA-DB] Deployment coverage (details={include_device_details})")

        # Summary query: counts, OS dist, version dist, compliance
        summary_sql = """
        WITH latest_version AS (
            SELECT agent_version as latest_version
            FROM umbrella_roaming_computers
            WHERE agent_version IS NOT NULL AND agent_version != ''
            GROUP BY agent_version
            ORDER BY string_to_array(
                regexp_replace(agent_version, '[^0-9.]', '', 'g'), '.'
            )::int[] DESC NULLS LAST
            LIMIT 1
        ),
        device_agg AS (
            SELECT
                COUNT(*) as total,
                COUNT(*) FILTER (WHERE is_active = true) as active_count,
                COUNT(*) FILTER (WHERE raw_payload->>'status' = 'Encrypted') as status_encrypted,
                COUNT(*) FILTER (WHERE raw_payload->>'status' = 'Off') as status_off,
                COUNT(*) FILTER (WHERE raw_payload->>'status' = 'Transparent') as status_transparent,
                COUNT(*) FILTER (WHERE raw_payload->>'status' = 'Open') as status_open,
                COUNT(*) FILTER (WHERE agent_version = lv.latest_version) as on_latest,
                -- Enriched
                COUNT(*) FILTER (WHERE raw_payload->>'osVersionName' LIKE 'Windows 11%%') as os_win11,
                COUNT(*) FILTER (WHERE raw_payload->>'osVersionName' LIKE 'Windows 10%%') as os_win10,
                COUNT(*) FILTER (WHERE last_sync >= NOW() - INTERVAL '24 hours') as synced_24h,
                COUNT(*) FILTER (WHERE last_sync < NOW() - INTERVAL '30 days') as stale_over_30d,
                lv.latest_version
            FROM umbrella_roaming_computers r
            CROSS JOIN latest_version lv
            GROUP BY lv.latest_version
        ),
        os_dist AS (
            SELECT os_type::text as os_name, COUNT(*) as cnt
            FROM umbrella_roaming_computers
            WHERE os_type IS NOT NULL
            GROUP BY os_type
            ORDER BY cnt DESC
            LIMIT 5
        ),
        ver_dist AS (
            SELECT agent_version as ver, COUNT(*) as cnt
            FROM umbrella_roaming_computers
            WHERE agent_version IS NOT NULL AND agent_version != ''
            GROUP BY agent_version
            ORDER BY cnt DESC
            LIMIT 3
        ),
        network_count AS (
            SELECT COUNT(*) as net_count FROM umbrella_networks
        )
        SELECT
            d.total, d.active_count, d.status_encrypted, d.status_off,
            d.status_transparent, d.status_open, d.on_latest, d.latest_version,
            d.os_win11, d.os_win10, d.synced_24h, d.stale_over_30d,
            nc.net_count,
            (SELECT json_object_agg(os_name, cnt) FROM os_dist) as os_distribution,
            (SELECT json_object_agg(ver, cnt) FROM ver_dist) as version_distribution
        FROM device_agg d, network_count nc;
        """

        try:
            results, runtime_ms = await self._pool.execute_query_async(summary_sql, timeout_seconds=30)
            logger.info(f"=> [UMBRELLA-DB] Deployment summary query: {runtime_ms:.1f}ms")

            if not results:
                return APIResponseModel(
                    status="error",
                    projectName_fromUser="Demo (All Endpoints)",
                    errorMsg="No data — run scheduler sync first",
                    projectsData=None,
                    totalProjectCount=0,
                    issueCount=None,
                    statusNExplanation=None,
                )

            row = results[0]
            total = row["total"] or 0
            active_count = row["active_count"] or 0
            latest_version = row["latest_version"] or "unknown"
            on_latest = row["on_latest"] or 0

            coverage_pct = round((active_count / total) * 100, 2) if total > 0 else 0.0
            version_compliance_pct = round((on_latest / total) * 100, 2) if total > 0 else 0.0

            status_counts = {
                "Encrypted": row["status_encrypted"] or 0,
                "Off": row["status_off"] or 0,
                "Transparent": row["status_transparent"] or 0,
                "Open": row["status_open"] or 0,
                "Other": max(0, total - (row["status_encrypted"] or 0) - (row["status_off"] or 0) - (row["status_transparent"] or 0) - (row["status_open"] or 0)),
            }
            os_distribution = row["os_distribution"] or {}
            version_distribution = row["version_distribution"] or {}

            # Enriched fields
            os_win11 = row["os_win11"] or 0
            os_win10 = row["os_win10"] or 0
            synced_24h = row["synced_24h"] or 0
            stale_over_30d = row["stale_over_30d"] or 0

            # Color status
            if coverage_pct < 95.0 or version_compliance_pct < 87.0:
                status_color = "Red"
                explanation = (
                    f"Critical gaps: {coverage_pct:.1f}% coverage "
                    f"({active_count}/{total} active), "
                    f"{version_compliance_pct:.1f}% version compliance ({on_latest} on {latest_version}). "
                    f"Fleet: {os_win11} Win11, {os_win10} Win10, {max(0, total - os_win11 - os_win10)} macOS/other."
                )
                if stale_over_30d > 0:
                    explanation += f" {stale_over_30d} devices stale >30 days."
            elif version_compliance_pct < 90.0:
                status_color = "Yellow"
                explanation = (
                    f"Coverage OK ({coverage_pct:.1f}%) but version compliance low "
                    f"({version_compliance_pct:.1f}%). "
                    f"{total - on_latest} devices need updates to {latest_version}."
                )
            else:
                status_color = "Green"
                explanation = (
                    f"Healthy: {coverage_pct:.1f}% coverage, "
                    f"{version_compliance_pct:.1f}% compliance "
                    f"across {total} endpoints. {synced_24h} synced within 24h."
                )

            # Fetch CMDB compliance summary
            compliance = await self._get_compliance_summary()

            summary_data = {
                "total_endpoints": total,
                "active_endpoints": active_count,
                "inactive_endpoints": total - active_count,
                "coverage_percent": coverage_pct,
                "version_compliance_percent": version_compliance_pct,
                "latest_client_version": latest_version,
                "status_distribution": status_counts,
                "os_distribution": os_distribution,
                "version_distribution": version_distribution,
                "network_count": row["net_count"] or 0,
                # Enriched
                "os_win11": os_win11,
                "os_win10": os_win10,
                "synced_24h": synced_24h,
                "stale_over_30d": stale_over_30d,
                # CMDB compliance
                "cmdb_compliance": compliance,
            }

            if include_device_details:
                # Fetch CMDB-backed non-compliant workstations (preferred)
                # Falls back to raw device query if compliance view is empty
                nc_rows = await self._get_non_compliant_workstations(limit_per_os=100)

                if nc_rows:
                    device_headers = ["cmdb_computer_name", "cmdb_os_type", "cmdb_department",
                                      "compliance_status", "compliance_detail",
                                      "umbrella_agent_version", "latest_version_for_os",
                                      "versions_behind", "days_since_last_sync",
                                      "match_method", "match_confidence"]
                    device_rows = nc_rows
                else:
                    # Fallback: raw device query (no CMDB compliance yet)
                    device_sql = """
                    WITH latest_version AS (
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
                        COALESCE(LEFT(r.name, 50), 'Unknown') as name,
                        COALESCE(r.os_type::text, 'Unknown') as os,
                        COALESCE(r.raw_payload->>'status', 'Unknown') as status,
                        COALESCE(r.agent_version, 'Unknown') as client_version,
                        COALESCE(TO_CHAR(r.last_sync, 'YYYY-MM-DD"T"HH24:MI:SS'), '—') as last_sync,
                        COALESCE(r.raw_payload->>'osVersionName', 'Unknown') as os_version_name,
                        COALESCE(r.raw_payload->>'swgStatus', 'Unknown') as swg_status,
                        COALESCE(EXTRACT(DAY FROM (NOW() - r.last_sync))::int, -1) as days_since_sync
                    FROM umbrella_roaming_computers r
                    CROSS JOIN latest_version lv
                    WHERE r.agent_version != lv.latest_version OR r.is_active = false
                    ORDER BY r.last_sync ASC NULLS FIRST
                    LIMIT 100;
                    """
                    device_results, device_ms = await self._pool.execute_query_async(device_sql, timeout_seconds=30)
                    logger.info(f"=> [UMBRELLA-DB] Device details fallback: {device_ms:.1f}ms, {len(device_results)} rows")
                    device_headers = ["name", "os", "status", "client_version", "last_sync", "os_version_name", "swg_status", "days_since_sync"]
                    device_rows = [dict(r) for r in device_results]

                projects_data = {
                    "format": "table",
                    "headers": device_headers,
                    "rows": device_rows,
                    "summary": summary_data,
                }
            else:
                projects_data = {"deployment_coverage": summary_data}

            # Add per-OS + department aggregations (complete, no sampling)
            per_os_agg = await self._get_per_os_aggregation()
            dept_agg = await self._get_department_aggregation()
            projects_data["aggregations"] = {
                "per_os_version_compliance": per_os_agg,
                "per_department_compliance": dept_agg,
            }

            return APIResponseModel(
                status="success",
                projectName_fromUser="Demo (All Endpoints)",
                projectsData=projects_data,
                totalProjectCount=total,
                issueCount=IssuesCountNGroup(
                    total_count_dict={
                        "total_endpoints": total,
                        "active": active_count,
                        "inactive": total - active_count,
                        "coverage_percent": coverage_pct,
                        "version_compliance_percent": version_compliance_pct,
                    },
                    project_level_counts=None,
                ),
                statusNExplanation=[
                    StatusNExplanation(
                        status=status_color,
                        explanation=explanation,
                        grade=None,
                        metric_name="Endpoint Coverage & Compliance",
                    )
                ],
            )

        except Exception as e:
            logger.error(f"❌ [UMBRELLA-DB] Deployment coverage failed: {e}", exc_info=True)
            return APIResponseModel(
                status="error",
                projectName_fromUser="Demo (All Endpoints)",
                errorMsg=f"Database query failed: {e}",
                projectsData=None,
                totalProjectCount=0,
                issueCount=None,
                statusNExplanation=None,
            )

    # ------------------------------------------------------------------
    # TOOL 3: Top Threats — Block Lists + Categories (DB-backed)
    # ------------------------------------------------------------------
    async def get_top_threats(self, lookback_days: int = 7, limit: int = 10) -> APIResponseModel:
        """
        Fetch block list analysis and security category configuration from PostgreSQL.

        Since we no longer investigate individual domains via Investigate API,
        this returns block list summaries and security category configuration.
        Performance: 50-200ms vs 10-30s (API did per-domain enrichment).
        """
        logger.info(f"=> [UMBRELLA-DB] Top threats (lookback={lookback_days}d, limit={limit})")

        # All destination lists (block + allow + policy)
        block_list_sql = """
        SELECT
            name,
            access,
            COALESCE(destination_count, 0) as destination_count,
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
        """

        # All categories (security + content + other)
        categories_sql = """
        SELECT
            label as name,
            umbrella_category_id as id,
            category_type,
            COALESCE(description, '') as description
        FROM umbrella_policy_categories
        ORDER BY category_type, label;
        """

        try:
            # Run both queries in parallel via sequential async
            block_results, block_ms = await self._pool.execute_query_async(block_list_sql, timeout_seconds=30)
            cat_results, cat_ms = await self._pool.execute_query_async(categories_sql, timeout_seconds=30)
            logger.info(f"=> [UMBRELLA-DB] Block lists: {block_ms:.1f}ms ({len(block_results)} rows), Categories: {cat_ms:.1f}ms ({len(cat_results)} rows)")

            # Separate by type
            all_lists = []
            for bl in block_results:
                all_lists.append({
                    "name": bl["name"],
                    "destination_count": bl["destination_count"],
                    "domain_count": bl["domain_count"],
                    "url_count": bl["url_count"],
                    "ip_count": bl["ip_count"],
                    "is_global": bl["is_global"],
                    "access": bl["access"],
                    "list_type": bl["list_type"],
                })

            block_lists = [bl for bl in all_lists if bl["list_type"] == "block"]
            allow_lists = [bl for bl in all_lists if bl["list_type"] == "allow"]
            policy_lists = [bl for bl in all_lists if bl["list_type"] == "policy"]
            total_blocked_domains = sum(bl["destination_count"] for bl in block_lists)
            total_allowed_domains = sum(bl["destination_count"] for bl in allow_lists)

            # Categories by type
            security_cats = [c for c in cat_results if c["category_type"] == "security"]
            content_cats = [c for c in cat_results if c["category_type"] == "content"]

            # Detect critical categories
            critical_categories_found = set()
            for cat in security_cats:
                if cat["name"] in CRITICAL_CATEGORIES:
                    critical_categories_found.add(cat["name"])

            # Build table — include all lists with type column
            table_headers = ["list_name", "list_type", "destination_count", "domain_count", "url_count", "ip_count", "is_global"]
            table_rows = [
                {
                    "list_name": bl["name"],
                    "list_type": bl["list_type"],
                    "destination_count": bl["destination_count"],
                    "domain_count": bl["domain_count"],
                    "url_count": bl["url_count"],
                    "ip_count": bl["ip_count"],
                    "is_global": "Yes" if bl["is_global"] else "No",
                }
                for bl in all_lists[:limit]
            ]

            # Color status
            if len(critical_categories_found) > 5:
                status_color = "Red"
                explanation = (
                    f"{len(critical_categories_found)} critical categories active "
                    f"({', '.join(sorted(critical_categories_found)[:4])}...). "
                    f"{total_blocked_domains} domains blocked across {len(block_lists)} block lists. "
                    f"{len(all_lists)} total destination lists ({len(block_lists)} block, "
                    f"{len(allow_lists)} allow, {len(policy_lists)} policy). "
                    f"{len(cat_results)} categories ({len(security_cats)} security, "
                    f"{len(content_cats)} content)."
                )
            elif len(critical_categories_found) >= 1:
                status_color = "Yellow"
                explanation = (
                    f"{len(critical_categories_found)} critical categories: "
                    f"{', '.join(sorted(critical_categories_found))}. "
                    f"{total_blocked_domains} domains in {len(block_lists)} block lists, "
                    f"{total_allowed_domains} in {len(allow_lists)} allow lists. "
                    f"Review periodically."
                )
            else:
                status_color = "Green"
                explanation = (
                    f"DNS posture healthy: {total_blocked_domains} domains blocked, "
                    f"no critical threat categories. "
                    f"{len(all_lists)} destination lists configured."
                )

            # Block list summary one-liner
            block_list_summary = ", ".join(
                f"{bl['name']}: {bl['destination_count']} destinations"
                for bl in block_lists[:5]
            )

            return APIResponseModel(
                status="success",
                projectName_fromUser="Demo (Organization-wide)",
                projectsData={
                    "format": "table",
                    "headers": table_headers,
                    "rows": table_rows,
                    "summary": {
                        "lookback_days": lookback_days,
                        "block_lists": block_list_summary,
                        "total_blocked_domains": total_blocked_domains,
                        "total_block_lists": len(block_lists),
                        "total_allow_lists": len(allow_lists),
                        "total_allowed_domains": total_allowed_domains,
                        "total_policy_lists": len(policy_lists),
                        "total_destination_lists": len(all_lists),
                        "critical_categories": sorted(critical_categories_found),
                        "security_categories_count": len(security_cats),
                        "content_categories_count": len(content_cats),
                        "total_categories": len(cat_results),
                    },
                },
                totalProjectCount=1,
                issueCount=IssuesCountNGroup(
                    total_count_dict={
                        "total_blocked_domains": total_blocked_domains,
                        "total_allowed_domains": total_allowed_domains,
                        "total_destination_lists": len(all_lists),
                        "block_lists": len(block_lists),
                        "allow_lists": len(allow_lists),
                        "critical_categories": len(critical_categories_found),
                        "security_categories": len(security_cats),
                        "content_categories": len(content_cats),
                        "high_dga_domains": 0,
                    },
                    project_level_counts=None,
                ),
                statusNExplanation=[
                    StatusNExplanation(
                        status=status_color,
                        explanation=explanation,
                        grade=None,
                        metric_name="DNS Threat Activity",
                    )
                ],
            )

        except Exception as e:
            logger.error(f"❌ [UMBRELLA-DB] Top threats failed: {e}", exc_info=True)
            return APIResponseModel(
                status="error",
                projectName_fromUser="Demo (Organization-wide)",
                errorMsg=f"Database query failed: {e}",
                projectsData=None,
                totalProjectCount=0,
                issueCount=None,
                statusNExplanation=None,
            )
