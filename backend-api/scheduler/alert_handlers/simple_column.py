"""
alert_handlers/simple_column.py
AnnoPulse — SimpleColumnHandler

Reads a single numeric column from a DB view or table.
Optional scope filter applied via scope_column WHERE clause.

handler_config shape:
{
    "view":             "v_code_quality_summary",
    "column":           "critical_defects",
    "scope_column":     null,                    # null = no scope filter
    "all_scope_value":  "All Endpoints"          # optional override
}
"""

from __future__ import annotations

import logging

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from ..alert_models import AlertConfigRead, AlertMetricDef
from ._base import BaseAlertHandler

logger = logging.getLogger(__name__)


class SimpleColumnHandler(BaseAlertHandler):
    def __init__(self, metric_def: AlertMetricDef) -> None:
        super().__init__(metric_def)
        self._view:          str       = self.cfg["view"]
        self._column:        str       = self.cfg["column"]
        self._scope_column:  str | None = self.cfg.get("scope_column")
        self._all_scope_val: str       = self.cfg.get("all_scope_value", "All Endpoints")

    async def evaluate(
        self,
        config: AlertConfigRead,
        session: AsyncSession,
    ) -> tuple[float | None, bool]:
        scope_frag, params = self.scope_where(
            config.scope,
            self._scope_column,
            all_scope_value=self._all_scope_val,
        )
        where = self.build_where_clause([scope_frag])

        sql = f"SELECT {self._column} FROM {self._view} {where} LIMIT 1"

        logger.debug(
            "SimpleColumnHandler %s | scope=%s | sql=%s | params=%s",
            config.metric_key, config.scope, sql, params,
        )

        row = await session.execute(text(sql), params)
        result = row.first()

        if result is None or result[0] is None:
            logger.warning(
                "SimpleColumnHandler %s scope=%s returned no rows",
                config.metric_key, config.scope,
            )
            return None, False

        value = float(result[0])
        triggered = self.apply_operator(value, config.operator, config.threshold)

        logger.debug(
            "SimpleColumnHandler %s | value=%.4f %s %.4f -> triggered=%s",
            config.metric_key, value, config.operator, config.threshold, triggered,
        )
        return value, triggered
