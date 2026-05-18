"""
alert_handlers/vuln_trend.py
AnnoPulse — VulnTrendHandler

Computes the trend (% change or absolute change) of vulnerability counts
between the current window and the previous window of the same length.

Example:
  window_months=1 -> compares last 30 days vs prior 30 days
  trend_unit="pct_change" -> returns percentage change
  trend_unit="abs_change" -> returns absolute difference

Reuses build_dashboard_filters() from vuln_count.py so that scope filter
logic exactly matches the vulnerability dashboard.

Closure tracking uses details->>'closed_at' (not deleted_at, which is
never set in vulnerability_findings). Status='Fixed' marks closed vulns.
"""

from __future__ import annotations

import logging
from typing import Any

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from ..alert_models import AlertConfigRead, AlertMetricDef
from ._base import BaseAlertHandler
from .vuln_count import build_dashboard_filters

logger = logging.getLogger(__name__)


class VulnTrendHandler(BaseAlertHandler):
    def __init__(self, metric_def: AlertMetricDef) -> None:
        super().__init__(metric_def)
        self._mode: str = self.cfg["mode"]
        self._table: str = self.cfg.get("table", "vulnerability_findings")
        self._time_col: str | None = self.cfg.get("time_column")
        self._default_window: int = self.cfg.get("default_window_months", 1)

    async def evaluate(
        self,
        config: AlertConfigRead,
        session: AsyncSession,
    ) -> tuple[float | None, bool]:
        window = getattr(config, "window_months", None) or self._default_window
        trend_unit = getattr(config, "trend_unit", "pct_change") or "pct_change"

        # Build scope filters using shared dashboard-matching logic
        scope_filters: dict[str, list[str]] = getattr(config, "scope_filters", None) or {}
        scope_frags, params = build_dashboard_filters(scope_filters)
        scope_where = " AND ".join(f for f in scope_frags if f)

        # Build current-period and previous-period queries
        current_sql = self._build_period_sql(scope_where, window, is_previous=False)
        previous_sql = self._build_period_sql(scope_where, window, is_previous=True)

        logger.debug(
            "VulnTrendHandler[%s] mode=%s window=%d unit=%s\n  current: %s\n  previous: %s\n  params=%s",
            config.metric_key, self._mode, window, trend_unit,
            current_sql, previous_sql, params,
        )

        row_curr = await session.execute(text(current_sql), params)
        current_count = float(row_curr.scalar() or 0)

        row_prev = await session.execute(text(previous_sql), params)
        previous_count = float(row_prev.scalar() or 0)

        # Compute trend value
        if trend_unit == "pct_change":
            if previous_count == 0:
                value = 100.0 if current_count > 0 else 0.0
            else:
                value = ((current_count - previous_count) / previous_count) * 100.0
        else:  # abs_change
            value = current_count - previous_count

        triggered = self.apply_operator(value, config.operator, config.threshold)

        logger.info(
            "VulnTrendHandler[%s] mode=%s curr=%.0f prev=%.0f %s=%.2f %s %.0f -> triggered=%s",
            config.metric_key, self._mode, current_count, previous_count,
            trend_unit, value, config.operator, config.threshold, triggered,
        )
        return value, triggered

    def _build_period_sql(
        self,
        scope_where: str,
        window: int,
        is_previous: bool,
    ) -> str:
        """Build a COUNT query for current or previous window period."""
        fragments: list[str] = []

        # Base filters matching dashboard queries (VulnerabilityMetricsClient.ts)
        # deleted_at IS NULL: exclude soft-deleted records (critical — without this count is ~4x inflated)
        # Wiz active filter: exclude inactive Wiz records (matches PowerBI u_active=true logic)
        fragments.append("deleted_at IS NULL")
        fragments.append("(source != 'WIZ' OR is_active = true OR status = 'Fixed')")
        fragments.append("install_status NOT IN ('Retired', 'Disposed')")
        fragments.append(
            "LOWER(configuration_item) NOT IN ("
            "SELECT LOWER(name) FROM assets "
            "WHERE deleted_at IS NULL AND is_exempt_from_patch = true"
            ")"
        )

        # Use details->>'closed_at' for closure tracking (deleted_at is never
        # set in vulnerability_findings; closures use status='Fixed' + closed_at)
        closed_at = "(details->>'closed_at')::timestamp"

        if self._mode == "open":
            if not is_previous:
                # Currently open vulns
                fragments.append("status IN ('Active', 'New', 'Re-Opened')")
            else:
                # Open N months ago = currently open + closed within last N months
                # (those were still open before they got closed)
                fragments.append(
                    f"(status IN ('Active', 'New', 'Re-Opened') "
                    f"OR (status = 'Fixed' AND {closed_at} >= NOW() - INTERVAL '{window} months'))"
                )
        elif self._mode == "closed":
            fragments.append("status = 'Fixed'")
            fragments.append(f"{closed_at} IS NOT NULL")
            if not is_previous:
                fragments.append(f"{closed_at} >= NOW() - INTERVAL '{window} months'")
            else:
                fragments.append(f"{closed_at} >= NOW() - INTERVAL '{window * 2} months'")
                fragments.append(f"{closed_at} < NOW() - INTERVAL '{window} months'")
        elif self._mode == "discovered":
            fragments.append("status IN ('Active', 'New', 'Re-Opened')")
            if not is_previous:
                fragments.append(f"first_found_at >= NOW() - INTERVAL '{window} months'")
            else:
                fragments.append(f"first_found_at >= NOW() - INTERVAL '{window * 2} months'")
                fragments.append(f"first_found_at < NOW() - INTERVAL '{window} months'")

        if scope_where:
            fragments.append(scope_where)

        where = " AND ".join(f for f in fragments if f)
        where_clause = f"WHERE {where}" if where else ""
        return f"SELECT COUNT(*) FROM {self._table} {where_clause}"
