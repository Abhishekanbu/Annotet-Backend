"""
alert_handlers/vuln_count.py
AnnoPulse — VulnCountHandler

Counts vulnerability_findings rows matching multi-dimensional scope filters.
Replicates the EXACT filter logic from VulnerabilityMetricsClient.ts so that
counts always match the vulnerability dashboard.

Three modes:
  - "open":       status IN (Active, New, Re-Opened)
  - "closed":     status='Fixed' AND details->>'closed_at' within window_months
  - "discovered": first_found_at within window_months

The five dropdown dimensions interact with each other:
  - Platform choice affects how vulnerability_type and hosted_at filters work
  - Linux + special hosting (OnPrem/Oracle/InVia) overrides both platform
    and vuln_type filters via composite vulnerability_type values
  - Hadoop/Appliance are encoded in vulnerability_type, not server_type
  - Windows uses specific "Windows OS"/"Windows NON-OS" vuln type values
"""

from __future__ import annotations

import logging
from typing import Any

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from ..alert_models import AlertConfigRead, AlertMetricDef
from ._base import BaseAlertHandler

logger = logging.getLogger(__name__)

# ── Mapping from UI display names to DB values ──

SEVERITY_MAP: dict[str, str] = {
    "Critical": "5 - Critical",
    "High":     "4 - High",
    "Medium":   "3 - Medium",
    "Low":      "2 - Low",
}

PLATFORM_GROUPS: dict[str, list[str]] = {
    "Network":      ["IP Switch", "IP Router", "IP Firewall", "Network Gear"],
    "ESXi/VCenter": ["ESX Server", "VMware vCenter Server Object"],
}

# Aging buckets → SQL interval expressions on first_found_at
AGING_SQL: dict[str, str] = {
    "0-60 Days":  "first_found_at >= NOW() - INTERVAL '60 days'",
    "60-90 Days": "first_found_at < NOW() - INTERVAL '60 days' AND first_found_at >= NOW() - INTERVAL '90 days'",
    "90+ Days":   "first_found_at < NOW() - INTERVAL '90 days'",
}

# Special hosting locations detected via vulnerability_type column
HOSTED_SPECIAL_LOCATIONS = {"OnPrem", "Oracle", "InVia"}

# Hosting prefix mapping for Linux composite vulnerability_type values
HOSTING_PREFIX_MAP: dict[str, str] = {
    "OnPrem": "onprem",
    "Oracle": "oracle",
    "InVia":  "invia",
}


def _is_all(values: list[str]) -> bool:
    """Return True if the filter list means 'no filter'."""
    if not values:
        return True
    return any(v.startswith("All ") or v == "All" for v in values)


def _classify_platforms(platform_values: list[str]) -> dict[str, Any]:
    """Classify platform selection — mirrors VulnerabilityMetricsClient.ts logic."""
    lower_vals = [p.lower() for p in platform_values]

    has_windows = any("windows" in p and "ms sql" not in p for p in lower_vals)
    has_non_windows = any("windows" not in p or "ms sql" in p for p in lower_vals)
    is_windows_only = has_windows and not has_non_windows
    is_linux_only = (
        any("linux" in p for p in lower_vals)
        and all("linux" in p or p in ("appliance", "linux appliance") for p in lower_vals)
    )
    is_hadoop = len(lower_vals) == 1 and lower_vals[0] == "hadoop"
    is_appliance = len(lower_vals) == 1 and lower_vals[0] in ("appliance", "linux appliance")
    is_mssql = len(lower_vals) == 1 and lower_vals[0] in ("windows - ms sql", "ms sql", "mssql")
    is_esxi = len(lower_vals) == 1 and lower_vals[0] in ("esxi/vcenter", "esxi", "vcenter")
    is_mixed = has_windows and has_non_windows

    return {
        "has_windows": has_windows,
        "is_windows_only": is_windows_only,
        "is_linux_only": is_linux_only,
        "is_hadoop": is_hadoop,
        "is_appliance": is_appliance,
        "is_mssql": is_mssql,
        "is_esxi": is_esxi,
        "is_mixed": is_mixed,
        "lower_vals": lower_vals,
    }


