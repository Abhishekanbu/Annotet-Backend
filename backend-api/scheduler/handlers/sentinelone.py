"""
scheduler/handlers/sentinelone.py
SentinelOne Endpoint Security — Coverage Dashboard Data Ingestion

Thin wrapper around sentinelone_sync.py.
Delegates to sentinelone_sync.run_from_scheduler() which handles:
  - SentinelOne API v2.1 cursor-based pagination
  - Full integrity guards (advisory lock, temporal guard, gap-fill, state machine)
  - Scoped stale deactivation (live/one_time only)
  - CMDB compliance compute (when cmdb_workstations table is populated)

Lifecycle (mirrors umbrella.py exactly):
  1. If DB has zero agents → auto-backfill first, then live sync
  2. If DB has agents → live sync only (backfill skips via gap-fill)
  3. Advisory lock prevents concurrent runs
"""

import logging
import os

import asyncpg

from scheduler.executor import BaseToolHandler, ResolvedJobContext
from scheduler.models import ExecutionResult


def _ensure_db_env():
    """Load DB + SentinelOne env vars from .env if not already set (local dev)."""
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
                "S1_API_BASE_URL", "S1_API_TOKEN",
            ):
                os.environ.setdefault(key, val)


_ensure_db_env()

from scheduler.handlers import sentinelone_sync

logger = logging.getLogger(__name__)


def _build_dsn_from_env() -> str:
    """Build asyncpg-compatible DSN from individual DB env vars."""
    from urllib.parse import quote_plus
    host = os.environ.get("DB_HOST", "localhost")
    port = os.environ.get("DB_PORT", "5432")
    dbname = os.environ.get("DB_NAME", "data-ingestion")
    user = os.environ.get("DATA_DB_USER", "chandra")
    password = quote_plus(os.environ.get("DATA_DB_PASSWORD", ""))
    return f"postgresql://{user}:{password}@{host}:{port}/{dbname}?sslmode=require"


async def _is_db_empty() -> bool:
    """Check if sentinelone_agents table has any data (like umbrella's auto-backfill check)."""
    dsn = _build_dsn_from_env()
    try:
        conn = await asyncpg.connect(dsn)
        try:
            count = await conn.fetchval("SELECT COUNT(*) FROM sentinelone_agents")
            return count == 0
        finally:
            await conn.close()
    except Exception:
        return True  # Table might not exist yet → treat as empty


def _build_config(ctx: ResolvedJobContext, mode: str) -> dict:
    """Build config dict for sentinelone_sync.run_from_scheduler()."""
    config = {
        "sentinel_one_api_base_url": ctx.endpoint or os.environ.get("S1_API_BASE_URL", ""),
        "sentinel_one_api_token": ctx.auth_token or os.environ.get("S1_API_TOKEN", ""),
        "db_dsn": _build_dsn_from_env(),
        "sentinel_one_run_mode": mode,
        "sentinel_one_trigger_source": "scheduler",
    }
    if mode == "backfill" and ctx.date_start:
        config["sentinel_one_window_start"] = ctx.date_start.isoformat()
    if ctx.date_end:
        config["sentinel_one_window_end"] = ctx.date_end.isoformat()
    return config


class SentinelOneHandler(BaseToolHandler):

    @property
    def tool_key(self) -> str:
        return "sentinelone"

    async def fetch_data(self, ctx: ResolvedJobContext) -> ExecutionResult:
        """
        Mirrors Umbrella's daily sync lifecycle:
          1. Check if DB is empty → auto-backfill first
          2. Then run live sync (deactivation + compliance)
          3. If backfill data already exists, gap-fill logic skips duplicates

        ctx.auth_token  -> S1 API token (from vault or env)
        ctx.endpoint    -> S1 API base URL (from import_job_configs)
        ctx.historical  -> True = force backfill only, False = auto (backfill-if-empty then live)
        """
        try:
            # ── Explicit backfill request ────────────────────────────
            if ctx.historical:
                logger.info("[sentinelone] Explicit backfill requested")
                config = _build_config(ctx, "backfill")
                result = await sentinelone_sync.run_from_scheduler(config)
                return self._map_result(result, "backfill")

            # ── Auto-detect: backfill-if-empty then live (like umbrella) ──
            db_empty = await _is_db_empty()
            backfill_result = None

            if db_empty:
                logger.info("[sentinelone] Empty DB detected — running one_time seed first (like umbrella)")
                config_bf = _build_config(ctx, "one_time")
                # one_time = like live but no stale deactivation — perfect for first-time seed
                backfill_result = await sentinelone_sync.run_from_scheduler(config_bf)
                bf_status = backfill_result.get("status", "failed")
                logger.info("[sentinelone] Auto-backfill completed: %s (agents: +%s)",
                            bf_status, backfill_result.get("new_agents", 0))
                if bf_status == "failed":
                    return self._map_result(backfill_result, "backfill")

            # ── Live sync (deactivation + compliance) ────────────────
            logger.info("[sentinelone] Running live sync (deactivation + compliance)")
            config_live = _build_config(ctx, "live")
            live_result = await sentinelone_sync.run_from_scheduler(config_live)

            # Merge counters if we also did a backfill
            if backfill_result and backfill_result.get("status") != "failed":
                live_result["new_agents"] = (
                    live_result.get("new_agents", 0) + backfill_result.get("new_agents", 0)
                )
                live_result["_backfill_run_id"] = backfill_result.get("run_id")

            return self._map_result(live_result, "auto" if db_empty else "live")

        except Exception as e:
            logger.error("[sentinelone] sync failed: %s", str(e))
            return ExecutionResult(
                records_errored=1,
                metadata={"status": "failed", "error": str(e)},
            )

    def _map_result(self, result: dict | None, mode: str) -> ExecutionResult:
        result = result or {}
        return ExecutionResult(
            records_imported=result.get("new_agents", 0),
            records_updated=result.get("agents_updated", 0),
            records_skipped=result.get("agents_skipped_covered", 0),
            records_errored=1 if result.get("status") == "failed" else 0,
            metadata={
                "mode": mode,
                "status": result.get("status", "unknown"),
                "run_id": result.get("run_id"),
                "total_agents_fetched": result.get("total_agents", 0),
                "agents_deactivated": result.get("agents_deactivated", 0),
                "violations_raised": result.get("violations_raised", 0),
                "versions_fetched": result.get("versions_fetched", 0),
                "backfill_run_id": result.get("_backfill_run_id"),
            },
        )
