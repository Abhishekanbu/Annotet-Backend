"""
api/silverfort_db.py
Silverfort Database Client for MCP Tools

Queries the silverfort_* tables (populated by scheduler sync handler)
to provide identity security posture data via 3 MCP tools.

All queries use the shared DatabasePool singleton.
Performance: 50-200ms per query.

Tables used (all in public schema):
  - silverfort_service_accounts    (SA inventory — 648 rows)
  - silverfort_policies            (MFA/Block policy rules — 77 rows)
  - silverfort_incidents           (security incidents — 465 rows)
  - silverfort_summary             (pre-computed KPIs)
  - silverfort_sync_runs           (sync health / audit)

Data is refreshed daily by the scheduler (silverfort_sync.py).
"""

import asyncio
import logging
from typing import Any

from api.db_pool import DatabasePool
from api.schema import (
    APIResponseModel,
    IssuesCountNGroup,
    StatusNExplanation,
)

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)


class SilverfortDBClient:
    """
    Database-backed Silverfort client for MCP tools.
    Uses the shared DatabasePool singleton (initialized at app startup).
    """

    def __init__(self):
        self._pool = DatabasePool.get_instance()

    # ==================================================================
    # TOOL 1: Protection Summary
    # ==================================================================
    async def get_protection_summary(self, lookback_days: int = 7) -> APIResponseModel:
        """
        Fetch protection coverage, risk distribution, per-domain breakdown, and SA details.
        Runs 4 queries in parallel (~100-200ms total).
        """
        logger.info("=> [SF-DB] Protection summary query")

        try:
            # Q1: Summary KPIs (latest snapshot, includes server compliance)
            summary_sql = """
                SELECT total_service_accounts, protected_count, unprotected_count,
                       risk_low, risk_medium, risk_high, risk_critical,
                       category_m2m, category_hybrid, category_scanners, category_dormant,
                       highly_privileged_count, interactive_login_count,
                       total_open_incidents, incidents_critical, incidents_high,
                       protection_pct, domain_breakdown,
                       COALESCE(total_cmdb_servers, 0) as total_cmdb_servers,
                       COALESCE(servers_monitored, 0) as servers_monitored,
                       COALESCE(servers_not_in_silverfort, 0) as servers_not_in_silverfort,
                       COALESCE(server_risk_low, 0) as server_risk_low,
                       COALESCE(server_risk_medium, 0) as server_risk_medium,
                       COALESCE(server_risk_high, 0) as server_risk_high,
                       COALESCE(server_risk_critical, 0) as server_risk_critical
                FROM silverfort_summary ORDER BY generated_at DESC LIMIT 1
            """

            # Q2: Per-domain aggregation
            domain_sql = """
                SELECT domain, COUNT(*) as total,
                       COUNT(*) FILTER (WHERE is_protected) as protected,
                       COUNT(*) FILTER (WHERE NOT is_protected) as unprotected,
                       COUNT(*) FILTER (WHERE risk_level IN ('high','critical')) as high_risk,
                       COUNT(*) FILTER (WHERE category = 'dormant') as dormant,
                       COUNT(*) FILTER (WHERE is_highly_privileged) as highly_priv,
                       ROUND(100.0 * COUNT(*) FILTER (WHERE is_protected) / NULLIF(COUNT(*), 0), 1) as prot_pct
                FROM silverfort_service_accounts WHERE is_active = TRUE
                GROUP BY domain ORDER BY total DESC
            """

            # Q3: SA detail rows (sampled 200/category, sorted by risk priority)
            sa_sql = """
                WITH ranked AS (
                    SELECT display_name, upn, domain, category, risk_level,
                           is_protected, is_highly_privileged, account_type,
                           auth_count, last_seen,
                           ROW_NUMBER() OVER (
                               PARTITION BY category
                               ORDER BY
                                   CASE WHEN is_protected = false THEN 0 ELSE 1 END,
                                   CASE risk_level
                                       WHEN 'critical' THEN 0 WHEN 'high' THEN 1
                                       WHEN 'medium' THEN 2 ELSE 3
                                   END,
                                   auth_count DESC
                           ) AS rn
                    FROM silverfort_service_accounts WHERE is_active = TRUE
                )
                SELECT display_name, upn, domain, category, risk_level,
                       is_protected, is_highly_privileged, account_type,
                       auth_count, last_seen
                FROM ranked WHERE rn <= 200
            """

            # Q4: Sync health
            sync_sql = """
                SELECT status::TEXT, started_at, duration_ms,
                       service_accounts_fetched
                FROM silverfort_sync_runs
                WHERE status IN ('success','partial_success')
                ORDER BY started_at DESC LIMIT 1
            """

            results = await asyncio.gather(
                self._pool.execute_query_async(summary_sql, timeout_seconds=30),
                self._pool.execute_query_async(domain_sql, timeout_seconds=30),
                self._pool.execute_query_async(sa_sql, timeout_seconds=30),
                self._pool.execute_query_async(sync_sql, timeout_seconds=30),
            )

            (summary_rows, _), (domain_rows, _), (sa_rows, _), (sync_rows, _) = results

            summary = summary_rows[0] if summary_rows else {}
            sync_health = sync_rows[0] if sync_rows else {}

            total = int(summary.get("total_service_accounts", 0))
            protected = int(summary.get("protected_count", 0))
            unprotected = int(summary.get("unprotected_count", 0))
            protection_pct = float(summary.get("protection_pct", 0))
            risk_high = int(summary.get("risk_high", 0))
            risk_critical = int(summary.get("risk_critical", 0))
            high_crit = risk_high + risk_critical
            dormant = int(summary.get("category_dormant", 0))
            highly_priv = int(summary.get("highly_privileged_count", 0))

            status_color, explanation, grade = self._determine_protection_status(
                protection_pct, high_crit
            )

            projects_data = {
                "protection_summary": {
                    "total_service_accounts": total,
                    "protected_count": protected,
                    "unprotected_count": unprotected,
                    "protection_coverage_pct": protection_pct,
                    "highly_privileged_count": highly_priv,
                    "interactive_login_count": int(summary.get("interactive_login_count", 0)),
                },
                "risk_distribution": {
                    "low": int(summary.get("risk_low", 0)),
                    "medium": int(summary.get("risk_medium", 0)),
                    "high": risk_high,
                    "critical": risk_critical,
                },
                "category_breakdown": {
                    "machine_to_machine": int(summary.get("category_m2m", 0)),
                    "hybrid": int(summary.get("category_hybrid", 0)),
                    "scanners": int(summary.get("category_scanners", 0)),
                    "dormant": dormant,
                },
                "domain_breakdown": [
                    {
                        "domain": r.get("domain", ""),
                        "total": int(r.get("total", 0)),
                        "protected": int(r.get("protected", 0)),
                        "unprotected": int(r.get("unprotected", 0)),
                        "high_risk": int(r.get("high_risk", 0)),
                        "dormant": int(r.get("dormant", 0)),
                        "coverage_pct": float(r.get("prot_pct", 0)),
                    }
                    for r in domain_rows
                ],
                "service_accounts": {
                    "format": "table",
                    "headers": [
                        "Name", "UPN", "Domain", "Category", "Risk Level",
                        "Protected", "Highly Privileged", "Auth Count", "Last Seen",
                    ],
                    "rows": [
                        {
                            "Name": r.get("display_name", ""),
                            "UPN": r.get("upn") or "",
                            "Domain": r.get("domain", ""),
                            "Category": r.get("category", ""),
                            "Risk Level": r.get("risk_level", ""),
                            "Protected": "Yes" if r.get("is_protected") else "No",
                            "Highly Privileged": "Yes" if r.get("is_highly_privileged") else "No",
                            "Auth Count": str(r.get("auth_count", 0)),
                            "Last Seen": r.get("last_seen") or "\u2014",
                        }
                        for r in sa_rows
                    ],
                },
                "sync_health": {
                    "last_run_status": str(sync_health.get("status", "unknown")),
                    "last_run_at": str(sync_health.get("started_at", "")),
                    "duration_ms": sync_health.get("duration_ms"),
                },
                "server_compliance": {
                    "total_cmdb_servers": int(summary.get("total_cmdb_servers", 0)),
                    "servers_monitored": int(summary.get("servers_monitored", 0)),
                    "servers_not_in_silverfort": int(summary.get("servers_not_in_silverfort", 0)),
                    "server_monitoring_pct": round(
                        100.0 * int(summary.get("servers_monitored", 0))
                        / max(int(summary.get("total_cmdb_servers", 0)), 1), 1
                    ),
                    "risk_distribution": {
                        "low": int(summary.get("server_risk_low", 0)),
                        "medium": int(summary.get("server_risk_medium", 0)),
                        "high": int(summary.get("server_risk_high", 0)),
                        "critical": int(summary.get("server_risk_critical", 0)),
                    },
                },
            }

            return APIResponseModel(
                status="success",
                projectName_fromUser="Silverfort (Organization-wide)",
                projectsData=projects_data,
                totalProjectCount=1,
                issueCount=IssuesCountNGroup(
                    total_count_dict={
                        "total_service_accounts": total,
                        "protected_count": protected,
                        "unprotected_count": unprotected,
                        "protection_coverage_pct": protection_pct,
                        "risk_high": risk_high,
                        "risk_critical": risk_critical,
                        "highly_privileged": highly_priv,
                        "dormant_accounts": dormant,
                    },
                    project_level_counts=None,
                ),
                statusNExplanation=[
                    StatusNExplanation(
                        status=status_color,
                        explanation=explanation,
                        grade=grade,
                        metric_name="Protection Coverage",
                    )
                ],
            )

        except Exception as e:
            logger.error(f"[SF-DB] Protection summary failed: {e}", exc_info=True)
            return APIResponseModel(
                status="error",
                projectName_fromUser="Silverfort (Organization-wide)",
                errorMsg=f"Database query failed: {e}",
                totalProjectCount=0,
            )

    # ==================================================================
    # TOOL 2: Incident Analysis
    # ==================================================================
    async def get_incident_analysis(self, lookback_days: int = 7) -> APIResponseModel:
        """
        Fetch open incidents by type/severity, top affected entities, auth volumes.
        Runs 3 queries in parallel.
        """
        logger.info("=> [SF-DB] Incident analysis query")

        try:
            # Q1: Incident breakdown by kind+severity with stats
            breakdown_sql = """
                SELECT kind, severity, COUNT(*) as count,
                       MIN(start_time)::TEXT as earliest,
                       MAX(last_auth_timestamp)::TEXT as latest_auth,
                       SUM(auth_count) as total_auths
                FROM silverfort_incidents WHERE status = 'open'
                GROUP BY kind, severity ORDER BY count DESC
            """

            # Q2: Top 15 affected entities
            entities_sql = """
                SELECT main_entity_name, main_entity_type, severity, kind,
                       auth_count, start_time::TEXT, end_time::TEXT
                FROM silverfort_incidents WHERE status = 'open'
                ORDER BY
                    CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 ELSE 2 END,
                    auth_count DESC
                LIMIT 15
            """

            # Q3: Severity distribution
            severity_sql = """
                SELECT severity, COUNT(*) as count
                FROM silverfort_incidents WHERE status = 'open'
                GROUP BY severity ORDER BY count DESC
            """

            results = await asyncio.gather(
                self._pool.execute_query_async(breakdown_sql, timeout_seconds=30),
                self._pool.execute_query_async(entities_sql, timeout_seconds=30),
                self._pool.execute_query_async(severity_sql, timeout_seconds=30),
            )

            (breakdown_rows, _), (entity_rows, _), (severity_rows, _) = results

            total_open = sum(int(r.get("count", 0)) for r in breakdown_rows)
            sev_map = {r.get("severity", ""): int(r.get("count", 0)) for r in severity_rows}
            critical = sev_map.get("critical", 0)
            high = sev_map.get("high", 0)
            medium = sev_map.get("medium", 0)

            # Count specific types
            type_map = {r.get("kind", ""): int(r.get("count", 0)) for r in breakdown_rows}
            kerberoasting = type_map.get("KERBEROASTING", 0)
            brute_force = type_map.get("BRUTE_FORCE", 0)
            lateral = type_map.get("LATERAL_MOVEMENT", 0)

            status_color, explanation, grade = self._determine_incident_status(
                total_open, critical
            )

            projects_data = {
                "incident_breakdown": {
                    "format": "table",
                    "headers": ["Type", "Severity", "Count", "Earliest", "Latest Auth", "Total Auths"],
                    "rows": [
                        {
                            "Type": r.get("kind", ""),
                            "Severity": r.get("severity", ""),
                            "Count": int(r.get("count", 0)),
                            "Earliest": r.get("earliest") or "\u2014",
                            "Latest Auth": r.get("latest_auth") or "\u2014",
                            "Total Auths": int(r.get("total_auths", 0)),
                        }
                        for r in breakdown_rows
                    ],
                },
                "top_affected_entities": {
                    "format": "table",
                    "headers": ["Entity", "Type", "Severity", "Attack", "Auth Count", "Start", "End"],
                    "rows": [
                        {
                            "Entity": r.get("main_entity_name") or "Unknown",
                            "Type": r.get("main_entity_type") or "",
                            "Severity": r.get("severity", ""),
                            "Attack": r.get("kind", ""),
                            "Auth Count": int(r.get("auth_count", 0)),
                            "Start": r.get("start_time") or "\u2014",
                            "End": r.get("end_time") or "\u2014",
                        }
                        for r in entity_rows
                    ],
                },
                "severity_distribution": sev_map,
            }

            return APIResponseModel(
                status="success",
                projectName_fromUser="Silverfort (Organization-wide)",
                projectsData=projects_data,
                totalProjectCount=1,
                issueCount=IssuesCountNGroup(
                    total_count_dict={
                        "total_open_incidents": total_open,
                        "incidents_critical": critical,
                        "incidents_high": high,
                        "incidents_medium": medium,
                        "kerberoasting_count": kerberoasting,
                        "brute_force_count": brute_force,
                        "lateral_movement_count": lateral,
                    },
                    project_level_counts=None,
                ),
                statusNExplanation=[
                    StatusNExplanation(
                        status=status_color,
                        explanation=explanation,
                        grade=grade,
                        metric_name="Incident Posture",
                    )
                ],
            )

        except Exception as e:
            logger.error(f"[SF-DB] Incident analysis failed: {e}", exc_info=True)
            return APIResponseModel(
                status="error",
                projectName_fromUser="Silverfort (Organization-wide)",
                errorMsg=f"Database query failed: {e}",
                totalProjectCount=0,
            )

    # ==================================================================
    # TOOL 3: Policy Status
    # ==================================================================
    async def get_policy_status(self, lookback_days: int = 7) -> APIResponseModel:
        """
        Fetch policies, SA classification, per-category compliance aggregation.
        Runs 3 queries in parallel.
        """
        logger.info("=> [SF-DB] Policy status query")

        try:
            # Q1: Full policy list
            policy_sql = """
                SELECT name, is_enabled, hit_count
                FROM silverfort_policies WHERE is_active = TRUE
                ORDER BY hit_count DESC
            """

            # Q2: SA classification breakdown
            class_sql = """
                SELECT category, account_type, is_protected,
                       COUNT(*) as cnt,
                       COUNT(*) FILTER (WHERE is_highly_privileged) as highly_priv,
                       COUNT(*) FILTER (WHERE is_interactive_login) as interactive,
                       COUNT(*) FILTER (WHERE is_suspected_brute_force) as brute_force
                FROM silverfort_service_accounts WHERE is_active = TRUE
                GROUP BY category, account_type, is_protected
                ORDER BY cnt DESC
            """

            # Q3: Per-category compliance aggregation (complete for LLM)
            per_cat_sql = """
                SELECT category, risk_level, is_protected, COUNT(*) as sa_count
                FROM silverfort_service_accounts WHERE is_active = TRUE
                GROUP BY category, risk_level, is_protected
                ORDER BY category, sa_count DESC
            """

            results = await asyncio.gather(
                self._pool.execute_query_async(policy_sql, timeout_seconds=30),
                self._pool.execute_query_async(class_sql, timeout_seconds=30),
                self._pool.execute_query_async(per_cat_sql, timeout_seconds=30),
            )

            (policy_rows, _), (class_rows, _), (per_cat_rows, _) = results

            total_policies = len(policy_rows)
            enabled = sum(1 for r in policy_rows if r.get("is_enabled"))
            disabled = total_policies - enabled
            total_hits = sum(int(r.get("hit_count", 0)) for r in policy_rows)

            # Counts from classification
            dormant = sum(int(r.get("cnt", 0)) for r in class_rows if r.get("category") == "dormant")
            highly_priv = sum(int(r.get("highly_priv", 0)) for r in class_rows)
            m2m = sum(int(r.get("cnt", 0)) for r in class_rows if r.get("category") == "machine_to_machine")
            hybrid = sum(int(r.get("cnt", 0)) for r in class_rows if r.get("category") == "hybrid")

            status_color, explanation, grade = self._determine_policy_status(
                total_policies, enabled, dormant
            )

            projects_data = {
                "policy_list": {
                    "format": "table",
                    "headers": ["Policy Name", "Enabled", "Hit Count"],
                    "rows": [
                        {
                            "Policy Name": r.get("name", ""),
                            "Enabled": "Yes" if r.get("is_enabled") else "No",
                            "Hit Count": int(r.get("hit_count", 0)),
                        }
                        for r in policy_rows
                    ],
                },
                "policy_summary": {
                    "total": total_policies,
                    "enabled": enabled,
                    "disabled": disabled,
                    "total_hits": total_hits,
                },
                "sa_classification": {
                    "format": "table",
                    "headers": ["Category", "Account Type", "Protected", "Count", "Highly Privileged", "Interactive"],
                    "rows": [
                        {
                            "Category": r.get("category", ""),
                            "Account Type": r.get("account_type", ""),
                            "Protected": "Yes" if r.get("is_protected") else "No",
                            "Count": int(r.get("cnt", 0)),
                            "Highly Privileged": int(r.get("highly_priv", 0)),
                            "Interactive": int(r.get("interactive", 0)),
                        }
                        for r in class_rows
                    ],
                },
                "aggregations": {
                    "per_category_compliance": [
                        {
                            "category": r.get("category", ""),
                            "risk_level": r.get("risk_level", ""),
                            "is_protected": r.get("is_protected", False),
                            "sa_count": int(r.get("sa_count", 0)),
                        }
                        for r in (per_cat_rows or [])
                    ],
                },
            }

            return APIResponseModel(
                status="success",
                projectName_fromUser="Silverfort (Organization-wide)",
                projectsData=projects_data,
                totalProjectCount=1,
                issueCount=IssuesCountNGroup(
                    total_count_dict={
                        "total_policies": total_policies,
                        "policies_enabled": enabled,
                        "policies_disabled": disabled,
                        "total_policy_hits": total_hits,
                        "dormant_accounts": dormant,
                        "highly_privileged": highly_priv,
                        "category_m2m": m2m,
                        "category_hybrid": hybrid,
                    },
                    project_level_counts=None,
                ),
                statusNExplanation=[
                    StatusNExplanation(
                        status=status_color,
                        explanation=explanation,
                        grade=grade,
                        metric_name="Policy & Classification",
                    )
                ],
            )

        except Exception as e:
            logger.error(f"[SF-DB] Policy status failed: {e}", exc_info=True)
            return APIResponseModel(
                status="error",
                projectName_fromUser="Silverfort (Organization-wide)",
                errorMsg=f"Database query failed: {e}",
                totalProjectCount=0,
            )

    # ==================================================================
    # Status Determination Logic
    # ==================================================================
    def _determine_protection_status(
        self, protection_pct: float, high_crit_count: int
    ) -> tuple[str, str, str | None]:
        """Doc Section 10.4: Protection Coverage thresholds."""
        reasons: list[str] = []

        if protection_pct < 88:
            reasons.append(f"Protection coverage critically low at {protection_pct:.1f}% (threshold: 88%)")
            if high_crit_count > 0:
                reasons.append(f"{high_crit_count} high/critical risk service accounts")
            return "Red", ". ".join(reasons), "D"

        if protection_pct < 95:
            reasons.append(f"Protection coverage below target at {protection_pct:.1f}% (target: 95%)")
            if high_crit_count > 0:
                reasons.append(f"{high_crit_count} high/critical risk accounts need attention")
            return "Yellow", ". ".join(reasons), "C"

        if high_crit_count > 0:
            return "Yellow", f"Coverage healthy at {protection_pct:.1f}% but {high_crit_count} high/critical risk accounts", "B"

        return "Green", f"Identity security healthy. Protection: {protection_pct:.1f}%, no high-risk accounts.", "A"

    def _determine_incident_status(
        self, total_open: int, critical_count: int
    ) -> tuple[str, str, str | None]:
        """Incident posture thresholds."""
        if critical_count > 50 or total_open > 200:
            return "Red", f"{total_open} open incidents ({critical_count} critical) \u2014 immediate SOC response required", "D"

        if critical_count > 0 or total_open > 50:
            return "Yellow", f"{total_open} open incidents ({critical_count} critical) \u2014 active monitoring needed", "C"

        return "Green", f"Low incident volume: {total_open} open, {critical_count} critical.", "A"

    def _determine_policy_status(
        self, total: int, enabled: int, dormant: int
    ) -> tuple[str, str, str | None]:
        """Policy and classification posture thresholds."""
        disabled_pct = ((total - enabled) / max(total, 1)) * 100

        if disabled_pct > 50 and dormant > 100:
            return "Red", f"{total - enabled} of {total} policies disabled ({disabled_pct:.0f}%). {dormant} dormant accounts.", "D"

        if disabled_pct > 30 or dormant > 100:
            reasons = []
            if disabled_pct > 30:
                reasons.append(f"{total - enabled} of {total} policies disabled ({disabled_pct:.0f}%)")
            if dormant > 100:
                reasons.append(f"{dormant} dormant accounts need review")
            return "Yellow", ". ".join(reasons), "C"

        return "Green", f"{enabled} of {total} policies enabled. {dormant} dormant accounts.", "A"