def build_dashboard_filters(
    scope_filters: dict[str, list[str]],
) -> tuple[list[str], dict[str, Any]]:
    """
    Build WHERE clause fragments matching VulnerabilityMetricsClient.ts exactly.

    Returns (fragments, params) where fragments are AND-joined SQL conditions.
    Handles all cross-dimensional interactions between the 5 dropdowns.
    """
    fragments: list[str] = []
    params: dict[str, Any] = {}
    idx = 0  # global param index counter

    platform_vals = scope_filters.get("platform", [])
    vuln_type_vals = scope_filters.get("vulnerability_type", [])
    hosted_at_vals = scope_filters.get("hosted_at", [])
    severity_vals = scope_filters.get("severity", [])
    aging_vals = scope_filters.get("aging", [])

    plat_all = _is_all(platform_vals)
    vtype_all = _is_all(vuln_type_vals)
    hosted_all = _is_all(hosted_at_vals)
    sev_all = _is_all(severity_vals)
    aging_all = _is_all(aging_vals)

    # Classify platform
    plat_info = _classify_platforms(platform_vals) if not plat_all else {
        "has_windows": False, "is_windows_only": False, "is_linux_only": False,
        "is_hadoop": False, "is_appliance": False, "is_mssql": False,
        "is_esxi": False, "is_mixed": False, "lower_vals": [],
    }

    # ── Determine if Linux + special hosting overrides filters ──
    # When Linux platform + OnPrem/Oracle/InVia hosting is selected,
    # the dashboard overrides platform+vulnType filters with composite
    # vulnerability_type values like "linux onprem os", "linux oracle non-os"
    linux_hosting_override = False
    if plat_info["is_linux_only"] and not hosted_all:
        filtered_hosted = [h for h in hosted_at_vals if h in HOSTED_SPECIAL_LOCATIONS]
        if len(filtered_hosted) == 1:
            linux_hosting_override = True

    # ═══════════════════════════════════════════════════════════════
    # 1. PLATFORM FILTER
    # ═══════════════════════════════════════════════════════════════
    if not plat_all and not linux_hosting_override:
        if plat_info["is_hadoop"]:
            fragments.append("LOWER(vulnerability_type) LIKE '%hadoop%'")
        elif plat_info["is_appliance"]:
            fragments.append("LOWER(vulnerability_type) LIKE '%appliance%'")
        elif plat_info["is_mssql"]:
            fragments.append("LOWER(vulnerability_type) = 'ms sql'")
        elif plat_info["is_esxi"]:
            fragments.append(
                "(LOWER(server_type) LIKE '%esx%' OR LOWER(server_type) LIKE '%vcenter%')"
            )
        else:
            # General platform(s) — use LIKE on server_type
            or_parts: list[str] = []
            for v in platform_vals:
                if v in PLATFORM_GROUPS:
                    for sub in PLATFORM_GROUPS[v]:
                        or_parts.append(f"LOWER(server_type) LIKE :p_{idx}")
                        params[f"p_{idx}"] = f"%{sub.lower()}%"
                        idx += 1
                else:
                    or_parts.append(f"LOWER(server_type) LIKE :p_{idx}")
                    params[f"p_{idx}"] = f"%{v.lower()}%"
                    idx += 1
            if or_parts:
                fragments.append(f"({' OR '.join(or_parts)})")

            # Windows excludes MS SQL unless MS SQL is also selected
            if plat_info["has_windows"] and not plat_info["is_mssql"]:
                fragments.append("LOWER(vulnerability_type) != 'ms sql'")

            # Multi-platform exclusions (prevent Hadoop/Appliance cross-contamination)
            if plat_info["is_mixed"] or (len(platform_vals) > 1):
                has_hadoop = any("hadoop" in p.lower() for p in platform_vals)
                has_appliance = any("appliance" in p.lower() for p in platform_vals)
                excl = []
                if not has_hadoop:
                    excl.append("LOWER(vulnerability_type) NOT LIKE '%hadoop%'")
                if not has_appliance:
                    excl.append("LOWER(vulnerability_type) NOT LIKE '%appliance%'")
                fragments.extend(excl)

    # ═══════════════════════════════════════════════════════════════
    # 2. VULNERABILITY TYPE FILTER
    # ═══════════════════════════════════════════════════════════════
    if not linux_hosting_override:
        if not vtype_all:
            if plat_info["is_windows_only"]:
                # Windows: exact vulnerability_type values
                or_parts = []
                has_others = False
                for v in vuln_type_vals:
                    if v == "OS":
                        or_parts.append("LOWER(vulnerability_type) = 'windows os'")
                    elif v == "NON-OS":
                        or_parts.append("LOWER(vulnerability_type) = 'windows non-os'")
                    elif v == "Others":
                        has_others = True
                if has_others:
                    or_parts.append(
                        "(LOWER(vulnerability_type) NOT IN ('windows os', 'windows non-os') "
                        "OR vulnerability_type IS NULL)"
                    )
                if or_parts:
                    fragments.append(f"({' OR '.join(or_parts)})")
            elif plat_info["is_windows_only"] is False:
                # Non-Windows (Linux, AIX, etc.) or All Platforms: generic OS pattern
                or_parts = []
                for v in vuln_type_vals:
                    if v == "OS":
                        or_parts.append(
                            "(UPPER(vulnerability_type) LIKE '%OS%' "
                            "AND UPPER(vulnerability_type) NOT LIKE '%NON-OS%')"
                        )
                    elif v == "NON-OS":
                        or_parts.append(
                            "UPPER(vulnerability_type) LIKE '%NON-OS%'"
                        )
                    elif v == "Others":
                        or_parts.append(
                            "(UPPER(vulnerability_type) NOT LIKE '%OS%' "
                            "OR vulnerability_type IS NULL)"
                        )
                if or_parts:
                    fragments.append(f"({' OR '.join(or_parts)})")
        else:
            # "All Types" for Windows still filters to known types
            if plat_info["is_windows_only"]:
                fragments.append(
                    "LOWER(vulnerability_type) IN ('windows os', 'windows non-os')"
                )

    # ═══════════════════════════════════════════════════════════════
    # 3. HOSTED AT FILTER (most complex — platform-dependent)
    # ═══════════════════════════════════════════════════════════════
    if not hosted_all:
        if linux_hosting_override:
            # Linux + single special hosting → composite vulnerability_type values
            hosting_key = [h for h in hosted_at_vals if h in HOSTED_SPECIAL_LOCATIONS][0]
            prefix = HOSTING_PREFIX_MAP[hosting_key]

            # Build vuln_type values: "linux <prefix> os", "linux <prefix> non-os", etc.
            vtype_or: list[str] = []
            if vtype_all:
                # All types → match any with this prefix
                vtype_or.append(f"LOWER(vulnerability_type) LIKE :ho_{idx}")
                params[f"ho_{idx}"] = f"%{prefix}%"
                idx += 1
            else:
                for v in vuln_type_vals:
                    if v == "OS":
                        vtype_or.append(f"LOWER(vulnerability_type) = :ho_{idx}")
                        params[f"ho_{idx}"] = f"linux {prefix} os"
                        idx += 1
                    elif v == "NON-OS":
                        vtype_or.append(f"LOWER(vulnerability_type) = :ho_{idx}")
                        params[f"ho_{idx}"] = f"linux {prefix} non-os"
                        idx += 1
                    elif v == "Others":
                        vtype_or.append(
                            f"(LOWER(vulnerability_type) LIKE :ho_{idx} "
                            f"AND LOWER(vulnerability_type) NOT LIKE '%os%')"
                        )
                        params[f"ho_{idx}"] = f"%{prefix}%"
                        idx += 1
            if vtype_or:
                fragments.append(f"({' OR '.join(vtype_or)})")
            # Also keep the Linux server_type filter
            fragments.append("LOWER(server_type) LIKE '%linux%'")

        else:
            or_parts = []
            for v in hosted_at_vals:
                if v == "AWS":
                    # AWS: details->>'hosted_at' + assets fallback
                    or_parts.append(
                        f"(LOWER(TRIM(COALESCE(details->>'hosted_at', ''))) LIKE :ho_{idx})"
                    )
                    params[f"ho_{idx}"] = "%aws%"
                    idx += 1
                elif v == "OnPrem":
                    if plat_info["is_hadoop"] or plat_info["is_appliance"]:
                        or_parts.append(
                            "(details->>'hosted_at' IS NULL "
                            "OR LOWER(TRIM(COALESCE(details->>'hosted_at', ''))) "
                            "IN ('onprem', 'on-prem', 'unknown', ''))"
                        )
                    elif plat_info["is_windows_only"]:
                        or_parts.append(
                            "(LOWER(TRIM(COALESCE(details->>'hosted_at', ''))) "
                            "IN ('onprem', 'on-prem', 'unknown', '') "
                            "OR LOWER(TRIM(COALESCE(details->>'hosted_at', ''))) LIKE '%vcenter%' "
                            "OR details->>'hosted_at' IS NULL)"
                        )
                    elif plat_all or plat_info["is_mixed"]:
                        # All platforms: combine details->>'hosted_at' + vulnerability_type
                        or_parts.append(
                            "((LOWER(TRIM(COALESCE(details->>'hosted_at', ''))) "
                            "IN ('onprem', 'on-prem', 'unknown', '') "
                            "OR LOWER(TRIM(COALESCE(details->>'hosted_at', ''))) LIKE '%vcenter%' "
                            "OR details->>'hosted_at' IS NULL) "
                            "AND LOWER(vulnerability_type) NOT LIKE 'linux%' "
                            "AND LOWER(vulnerability_type) NOT LIKE 'hadoop%' "
                            "AND LOWER(vulnerability_type) NOT LIKE 'invia%') "
                            "OR LOWER(vulnerability_type) LIKE '%onprem%'"
                        )
                    else:
                        # Other single platform (AIX etc.)
                        or_parts.append(
                            "(LOWER(TRIM(COALESCE(details->>'hosted_at', ''))) "
                            "IN ('onprem', 'on-prem', 'unknown', '') "
                            "OR details->>'hosted_at' IS NULL)"
                        )
                elif v == "Oracle":
                    if plat_all or plat_info["is_mixed"]:
                        or_parts.append(
                            "(LOWER(TRIM(COALESCE(details->>'hosted_at', ''))) LIKE '%oracle%' "
                            "OR LOWER(vulnerability_type) LIKE '%oracle%')"
                        )
                    else:
                        or_parts.append(
                            f"LOWER(TRIM(COALESCE(details->>'hosted_at', ''))) LIKE :ho_{idx}"
                        )
                        params[f"ho_{idx}"] = "%oracle%"
                        idx += 1
                elif v == "InVia":
                    if plat_all or plat_info["is_mixed"]:
                        or_parts.append(
                            "(LOWER(TRIM(COALESCE(details->>'hosted_at', ''))) LIKE '%invia%' "
                            "OR LOWER(vulnerability_type) LIKE '%invia%')"
                        )
                    else:
                        or_parts.append(
                            f"LOWER(TRIM(COALESCE(details->>'hosted_at', ''))) LIKE :ho_{idx}"
                        )
                        params[f"ho_{idx}"] = "%invia%"
                        idx += 1

            if or_parts:
                fragments.append(f"({' OR '.join(or_parts)})")

            # AWS needs exclusions for special types to avoid double-counting
            has_aws = any(v == "AWS" for v in hosted_at_vals)
            if has_aws and not (plat_info["is_hadoop"] or plat_info["is_appliance"]):
                fragments.append("LOWER(vulnerability_type) NOT LIKE '%hadoop%'")
                fragments.append("LOWER(vulnerability_type) NOT LIKE '%onprem%'")
                fragments.append("LOWER(vulnerability_type) NOT LIKE '%oracle%'")
                fragments.append("LOWER(vulnerability_type) NOT LIKE '%invia%'")
                fragments.append("LOWER(vulnerability_type) NOT LIKE '%appliance%'")

    # ═══════════════════════════════════════════════════════════════
    # 4. SEVERITY FILTER
    # ═══════════════════════════════════════════════════════════════
    if not sev_all:
        mapped: list[str] = []
        for v in severity_vals:
            db_val = SEVERITY_MAP.get(v)
            if db_val:
                mapped.append(db_val)
        if mapped:
            placeholders = [f":sev_{i}" for i in range(len(mapped))]
            fragments.append(f"severity IN ({', '.join(placeholders)})")
            for i, val in enumerate(mapped):
                params[f"sev_{i}"] = val

    # ═══════════════════════════════════════════════════════════════
    # 5. AGING FILTER
    # ═══════════════════════════════════════════════════════════════
    if not aging_all:
        or_parts = []
        for v in aging_vals:
            sql_expr = AGING_SQL.get(v)
            if sql_expr:
                or_parts.append(f"({sql_expr})")
        if or_parts:
            fragments.append(f"({' OR '.join(or_parts)})")

    return fragments, params


