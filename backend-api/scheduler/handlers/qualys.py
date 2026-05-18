"""
scheduler/handlers/qualys.py
Qualys VMDR Detection Ingestion — Thin Wrapper

Thin wrapper around qualys_sync.py.
Delegates to qualys_sync.run_sync() which fetches sev 4+5 confirmed
detections from the Qualys Detection API, correlates them with CMDB
and ServiceNow, and upserts into qualys_vulnerability_findings.
"""

import asyncio
import logging
import os

from scheduler.executor import BaseToolHandler, ResolvedJobContext
from scheduler.models import ExecutionResult


def _ensure_db_env():
    """Load DB + Qualys + SNOW env vars from .env if not already set (local dev)."""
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
                "QUALYS_USERNAME", "QUALYS_PASSWORD", "QUALYS_DET_URL", "QUALYS_KB_URL",
            ):
                os.environ.setdefault(key, val)


_ensure_db_env()

from scheduler.handlers import qualys_sync  # noqa: E402

logger = logging.getLogger(__name__)


class QualysHandler(BaseToolHandler):

    @property
    def tool_key(self) -> str:
        return "qualys"

    async def fetch_data(self, ctx: ResolvedJobContext) -> ExecutionResult:
        """
        Delegates to qualys_sync.run_sync().

        qualys_sync uses synchronous requests + psycopg2, so we run in a
        thread pool executor to avoid blocking the event loop.

        ctx.endpoint   -> Qualys API URL override (optional)
        ctx.auth_token -> Qualys password override (optional)
        """
        # Allow endpoint / credentials to be overridden from the job config
        original_url  = qualys_sync.QUALYS_DET_URL
        original_user = qualys_sync.QUALYS_USERNAME
        original_pass = qualys_sync.QUALYS_PASSWORD

        if ctx.endpoint:
            qualys_sync.QUALYS_DET_URL = ctx.endpoint
        if ctx.auth_token:
            qualys_sync.QUALYS_PASSWORD = ctx.auth_token

        loop = asyncio.get_event_loop()
        logger.info("[qualys] Starting Qualys VMDR detection sync")

        try:
            result = await loop.run_in_executor(
                None, lambda: qualys_sync.run_sync(skip_db_log=True)
            )
            result = result or {}

            status = result.get("status", "unknown")
            logger.info(
                "[qualys] Sync completed: status=%s detections=%s inserted=%s updated=%s deactivated=%s",
                status,
                result.get("total_detections", 0),
                result.get("inserted", 0),
                result.get("updated", 0),
                result.get("deactivated", 0),
            )

            return ExecutionResult(
                records_imported=result.get("inserted", 0),
                records_updated=result.get("updated", 0),
                records_errored=1 if status == "failed" else 0,
                metadata={
                    "status":           status,
                    "total_detections": result.get("total_detections", 0),
                    "unique_ips":       result.get("unique_ips", 0),
                    "deactivated":      result.get("deactivated", 0),
                    "error":            result.get("error"),
                },
            )

        except Exception as exc:
            logger.error("[qualys] Sync failed: %s", str(exc))
            return ExecutionResult(
                records_errored=1,
                metadata={"status": "failed", "error": str(exc)},
            )
        finally:
            qualys_sync.QUALYS_DET_URL  = original_url
            qualys_sync.QUALYS_USERNAME = original_user
            qualys_sync.QUALYS_PASSWORD = original_pass
