"""
scheduler/handlers/assets.py
Assets Table Sync — Thin Wrapper

Thin wrapper around assets_sync.py.
Delegates to assets_sync.run_sync() which reads servers from the already-synced
cmdb_servers table and network devices from ServiceNow API, then upserts into assets.
"""

import asyncio
import logging
import os

from scheduler.executor import BaseToolHandler, ResolvedJobContext
from scheduler.models import ExecutionResult


def _ensure_db_env():
    """Load DB + SNOW env vars from .env if not already set (local dev)."""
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
                "SNOW_INSTANCE_URL", "SNOW_USERNAME", "SNOW_PASSWORD",
            ):
                os.environ.setdefault(key, val)


_ensure_db_env()

from scheduler.handlers import assets_sync  # noqa: E402

logger = logging.getLogger(__name__)


class AssetsHandler(BaseToolHandler):

    @property
    def tool_key(self) -> str:
        return "assets"

    async def fetch_data(self, ctx: ResolvedJobContext) -> ExecutionResult:
        """
        Delegates to assets_sync.run_sync().

        assets_sync uses synchronous psycopg2 + requests, so we run in a
        thread pool executor to avoid blocking the event loop.
        """
        original_url  = assets_sync.SNOW_INSTANCE_URL
        original_user = assets_sync.SNOW_USERNAME
        original_pass = assets_sync.SNOW_PASSWORD

        if ctx.endpoint:
            assets_sync.SNOW_INSTANCE_URL = ctx.endpoint
        if ctx.auth_token:
            assets_sync.SNOW_PASSWORD = ctx.auth_token

        loop = asyncio.get_event_loop()
        logger.info("[assets] Starting assets table sync")

        try:
            result = await loop.run_in_executor(
                None, lambda: assets_sync.run_sync(skip_db_log=True)
            )
            result = result or {}

            status = result.get("status", "unknown")
            logger.info(
                "[assets] Sync completed: status=%s total=%s inserted=%s updated=%s "
                "deactivated=%s (servers=%s, network=%s)",
                status,
                result.get("total_rows", 0),
                result.get("inserted", 0),
                result.get("updated", 0),
                result.get("deactivated", 0),
                result.get("server_rows", 0),
                result.get("network_rows", 0),
            )

            return ExecutionResult(
                records_imported=result.get("inserted", 0),
                records_updated=result.get("updated", 0),
                records_errored=1 if status == "failed" else 0,
                metadata={
                    "status":       status,
                    "total_rows":   result.get("total_rows", 0),
                    "server_rows":  result.get("server_rows", 0),
                    "network_rows": result.get("network_rows", 0),
                    "deactivated":  result.get("deactivated", 0),
                    "error":        result.get("error"),
                },
            )

        except Exception as exc:
            logger.error("[assets] Sync failed: %s", str(exc))
            return ExecutionResult(
                records_errored=1,
                metadata={"status": "failed", "error": str(exc)},
            )
        finally:
            assets_sync.SNOW_INSTANCE_URL = original_url
            assets_sync.SNOW_USERNAME     = original_user
            assets_sync.SNOW_PASSWORD     = original_pass
