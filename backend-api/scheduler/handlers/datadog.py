"""
scheduler/handlers/datadog.py
Datadog — Application & Service performance metrics (RUM + APM)

Thin wrapper around datadog_sync.py (the production-grade sync script).
The actual logic lives in datadog_sync.py which supports:
  - Daily sync (scalar API — last 24h of metrics)
  - Backfill mode (timeseries API — historical date range)
  - Project mapping integration (datadog_rum / datadog_apm from projectMapping.json)
"""

import asyncio
import logging
import os

from scheduler.executor import BaseToolHandler, ResolvedJobContext
from scheduler.models import ExecutionResult


def _ensure_db_env():
    """Load DB and Datadog env vars from .env if not already set."""
    env_path = os.path.join(os.path.dirname(__file__), "..", "..", ".env")
    if not os.path.exists(env_path):
        return

    with open(env_path) as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, _, val = line.partition("=")
            key = key.strip()
            val = val.strip().strip('"')
            if key in ("DB_HOST", "DB_PORT", "DB_NAME", "DATA_DB_USER", "DATA_DB_PASSWORD",
                        "DATADOG_API", "DATADOG_APP_KEY", "DD_API_KEY", "DD_SITE"):
                os.environ.setdefault(key, val)

_ensure_db_env()

from scheduler.handlers import datadog_sync

logger = logging.getLogger(__name__)


class DatadogHandler(BaseToolHandler):

    @property
    def tool_key(self) -> str:
        return "datadog"

    async def fetch_data(self, ctx: ResolvedJobContext) -> ExecutionResult:
        """
        Delegates to datadog_sync.py which handles all Datadog API fetching,
        parsing, DB writes, and run logging.

        ctx.auth_token  → Datadog API key (from vault or env)
        ctx.projects    → ["rum:app_id", "apm:service_name"] (from import_job_configs)
        ctx.historical  → True = backfill mode, False = daily sync
        ctx.date_start  → Cutoff date override
        """
        # Configure auth from resolved vault secret
        if ctx.auth_token:
            datadog_sync.DATADOG_API_KEY = ctx.auth_token
            datadog_sync.HEADERS["DD-API-KEY"] = ctx.auth_token

        # Override projects from scheduler config if provided
        if ctx.projects:
            parsed = datadog_sync.parse_db_projects(ctx.projects)
            if parsed["rum"] or parsed["apm"]:
                datadog_sync._DB_PROJECTS = parsed

        # Override cutoff date if provided
        if ctx.date_start:
            datadog_sync.CUTOFF_DATE = ctx.date_start

        # Run in thread pool since datadog_sync uses synchronous requests + psycopg2
        loop = asyncio.get_event_loop()

        mode = "backfill" if ctx.historical else "daily_sync"
        logger.info("[datadog] Starting %s mode", mode)

        try:
            if ctx.historical:
                result = await loop.run_in_executor(
                    None, lambda: datadog_sync.run_backfill(skip_db_log=True)
                )
            else:
                result = await loop.run_in_executor(
                    None, lambda: datadog_sync.run_daily_sync(skip_db_log=True)
                )

            result = result or {}
            logger.info("[datadog] %s completed: %s", mode, result.get("status", "success"))
            return ExecutionResult(
                records_imported=result.get("records_imported", 0),
                records_updated=result.get("records_updated", 0),
                records_errored=result.get("records_errored", 0),
                metadata=result.get("metadata", {"mode": mode}),
            )
        except Exception as e:
            logger.error("[datadog] %s failed: %s", mode, str(e))
            return ExecutionResult(
                records_errored=1,
                metadata={"mode": mode, "status": "failed", "error": str(e)},
            )