class VulnCountHandler(BaseAlertHandler):
    def __init__(self, metric_def: AlertMetricDef) -> None:
        super().__init__(metric_def)
        self._mode: str = self.cfg["mode"]                   # open | closed | discovered
        self._table: str = self.cfg.get("table", "vulnerability_findings")
        self._time_col: str | None = self.cfg.get("time_column")
        self._scope_col_map: dict[str, str] = self.cfg.get("scope_column_map", {})

    async def evaluate(
        self,
        config: AlertConfigRead,
        session: AsyncSession,
    ) -> tuple[float | None, bool]:
        fragments: list[str] = []
        params: dict[str, Any] = {}

        # ── Mode base condition ──
        # Closure tracking uses details->>'closed_at' (not deleted_at, which is
        # never set in vulnerability_findings). Status='Fixed' marks closed vulns.
        closed_at = "(details->>'closed_at')::timestamp"

        # ── Base filters matching VulnerabilityMetricsClient.ts ──
        # deleted_at IS NULL: exclude soft-deleted records (critical — without this count is ~4x inflated)
        # Wiz active filter: exclude inactive Wiz records (matches PowerBI u_active=true logic)
        fragments.append("deleted_at IS NULL")
        fragments.append("(source != 'WIZ' OR is_active = true OR status = 'Fixed')")

        if self._mode == "open":
            fragments.append("status IN ('Active', 'New', 'Re-Opened')")
            fragments.append("install_status NOT IN ('Retired', 'Disposed')")
            fragments.append(
                "LOWER(configuration_item) NOT IN ("
                "SELECT LOWER(name) FROM assets "
                "WHERE deleted_at IS NULL AND is_exempt_from_patch = true"
                ")"
            )
        elif self._mode == "closed":
            fragments.append("status = 'Fixed'")
            fragments.append(f"{closed_at} IS NOT NULL")
            window = getattr(config, "window_months", 1) or 1
            fragments.append(f"{closed_at} >= NOW() - INTERVAL '{window} months'")
            fragments.append("install_status NOT IN ('Retired', 'Disposed')")
            fragments.append(
                "LOWER(configuration_item) NOT IN ("
                "SELECT LOWER(name) FROM assets "
                "WHERE deleted_at IS NULL AND is_exempt_from_patch = true"
                ")"
            )
        elif self._mode == "discovered":
            window = getattr(config, "window_months", 1) or 1
            fragments.append(f"first_found_at >= NOW() - INTERVAL '{window} months'")
            fragments.append("status IN ('Active', 'New', 'Re-Opened')")
            fragments.append("install_status NOT IN ('Retired', 'Disposed')")
            fragments.append(
                "LOWER(configuration_item) NOT IN ("
                "SELECT LOWER(name) FROM assets "
                "WHERE deleted_at IS NULL AND is_exempt_from_patch = true"
                ")"
            )

        # ── Multi-dimensional scope filters (dashboard-matching logic) ──
        scope_filters: dict[str, list[str]] = getattr(config, "scope_filters", None) or {}
        scope_frags, scope_params = build_dashboard_filters(scope_filters)
        fragments.extend(scope_frags)
        params.update(scope_params)

        where = " AND ".join(f for f in fragments if f)
        where_clause = f"WHERE {where}" if where else ""

        sql = f"SELECT COUNT(*) FROM {self._table} {where_clause}"

        logger.debug(
            "VulnCountHandler[%s] mode=%s | sql=%s | params=%s",
            config.metric_key, self._mode, sql, params,
        )

        row = await session.execute(text(sql), params)
        count = row.scalar() or 0
        value = float(count)
        triggered = self.apply_operator(value, config.operator, config.threshold)

        logger.info(
            "VulnCountHandler[%s] mode=%s count=%.0f %s %.0f → triggered=%s",
            config.metric_key, self._mode, value, config.operator, config.threshold, triggered,
        )
        return value, triggered
