"""
scheduler/handlers/snyk.py
Snyk — Dependency vulnerabilities (library CVEs, license compliance, fix recs)

Thin wrapper around snyk_sync.py (the production-grade sync script).
The actual logic lives in snyk_sync.py which supports:
  - Parallel API fetching (10 workers)
  - Daily sync (new/closed/reopened/updated detection)
  - Backfill mode (delete + re-insert all)
  - Scheduler DB integration (reads import_job_configs, logs to import_job_runs)
  - Global fix version cache with thread-safe locking
"""

import asyncio
import logging
import os

from scheduler.executor import BaseToolHandler, ResolvedJobContext
from scheduler.models import ExecutionResult


def _ensure_db_env():
    """Load DB env vars from .env if not already set (for local dev runs)."""
    if os.environ.get("DATA_DB_USER"):
        return  # already set (Docker or explicit env)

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
            if key in ("DB_HOST", "DB_PORT", "DB_NAME", "DATA_DB_USER", "DATA_DB_PASSWORD", "SNYK_TOKEN"):
                os.environ.setdefault(key, val)

_ensure_db_env()

from scheduler.handlers import snyk_sync

logger = logging.getLogger(__name__)


class SnykHandler(BaseToolHandler):

    @property
    def tool_key(self) -> str:
        return "snyk"

    async def fetch_data(self, ctx: ResolvedJobContext) -> ExecutionResult:
        """
        Delegates to snyk_sync.py which handles all Snyk API fetching,
        parsing, DB writes, and run logging.

        ctx.auth_token  → Snyk API token (from vault or env)
        ctx.projects    → org:project pairs (from import_job_configs)
        ctx.historical  → True = backfill mode, False = daily sync
        ctx.date_start  → Cutoff date override
        """
        # Configure auth from resolved vault secret
        if ctx.auth_token:
            snyk_sync.SNYK_TOKEN = ctx.auth_token
            snyk_sync.HEADERS["Authorization"] = f"token {ctx.auth_token}"

        # Override projects from scheduler config if provided
        if ctx.projects:
            snyk_sync._DB_PROJECTS = snyk_sync.parse_db_projects(ctx.projects)

        # Override cutoff date if provided
        if ctx.date_start:
            snyk_sync.CUTOFF_DATE = ctx.date_start

        # Run in thread pool since snyk_sync uses synchronous requests + psycopg2
        loop = asyncio.get_event_loop()

        mode = "backfill" if ctx.historical else "daily_sync"
        logger.info("[snyk] Starting %s mode", mode)

        try:
            if ctx.historical:
                result = await loop.run_in_executor(
                    None, lambda: snyk_sync.run_backfill(skip_db_log=True)
                )
            else:
                result = await loop.run_in_executor(
                    None, lambda: snyk_sync.run_daily_sync(skip_db_log=True)
                )

            result = result or {}
            logger.info("[snyk] %s completed: %s", mode, result.get("status", "success"))
            return ExecutionResult(
                records_imported=result.get("records_imported", 0),
                records_updated=result.get("records_updated", 0),
                records_errored=result.get("records_errored", 0),
                metadata=result.get("metadata", {"mode": mode}),
            )
        except Exception as e:
            logger.error("[snyk] %s failed: %s", mode, str(e))
            return ExecutionResult(
                records_errored=1,
                metadata={"mode": mode, "status": "failed", "error": str(e)},
            )
