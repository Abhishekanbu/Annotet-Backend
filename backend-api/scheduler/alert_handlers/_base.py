"""
alert_handlers/_base.py
AnnoPulse — BaseAlertHandler
"""

from __future__ import annotations

import logging
from abc import ABC, abstractmethod
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from ..alert_models import AlertConfigRead, AlertMetricDef

logger = logging.getLogger(__name__)


class BaseAlertHandler(ABC):
    def __init__(self, metric_def: AlertMetricDef) -> None:
        self.metric_def = metric_def
        self.cfg: dict[str, Any] = metric_def.handler_config

    @abstractmethod
    async def evaluate(
        self,
        config: AlertConfigRead,
        session: AsyncSession,
    ) -> tuple[float | None, bool]:
        """
        Returns (metric_value, triggered).
        """

    def apply_operator(self, value: float, operator: str, threshold: float) -> bool:
        ops = {
            "lt":  value <  threshold,
            "lte": value <= threshold,
            "gt":  value >  threshold,
            "gte": value >= threshold,
            "eq":  value == threshold,
        }
        result = ops.get(operator)
        if result is None:
            raise ValueError(f"Unknown operator '{operator}' — must be lt|lte|gt|gte|eq")
        return result

    def scope_where(
        self,
        scope: str,
        scope_column: str | None,
        all_scope_value: str = "All Endpoints",
        param_name: str = "scope_val",
    ) -> tuple[str, dict]:
        if not scope_column:
            # No scope column configured — skip filtering entirely.
            # This is correct for single-row views or tables that
            # don't have per-scope rows (e.g. v_snyk_open_vulns).
            return "", {}
        # When scope_column IS set, always apply the WHERE filter —
        # even for "All" scope — because multi-row views like
        # v_code_quality_by_app have an explicit "All" aggregate row.
        return f"{scope_column} = :{param_name}", {param_name: scope}

    def build_where_clause(self, fragments: list[str]) -> str:
        active = [f for f in fragments if f]
        if not active:
            return ""
        return "WHERE " + " AND ".join(active)
