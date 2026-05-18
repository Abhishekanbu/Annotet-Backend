"""
api/sentinelone_db.py
SentinelOne Database Client for MCP Tools

Queries the sentinelone_* tables (populated by scheduler sync handler)
to provide endpoint security posture data via MCP tools.

All queries use the shared DatabasePool singleton.
Performance: 50-200ms per query (vs N/A — no direct S1 API calls).

Tables used (all in public schema):
  - sentinelone_agents              (endpoint inventory)
  - sentinelone_compliance_summary  (CMDB compliance snapshots)
  - sentinelone_sync_runs           (sync health / audit)
  - v_s1_latest_versions            (view: latest GA versions per OS)
  - v_s1_non_compliant_workstations (view: non-compliant endpoints)

Data is refreshed daily by the scheduler (sentinelone_sync.py).
"""

import asyncio
import logging
from typing import Any, Optional

from api.db_pool import DatabasePool
from api.schema import (
    APIResponseModel,
    IssuesCountNGroup,
    StatusNExplanation,
)

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)


class SentinelOneDBClient:
    """
    Database-backed SentinelOne client for MCP tools.

    Uses the shared DatabasePool singleton (initialized at app startup).
    All queries run against scheduler-ingested tables.
    """

    def __init__(self):
        self._pool = DatabasePool.get_instance()

    # ------------------------------------------------------------------
    # TOOL 1: Endpoint Security Posture (DB-backed)
    # ------------------------------------------------------------------
    async def get_endpoint_security_posture(self, lookback_days: int = 7) -> APIResponseModel:
        """
        Fetch organization-wide endpoint security posture.

        Runs 9 queries via the DB pool to gather:
        1. Compliance summary (latest run)
        2. OS distribution
        3. Threat summary (infected agents)
        4. Network status distribution
        5. Latest GA versions per OS
        6. Non-compliant workstations (top 20)
        7. Sync health (latest run status)
        8. Agent counts (total/active)
        9. Version distribution (top 10)

        Returns:
            APIResponseModel with compliance, threat, and posture data.
        """
        logger.info("=> [S1-DB] Endpoint security posture query")

        try:
            # 1. Compliance summary — latest successful sync run
            compliance_sql = """
                SELECT cs.*, sr.run_mode, sr.started_at as run_started_at, sr.status as run_status
                FROM sentinelone_compliance_summary cs
                JOIN sentinelone_sync_runs sr ON sr.id = cs.sync_run_id
                WHERE sr.status IN ('success', 'partial_success')
                ORDER BY cs.generated_at DESC
                LIMIT 1
            """

            # 2. OS distribution of active agents
            os_dist_sql = """
                SELECT os_type::TEXT, COUNT(*) as count
                FROM sentinelone_agents
                WHERE is_active = TRUE AND NOT is_decommissioned
                GROUP BY os_type
                ORDER BY count DESC
            """

            # 3. Threat summary — infected endpoints and active threats
            threat_sql = """
                SELECT
                    COUNT(*) FILTER (WHERE infected = TRUE) as infected_count,
                    COALESCE(SUM(threat_count), 0) as total_threats,
                    COUNT(*) FILTER (WHERE threat_count > 0) as agents_with_threats
                FROM sentinelone_agents
                WHERE is_active = TRUE AND NOT is_decommissioned
            """

            # 4. Network status distribution
            net_sql = """
                SELECT network_status::TEXT, COUNT(*) as count
                FROM sentinelone_agents
                WHERE is_active = TRUE AND NOT is_decommissioned
                GROUP BY network_status
                ORDER BY count DESC
            """

            # 5. Latest GA versions per OS type (inline dedup — v_s1_latest_versions may not exist)
            version_sql = """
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
            """

            # 6. Non-compliant workstations (per-OS 100 sample — aggregations have full counts)
            noncompliant_sql = """
                WITH ranked_nc AS (
                    SELECT *, ROW_NUMBER() OVER (
                        PARTITION BY cmdb_os_type
                        ORDER BY
                            CASE compliance_status
                                WHEN 'version_outdated' THEN 0
                                WHEN 'not_installed' THEN 1
                                ELSE 2
                            END,
                            s1_last_active_date DESC NULLS LAST
                    ) AS rn
                    FROM v_s1_non_compliant_workstations
                )
                SELECT cmdb_computer_name, cmdb_os_type, compliance_status::TEXT,
                       s1_agent_version, latest_version_for_os, versions_behind,
                       s1_last_active_date, evaluated_at
                FROM ranked_nc WHERE rn <= 200
            """

            # 11. Per-OS compliance aggregation (complete summary for LLM)
            per_os_agg_sql = """
                SELECT cmdb_os_type AS os,
                    s1_agent_version AS version,
                    compliance_status::TEXT AS status,
                    versions_behind,
                    COUNT(*) AS device_count
                FROM sentinelone_cmdb_compliance
                WHERE s1_agent_version IS NOT NULL
                GROUP BY 1, 2, 3, 4
                ORDER BY 1, device_count DESC
            """

            # 7. Sync health — latest run status
            sync_sql = """
                SELECT id, run_mode::TEXT, status::TEXT, started_at, completed_at,
                       duration_ms, total_agents_fetched, new_agents_inserted,
                       agents_updated, agents_deactivated, versions_fetched,
                       state_violations_raised, error_message
                FROM sentinelone_sync_runs
                ORDER BY started_at DESC
                LIMIT 1
            """

            # 8. Agent counts — total, active, decommissioned, etc.
            agent_count_sql = """
                SELECT
                    COUNT(*) as total_agents,
                    COUNT(*) FILTER (WHERE is_active = TRUE AND NOT is_decommissioned) as active_agents,
                    COUNT(*) FILTER (WHERE is_decommissioned = TRUE) as decommissioned_agents,
                    COUNT(*) FILTER (WHERE is_uninstalled = TRUE) as uninstalled_agents,
                    COUNT(*) FILTER (WHERE is_active = FALSE AND NOT is_decommissioned AND NOT is_uninstalled) as inactive_agents
                FROM sentinelone_agents
            """

            # 9. Version distribution — top 10 agent versions
            ver_dist_sql = """
                SELECT agent_version, COUNT(*) as count
                FROM sentinelone_agents
                WHERE is_active = TRUE AND NOT is_decommissioned AND agent_version IS NOT NULL
                GROUP BY agent_version
                ORDER BY count DESC
                LIMIT 10
            """

            # 10. Compliance history — 6-month trend data
            history_sql = """
                SELECT DISTINCT ON (DATE_TRUNC('month', cs.generated_at))
                    DATE_TRUNC('month', cs.generated_at)::DATE as month,
                    cs.coverage_pct, cs.version_compliance_pct,
                    cs.count_compliant, cs.count_version_outdated, cs.count_not_installed
                FROM sentinelone_compliance_summary cs
                JOIN sentinelone_sync_runs sr ON sr.id = cs.sync_run_id
                WHERE sr.status IN ('success', 'partial_success')
                  AND cs.generated_at >= NOW() - INTERVAL '6 months'
                ORDER BY DATE_TRUNC('month', cs.generated_at) DESC, cs.generated_at DESC
                LIMIT 6
            """

            # Run all 11 queries in parallel (~100-200ms total vs ~1s sequential)
            results = await asyncio.gather(
                self._pool.execute_query_async(compliance_sql, timeout_seconds=30),
                self._pool.execute_query_async(os_dist_sql, timeout_seconds=30),
                self._pool.execute_query_async(threat_sql, timeout_seconds=30),
                self._pool.execute_query_async(net_sql, timeout_seconds=30),
                self._pool.execute_query_async(version_sql, timeout_seconds=30),
                self._pool.execute_query_async(noncompliant_sql, timeout_seconds=30),
                self._pool.execute_query_async(sync_sql, timeout_seconds=30),
                self._pool.execute_query_async(agent_count_sql, timeout_seconds=30),
                self._pool.execute_query_async(ver_dist_sql, timeout_seconds=30),
                self._pool.execute_query_async(history_sql, timeout_seconds=30),
                self._pool.execute_query_async(per_os_agg_sql, timeout_seconds=30),
            )

            (compliance_rows, _), (os_dist_rows, _), (threat_rows, _), \
                (net_rows, _), (version_rows, _), (noncompliant_rows, _), \
                (sync_rows, _), (agent_count_rows, _), (ver_dist_rows, _), \
                (history_rows, _), (per_os_agg_rows, _) = results

            # ----------------------------------------------------------
            # Build structured response
            # ----------------------------------------------------------
            compliance = compliance_rows[0] if compliance_rows else {}
            threats = threat_rows[0] if threat_rows else {}
            agent_counts = agent_count_rows[0] if agent_count_rows else {}
            sync_health = sync_rows[0] if sync_rows else {}

            coverage_pct = float(compliance.get("coverage_pct", 0))
            version_compliance_pct = float(compliance.get("version_compliance_pct", 0))
            infected_count = int(threats.get("infected_count", 0))
            total_threats = int(threats.get("total_threats", 0))

            # Status determination
            status_color, explanation, grade = self._determine_status(
                coverage_pct, version_compliance_pct, infected_count, total_threats
            )

            projects_data = {
                "compliance_summary": {
                    "coverage_pct": coverage_pct,
                    "version_compliance_pct": version_compliance_pct,
                    "total_cmdb_workstations": int(compliance.get("total_cmdb_workstations", 0)),
                    "total_s1_agents_active": int(compliance.get("total_s1_agents_active", 0)),
                    "count_compliant": int(compliance.get("count_compliant", 0)),
                    "count_version_outdated": int(compliance.get("count_version_outdated", 0)),
                    "count_not_installed": int(compliance.get("count_not_installed", 0)),
                    "count_uninstalled": int(compliance.get("count_uninstalled", 0)),
                    "count_decommissioned": int(compliance.get("count_decommissioned", 0)),
                },
                "os_distribution": [
                    {"os_type": r.get("os_type", "unknown"), "count": int(r.get("count", 0))}
                    for r in os_dist_rows
                ],
                "threat_summary": {
                    "infected_agents": infected_count,
                    "total_threats": total_threats,
                    "agents_with_threats": int(threats.get("agents_with_threats", 0)),
                },
                "network_status": [
                    {"status": r.get("network_status", "unknown"), "count": int(r.get("count", 0))}
                    for r in net_rows
                ],
                "latest_versions": [
                    {
                        "os_type": r.get("os_type", "unknown"),
                        "latest_version": r.get("latest_version"),
                        "previous_version": r.get("previous_version"),
                    }
                    for r in version_rows
                ],
                "non_compliant_workstations": {
                    "format": "table",
                    "headers": [
                        "Computer Name", "OS", "Status", "Agent Version",
                        "Latest Version", "Versions Behind", "Last Active",
                    ],
                    "rows": [
                        {
                            "Computer Name": r.get("cmdb_computer_name", ""),
                            "OS": r.get("cmdb_os_type", ""),
                            "Status": r.get("compliance_status", ""),
                            "Agent Version": r.get("s1_agent_version") or "\u2014",
                            "Latest Version": r.get("latest_version_for_os") or "\u2014",
                            "Versions Behind": str(r.get("versions_behind") or "\u2014"),
                            "Last Active": str(r.get("s1_last_active_date") or "\u2014"),
                        }
                        for r in noncompliant_rows
                    ],
                },
                "agent_counts": {
                    "total": int(agent_counts.get("total_agents", 0)),
                    "active": int(agent_counts.get("active_agents", 0)),
                    "decommissioned": int(agent_counts.get("decommissioned_agents", 0)),
                    "uninstalled": int(agent_counts.get("uninstalled_agents", 0)),
                    "inactive": int(agent_counts.get("inactive_agents", 0)),
                },
                "version_distribution": [
                    {"version": r.get("agent_version", ""), "count": int(r.get("count", 0))}
                    for r in ver_dist_rows
                ],
                "sync_health": {
                    "last_run_status": str(sync_health.get("status", "unknown")),
                    "last_run_at": str(sync_health.get("started_at", "")),
                    "duration_ms": sync_health.get("duration_ms"),
                    "agents_fetched": sync_health.get("total_agents_fetched"),
                },
                "compliance_history": [
                    {
                        "month": str(r.get("month", "")),
                        "coverage_pct": float(r.get("coverage_pct", 0)),
                        "version_compliance_pct": float(r.get("version_compliance_pct", 0)),
                        "count_compliant": int(r.get("count_compliant", 0)),
                        "count_version_outdated": int(r.get("count_version_outdated", 0)),
                        "count_not_installed": int(r.get("count_not_installed", 0)),
                    }
                    for r in (history_rows or [])
                ],
                "aggregations": {
                    "per_os_version_compliance": [
                        {
                            "os": r.get("os", ""),
                            "version": r.get("version", ""),
                            "status": r.get("status", ""),
                            "versions_behind": r.get("versions_behind"),
                            "device_count": int(r.get("device_count", 0)),
                        }
                        for r in (per_os_agg_rows or [])
                    ],
                },
            }

            return APIResponseModel(
                status="success",
                projectName_fromUser="SentinelOne (Organization-wide)",
                projectsData=projects_data,
                totalProjectCount=1,
                issueCount=IssuesCountNGroup(
                    total_count_dict={
                        "coverage_pct": coverage_pct,
                        "version_compliance_pct": version_compliance_pct,
                        "infected_agents": infected_count,
                        "total_threats": total_threats,
                        "active_agents": int(agent_counts.get("active_agents", 0)),
                        "compliant": int(compliance.get("count_compliant", 0)),
                        "version_outdated": int(compliance.get("count_version_outdated", 0)),
                        "not_installed": int(compliance.get("count_not_installed", 0)),
                    },
                    project_level_counts=None,
                ),
                statusNExplanation=[
                    StatusNExplanation(
                        status=status_color,
                        explanation=explanation,
                        grade=grade,
                        metric_name="Endpoint Security Posture",
                    )
                ],
            )

        except Exception as e:
            logger.error(f"[S1-DB] Endpoint security posture query failed: {e}", exc_info=True)
            return APIResponseModel(
                status="error",
                projectName_fromUser="SentinelOne (Organization-wide)",
                errorMsg=f"Database query failed: {e}",
                totalProjectCount=0,
            )

    # ------------------------------------------------------------------
    # Status Determination Logic
    # ------------------------------------------------------------------
    def _determine_status(
        self,
        coverage_pct: float,
        version_compliance_pct: float,
        infected_count: int,
        total_threats: int,
    ) -> tuple[str, str, str | None]:
        """
        Determine Red / Yellow / Green status for endpoint security posture.

        Thresholds:
        - Red:    infected agents > 0  OR  coverage < 85%  OR  active threats
        - Yellow: version compliance < 90%  OR  coverage < 95%
        - Green:  no infections, coverage >= 95%, compliance >= 90%

        Returns:
            (status_color, explanation, grade)
        """
        reasons: list[str] = []

        # --- RED conditions ---
        if infected_count > 0:
            reasons.append(f"{infected_count} infected agent(s) detected")
            return "Red", ". ".join(reasons), "D"

        if total_threats > 0:
            reasons.append(f"{total_threats} active threat(s)")

        if coverage_pct < 85:
            reasons.append(
                f"Coverage critically low at {coverage_pct:.1f}% (threshold: 85%)"
            )
            return "Red", ". ".join(reasons), "D"

        # --- YELLOW conditions ---
        if coverage_pct < 90:
            reasons.append(
                f"Coverage below target at {coverage_pct:.1f}% (target: 95%)"
            )
            return (
                "Yellow",
                ". ".join(reasons) if reasons else f"Coverage at {coverage_pct:.1f}%",
                "C",
            )

        if version_compliance_pct < 85:
            reasons.append(
                f"Version compliance low at {version_compliance_pct:.1f}% (threshold: 85%)"
            )
            return "Yellow", ". ".join(reasons), "C"

        if coverage_pct < 95:
            reasons.append(
                f"Coverage at {coverage_pct:.1f}% \u2014 approaching target of 95%"
            )
            return (
                "Yellow",
                ". ".join(reasons) if reasons else "Coverage approaching target",
                "B",
            )

        if version_compliance_pct < 90:
            reasons.append(
                f"Version compliance at {version_compliance_pct:.1f}% \u2014 target: 90%"
            )
            return "Yellow", ". ".join(reasons), "B"

        # --- GREEN ---
        return (
            "Green",
            (
                f"Endpoint security healthy. "
                f"Coverage: {coverage_pct:.1f}%, "
                f"Version compliance: {version_compliance_pct:.1f}%, "
                f"No infections."
            ),
            "A",
        )
