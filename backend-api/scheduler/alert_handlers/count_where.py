"""
alert_handlers/count_where.py
AnnoPulse — CountWhereHandler

Counts rows in a table matching a fixed WHERE condition.
Optional scope filter and optional sliding time window.

handler_config shape:
{
    "table":            "v_snyk_open_vulns",
    "where_column":     "severity",
    "where_value":      "critical",
    "window_hours":     24,              # optional
    "scope_column":     null,            # null = no scope filter
    "all_scope_value":  "All Endpoints"  # optional
}
"""

from __future__ import annotations

import logging

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from ..alert_models import AlertConfigRead, AlertMetricDef
from ._base import BaseAlertHandler

logger = logging.getLogger(__name__)


class CountWhereHandler(BaseAlertHandler):
    def __init__(self, metric_def: AlertMetricDef) -> None:
        super().__init__(metric_def)
        self._table:         str       = self.cfg["table"]
        self._where_col:     str       = self.cfg["where_column"]
        self._where_val:     str       = str(self.cfg["where_value"])
        self._window_hours:  int | None = self.cfg.get("window_hours")
        self._scope_column:  str | None = self.cfg.get("scope_column")
        self._all_scope_val: str       = self.cfg.get("all_scope_value", "All Endpoints")

    async def evaluate(
        self,
        config: AlertConfigRead,
        session: AsyncSession,
    ) -> tuple[float | None, bool]:
        fragments: list[str] = []
        params: dict = {
            "where_val": self._where_val,
        }

        fragments.append(f"{self._where_col} = :where_val")

        scope_frag, scope_params = self.scope_where(
            config.scope,
            self._scope_column,
            all_scope_value=self._all_scope_val,
        )
        if scope_frag:
            fragments.append(scope_frag)
            params.update(scope_params)

        if self._window_hours:
            fragments.append(f"created_at >= NOW() - INTERVAL '{self._window_hours} hours'")

        where = self.build_where_clause(fragments)
        sql = f"SELECT COUNT(*) FROM {self._table} {where}"

        logger.debug(
            "CountWhereHandler %s | scope=%s | sql=%s | params=%s",
            config.metric_key, config.scope, sql, params,
        )

        row = await session.execute(text(sql), params)
        count = row.scalar() or 0
        value = float(count)
        triggered = self.apply_operator(value, config.operator, config.threshold)

        logger.debug(
            "CountWhereHandler %s | count=%.0f %s %.0f -> triggered=%s",
            config.metric_key, value, config.operator, config.threshold, triggered,
        )
        return value, triggered
