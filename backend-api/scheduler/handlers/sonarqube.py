"""
scheduler/handlers/sonarqube.py
SonarQube — Code vulnerabilities (SAST findings from SonarQube STS + SFCC instances)

Thin wrapper around sonarqube_sync.py (the production-grade sync script).
The actual logic lives in sonarqube_sync.py which supports:
  - Parallel API fetching
  - Daily sync (new/closed/reopened detection)
  - Backfill mode (delete + re-insert all)
  - Scheduler DB integration (reads import_job_configs, logs to import_job_runs)
  - Dual SonarQube instances (STS + SFCC)
"""

import asyncio
import logging
import os

from scheduler.executor import BaseToolHandler, ResolvedJobContext
from scheduler.models import ExecutionResult


def _ensure_db_env():
    """Load DB and SonarQube env vars from .env if not already set."""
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
                        "SONARQUBE_TOKEN", "SONARQUBE_TOKEN_SFCC",
                        "SONARQUBE_URL", "SONARQUBE_URL_SFCC",
                        "SONARQUBE_STS_INSTANCE_ID", "SONARQUBE_SFCC_INSTANCE_ID"):
                os.environ.setdefault(key, val)

_ensure_db_env()

from scheduler.handlers import sonarqube_sync

logger = logging.getLogger(__name__)


class SonarQubeHandler(BaseToolHandler):

    @property
    def tool_key(self) -> str:
        return "sonarqube"

    async def fetch_data(self, ctx: ResolvedJobContext) -> ExecutionResult:
        """
        Delegates to sonarqube_sync.py which handles all SonarQube API fetching,
        parsing, DB writes, and run logging.

        ctx.endpoint    → Comma-separated: "STS_URL,SFCC_URL" (from import_job_configs)
        ctx.auth_token  → SonarQube API token (from vault or env)
        ctx.projects    → project keys (from import_job_configs)
        ctx.historical  → True = backfill mode, False = daily sync
        ctx.date_start  → Cutoff date override
        """
        # Override endpoints from DB config (comma-separated: STS,SFCC)
        if ctx.endpoint:
            endpoints = [e.strip() for e in ctx.endpoint.split(",") if e.strip()]
            if len(endpoints) >= 1:
                sonarqube_sync.STS_BASE_URL = endpoints[0]
                logger.info("[sonarqube] STS endpoint from DB: %s", endpoints[0])
            if len(endpoints) >= 2:
                sonarqube_sync.SFCC_BASE_URL = endpoints[1]
                logger.info("[sonarqube] SFCC endpoint from DB: %s", endpoints[1])

        # Configure auth from resolved vault secret
        if ctx.auth_token:
            sonarqube_sync.STS_API_KEY = ctx.auth_token

        # Override projects from scheduler config if provided
        if ctx.projects:
            sonarqube_sync._DB_PROJECTS = sonarqube_sync.parse_db_projects(ctx.projects)

        # Override cutoff date if provided
        if ctx.date_start:
            sonarqube_sync.CUTOFF_DATE = ctx.date_start

        # Run in thread pool since sonarqube_sync uses synchronous requests + psycopg2
        loop = asyncio.get_event_loop()

        mode = "backfill" if ctx.historical else "daily_sync"
        logger.info("[sonarqube] Starting %s mode", mode)

        try:
            if ctx.historical:
                result = await loop.run_in_executor(
                    None, lambda: sonarqube_sync.run_backfill(skip_db_log=True)
                )
            else:
                result = await loop.run_in_executor(
                    None, lambda: sonarqube_sync.run_daily_sync(skip_db_log=True)
                )

            result = result or {}
            logger.info("[sonarqube] %s completed: %s", mode, result.get("status", "success"))
            return ExecutionResult(
                records_imported=result.get("records_imported", 0),
                records_updated=result.get("records_updated", 0),
                records_errored=result.get("records_errored", 0),
                metadata=result.get("metadata", {"mode": mode}),
            )
        except Exception as e:
            logger.error("[sonarqube] %s failed: %s", mode, str(e))
            return ExecutionResult(
                records_errored=1,
                metadata={"mode": mode, "status": "failed", "error": str(e)},
            )
