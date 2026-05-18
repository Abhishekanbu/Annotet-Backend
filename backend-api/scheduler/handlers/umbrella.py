"""
scheduler/handlers/umbrella.py
Cisco Umbrella — Coverage Dashboard Data Ingestion

Thin wrapper around umbrella_sync.py.
Delegates to umbrella_sync.run_backfill() or run_daily_sync() which handle:
  - OAuth2 client_credentials token management
  - Page-based API pagination (roaming computers, networks, policies, categories)
  - Full integrity guards (advisory lock, temporal guard, gap-fill, state machine)
  - Scoped stale deactivation (live/one_time only)
  - CMDB compliance compute (when cmdb_workstations table is populated)
"""

import asyncio
import logging
import os

from scheduler.executor import BaseToolHandler, ResolvedJobContext
from scheduler.models import ExecutionResult


def _ensure_db_env():
    """Load DB + Umbrella env vars from .env if not already set (local dev)."""
    if os.environ.get("DATA_DB_USER"):
        return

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
            if key in (
                "DB_HOST", "DB_PORT", "DB_NAME", "DATA_DB_USER", "DATA_DB_PASSWORD",
                "UMBRELLA_API_KEY", "UMBRELLA_KEY_SECRET", "UMBRELLA_ORG_ID",
            ):
                os.environ.setdefault(key, val)


_ensure_db_env()

from scheduler.handlers import umbrella_sync

logger = logging.getLogger(__name__)


class UmbrellaHandler(BaseToolHandler):

    @property
    def tool_key(self) -> str:
        return "umbrella"

    async def fetch_data(self, ctx: ResolvedJobContext) -> ExecutionResult:
        """
        Delegates to umbrella_sync.py.

        ctx.auth_token  → Umbrella API key (from vault or env)
        ctx.endpoint    → API base URL (from import_job_configs)
        ctx.historical  → True = backfill, False = daily sync
        ctx.date_start  → Override window start (optional)
        """
        # Configure auth from resolved context (override env defaults)
        original_key = umbrella_sync.UMBRELLA_API_KEY
        if ctx.auth_token:
            umbrella_sync.UMBRELLA_API_KEY = ctx.auth_token

        # Set base URL from DB config (always restore to avoid stale global)
        original_base = umbrella_sync.UMBRELLA_API_BASE
        if ctx.endpoint:
            umbrella_sync.UMBRELLA_API_BASE = ctx.endpoint

        # Run in thread pool (umbrella_sync uses synchronous requests + psycopg2)
        loop = asyncio.get_event_loop()
        mode = "backfill" if ctx.historical else "daily_sync"
        logger.info("[umbrella] Starting %s mode", mode)

        try:
            if ctx.historical:
                result = await loop.run_in_executor(
                    None, lambda: umbrella_sync.run_backfill(skip_db_log=True)
                )
            else:
                result = await loop.run_in_executor(
                    None, lambda: umbrella_sync.run_daily_sync(skip_db_log=True)
                )

            result = result or {}

            # Map sync result dict to ExecutionResult
            # (daemon owns import_job_runs — we only return counts)
            logger.info("[umbrella] %s completed: %s", mode, result.get("status", "unknown"))
            return ExecutionResult(
                records_imported=result.get("new_devices", 0),
                records_updated=result.get("devices_updated", 0),
                records_skipped=result.get("devices_skipped_covered", 0),
                records_errored=1 if result.get("status") == "failed" else 0,
                metadata={
                    "mode": mode,
                    "status": result.get("status", "unknown"),
                    "run_id": result.get("run_id"),
                    "roaming_computers_fetched": result.get("roaming_computers_fetched", 0),
                    "devices_deactivated": result.get("devices_deactivated", 0),
                    "violations_raised": result.get("violations_raised", 0),
                    "networks_synced": result.get("networks_synced", 0),
                    "destination_lists_synced": result.get("destination_lists_synced", 0),
                    "categories_synced": result.get("categories_synced", 0),
                },
            )
        except Exception as e:
            logger.error("[umbrella] %s failed: %s", mode, str(e))
            return ExecutionResult(
                records_errored=1,
                metadata={"mode": mode, "status": "failed", "error": str(e)},
            )
        finally:
            umbrella_sync.UMBRELLA_API_BASE = original_base
            umbrella_sync.UMBRELLA_API_KEY = original_key
