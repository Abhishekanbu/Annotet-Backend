"""
alert_handlers/time_age.py
AnnoPulse — TimeAgeHandler

Measures hours since the most recent value of a timestamp column.

handler_config shape:
{
    "view":             "v_s1_sync_status",
    "timestamp_column": "last_synced_at",
    "scope_column":     "os_platform",
    "all_scope_value":  "All Endpoints"
}
"""

from __future__ import annotations

import logging

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from ..alert_models import AlertConfigRead, AlertMetricDef
from ._base import BaseAlertHandler

logger = logging.getLogger(__name__)


class TimeAgeHandler(BaseAlertHandler):
    def __init__(self, metric_def: AlertMetricDef) -> None:
        super().__init__(metric_def)
        self._view:           str       = self.cfg["view"]
        self._ts_column:      str       = self.cfg["timestamp_column"]
        self._scope_column:   str | None = self.cfg.get("scope_column")
        self._all_scope_val:  str       = self.cfg.get("all_scope_value", "All Endpoints")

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

        sql = f"""
            SELECT EXTRACT(EPOCH FROM (NOW() - MAX({self._ts_column}))) / 3600.0
            FROM   {self._view}
            {where}
        """

        logger.debug(
            "TimeAgeHandler %s | scope=%s | sql=%s | params=%s",
            config.metric_key, config.scope, sql.strip(), params,
        )

        row = await session.execute(text(sql), params)
        raw = row.scalar()

        if raw is None:
            logger.warning(
                "TimeAgeHandler %s scope=%s: timestamp column is NULL — no data",
                config.metric_key, config.scope,
            )
            return None, False

        age_hours = float(raw)
        triggered = self.apply_operator(age_hours, config.operator, config.threshold)

        logger.debug(
            "TimeAgeHandler %s | age_hours=%.2f %s %.2f -> triggered=%s",
            config.metric_key, age_hours, config.operator, config.threshold, triggered,
        )
        return age_hours, triggered
