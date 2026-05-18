"""
scheduler/handlers/servicenow_servers.py
ServiceNow Server Sync — Thin Wrapper

Thin wrapper around servicenow_servers_sync.py.
Delegates to servicenow_servers_sync.run_sync() which fetches servers from
ServiceNow CMDB (cmdb_ci_server) and upserts them into the cmdb_servers table.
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

from scheduler.handlers import servicenow_servers_sync

logger = logging.getLogger(__name__)


class ServiceNowServersHandler(BaseToolHandler):

    @property
    def tool_key(self) -> str:
        return "servicenow_servers"

    async def fetch_data(self, ctx: ResolvedJobContext) -> ExecutionResult:
        """
        Delegates to servicenow_servers_sync.run_sync().

        Uses synchronous requests + psycopg2, so we run in a
        thread pool executor to avoid blocking the event loop.

        ctx.endpoint    -> ServiceNow instance URL (override)
        ctx.auth_token  -> ServiceNow password (override)
        """
        # Override auth from resolved context if available
        original_url = servicenow_servers_sync.SNOW_INSTANCE_URL
        original_user = servicenow_servers_sync.SNOW_USERNAME
        original_pass = servicenow_servers_sync.SNOW_PASSWORD

        if ctx.endpoint:
            servicenow_servers_sync.SNOW_INSTANCE_URL = ctx.endpoint
        if ctx.auth_token:
            servicenow_servers_sync.SNOW_PASSWORD = ctx.auth_token

        loop = asyncio.get_event_loop()
        logger.info("[servicenow_servers] Starting server sync from ServiceNow")

        try:
            result = await loop.run_in_executor(
                None, lambda: servicenow_servers_sync.run_sync(skip_db_log=True)
            )
            result = result or {}

            logger.info("[servicenow_servers] Sync completed: %s", result.get("status", "unknown"))
            return ExecutionResult(
                records_imported=result.get("inserted", 0),
                records_updated=result.get("updated", 0),
                records_errored=1 if result.get("status") == "failed" else 0,
                metadata={
                    "status": result.get("status", "unknown"),
                    "total_fetched": result.get("total_fetched", 0),
                    "soft_deleted": result.get("soft_deleted", 0),
                },
            )
        except Exception as e:
            logger.error("[servicenow_servers] Sync failed: %s", str(e))
            return ExecutionResult(
                records_errored=1,
                metadata={"status": "failed", "error": str(e)},
            )
        finally:
            servicenow_servers_sync.SNOW_INSTANCE_URL = original_url
            servicenow_servers_sync.SNOW_USERNAME = original_user
            servicenow_servers_sync.SNOW_PASSWORD = original_pass
