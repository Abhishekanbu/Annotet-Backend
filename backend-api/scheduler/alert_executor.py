"""
alert_executor.py
AnnoPulse — AlertExecutor

Orchestrates one alert evaluation cycle:
  1. Resolve the correct handler from HANDLER_REGISTRY
  2. Call handler.evaluate(config, session)
  3. For multi-condition alerts, evaluate each condition and apply AND/OR logic
  4. Check cooldown suppression (per-user)
  5. Return an AlertEvalResult carrying user_id
"""

from __future__ import annotations

import logging
from datetime import datetime, timedelta, timezone

from sqlalchemy.ext.asyncio import AsyncSession

from .alert_handlers import HANDLER_REGISTRY
from .alert_models import (
    AlertCondition,
    AlertConfigRead,
    AlertEvalResult,
    AlertMetricDef,
    ConditionEvalResult,
)

__all__ = ["AlertExecutor", "HANDLER_REGISTRY"]

logger = logging.getLogger(__name__)


class AlertExecutor:
    def __init__(self) -> None:
        self._handler_cache: dict[str, object] = {}

    def _get_handler(self, metric_def: AlertMetricDef):
        if metric_def.metric_key not in self._handler_cache:
            handler_cls = HANDLER_REGISTRY.get(metric_def.handler_type)
            if handler_cls is None:
                raise ValueError(
                    f"Unknown handler_type '{metric_def.handler_type}' "
                    f"for metric '{metric_def.metric_key}' — "
                    f"valid types: {list(HANDLER_REGISTRY)}"
                )
            self._handler_cache[metric_def.metric_key] = handler_cls(metric_def)
            logger.debug(
                "Cached handler %s for metric %s",
                metric_def.handler_type, metric_def.metric_key,
            )
        return self._handler_cache[metric_def.metric_key]

    def _is_suppressed(
        self,
        config: AlertConfigRead,
        last_triggered_at: datetime | None,
    ) -> bool:
        """
        Return True if the alert is within its cooldown window.
        Cooldown is per-user: last_triggered_at must be fetched with
        the alert owner's user_id filter.
        """
        if config.cooldown_min <= 0 or last_triggered_at is None:
            return False
        now = datetime.now(tz=timezone.utc)
        if last_triggered_at.tzinfo is None:
            last_triggered_at = last_triggered_at.replace(tzinfo=timezone.utc)
        window = timedelta(minutes=config.cooldown_min)
        return (now - last_triggered_at) < window

    async def _evaluate_single_condition(
        self,
        metric_key: str,
        operator: str,
        threshold: float,
        config: AlertConfigRead,
        metric_defs: dict[str, AlertMetricDef],
        session: AsyncSession,
    ) -> ConditionEvalResult:
        """Evaluate a single condition (primary or additional)."""
        metric_def = metric_defs.get(metric_key)
        if not metric_def:
            return ConditionEvalResult(
                metric_key=metric_key,
                metric_value=None,
                threshold=threshold,
                operator=operator,
                triggered=False,
                error=f"No metric definition found for '{metric_key}'",
            )

        try:
            handler = self._get_handler(metric_def)
            # Create a temporary config-like object with this condition's operator/threshold
            # The handler reads config.operator and config.threshold for evaluation
            eval_config = config.model_copy(
                update={"metric_key": metric_key, "operator": operator, "threshold": threshold}
            )
            metric_value, triggered = await handler.evaluate(eval_config, session)
            return ConditionEvalResult(
                metric_key=metric_key,
                metric_value=metric_value,
                threshold=threshold,
                operator=operator,
                triggered=triggered,
            )
        except Exception as exc:
            logger.exception(
                "Condition error for metric %s scope %s: %s",
                metric_key, config.scope, exc,
            )
            return ConditionEvalResult(
                metric_key=metric_key,
                metric_value=None,
                threshold=threshold,
                operator=operator,
                triggered=False,
                error=str(exc),
            )

    async def evaluate(
        self,
        config: AlertConfigRead,
        metric_def: AlertMetricDef,
        session: AsyncSession,
        last_triggered_at: datetime | None = None,
        metric_defs: dict[str, AlertMetricDef] | None = None,
    ) -> AlertEvalResult:
        base = dict(
            metric_key=config.metric_key,
            dashboard_key=config.dashboard_key,
            scope=config.scope,
            user_id=config.user_id,           # propagated to log + notifier
            display_name=config.display_name,
            alert_config_id=config.id,
            threshold=config.threshold,
            operator=config.operator,
            condition_logic=config.condition_logic,
        )

        # ── Single-condition (backward compatible) ──
        if config.condition_logic == "single" or not config.resolved_conditions:
            try:
                handler = self._get_handler(metric_def)
                metric_value, triggered = await handler.evaluate(config, session)
            except Exception as exc:
                logger.exception(
                    "Handler error for metric %s scope %s user %s: %s",
                    config.metric_key, config.scope, config.user_id, exc,
                )
                return AlertEvalResult(**base, metric_value=None, triggered=False, error=str(exc))

            suppressed = False
            if triggered and self._is_suppressed(config, last_triggered_at):
                suppressed = True
                logger.debug(
                    "Alert %s scope=%s user=%s suppressed — within %d min cooldown",
                    config.metric_key, config.scope, config.user_id, config.cooldown_min,
                )

            return AlertEvalResult(
                **base,
                metric_value=metric_value,
                triggered=triggered,
                suppressed=suppressed,
            )

        # ── Multi-condition (AND/OR) ──
        all_defs = metric_defs or {}
        # Ensure the primary metric_def is in the lookup
        all_defs[metric_def.metric_key] = metric_def

        condition_results: list[ConditionEvalResult] = []

        # Evaluate primary condition (from alert_configs row itself)
        primary = await self._evaluate_single_condition(
            config.metric_key, config.operator, config.threshold,
            config, all_defs, session,
        )
        condition_results.append(primary)

        # Evaluate additional conditions (from alert_conditions table)
        for cond in config.resolved_conditions:
            cond_result = await self._evaluate_single_condition(
                cond.metric_key, cond.operator, cond.threshold,
                config, all_defs, session,
            )
            condition_results.append(cond_result)

        # Check for errors in any condition
        errors = [cr for cr in condition_results if cr.error]
        if errors:
            error_msgs = "; ".join(f"{e.metric_key}: {e.error}" for e in errors)
            return AlertEvalResult(
                **base,
                metric_value=primary.metric_value,
                triggered=False,
                error=f"Condition errors: {error_msgs}",
                condition_results=condition_results,
            )

        # Apply AND/OR logic
        if config.condition_logic == "and":
            triggered = all(cr.triggered for cr in condition_results)
        else:  # "or"
            triggered = any(cr.triggered for cr in condition_results)

        suppressed = False
        if triggered and self._is_suppressed(config, last_triggered_at):
            suppressed = True
            logger.debug(
                "Alert %s scope=%s user=%s suppressed (multi-condition %s) — within %d min cooldown",
                config.metric_key, config.scope, config.user_id,
                config.condition_logic, config.cooldown_min,
            )

        logger.info(
            "Multi-condition (%s) eval: %s — results: %s → triggered=%s",
            config.condition_logic,
            config.metric_key,
            [(cr.metric_key, cr.triggered) for cr in condition_results],
            triggered,
        )

        return AlertEvalResult(
            **base,
            metric_value=primary.metric_value,
            triggered=triggered,
            suppressed=suppressed,
            condition_results=condition_results,
        )
