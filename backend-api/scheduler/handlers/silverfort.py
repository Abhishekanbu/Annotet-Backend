"""
silverfort.py — Scheduler handler for Silverfort identity security data.

Thin wrapper around silverfort_sync.py that implements the BaseToolHandler
interface. Pattern: mirrors umbrella.py / sentinelone.py.
"""

from __future__ import annotations

import asyncio
import logging
import os
from pathlib import Path

logger = logging.getLogger(__name__)


def _ensure_env():
    """Load .env if vars aren't already in the environment."""
    needed = ["SF_API_BASE_URL", "SF_SA_USER_ID", "SF_SA_USER_SECRET"]
    if all(os.environ.get(k) for k in needed):
        return

    env_path = Path(__file__).resolve().parent.parent.parent / ".env"
    if not env_path.exists():
        env_path = Path(__file__).resolve().parent.parent / ".env"
    if not env_path.exists():
        logger.warning("[SilverfortHandler] .env not found, relying on OS env")
        return

    logger.info("[SilverfortHandler] Loading env from %s", env_path)
    for line in env_path.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, val = line.partition("=")
        key, val = key.strip(), val.strip().strip('"').strip("'")
        if not os.environ.get(key):
            os.environ[key] = val


def _build_dsn() -> str:
    """Build asyncpg-style DSN from env vars (for reference — sync uses DB_CONFIG dict)."""
    import urllib.parse
    host = os.environ.get("DB_HOST", "localhost")
    port = os.environ.get("DB_PORT", "5432")
    dbname = os.environ.get("DB_NAME", "data-ingestion")
    user = os.environ.get("DATA_DB_USER", os.environ.get("DB_USER", "chandra"))
    password = os.environ.get("DATA_DB_PASSWORD", os.environ.get("DB_PASSWORD", ""))
    return f"postgresql://{user}:{urllib.parse.quote_plus(password)}@{host}:{port}/{dbname}?sslmode=require"


# ─── Handler ──────────────────────────────────────────────────────────────

try:
    from scheduler.executor import BaseToolHandler, ExecutionResult, ResolvedJobContext
except ImportError:
    # Fallback for standalone testing
    class BaseToolHandler:  # type: ignore[no-redef]
        pass
    class ExecutionResult:  # type: ignore[no-redef]
        def __init__(self, **kw): self.__dict__.update(kw)
    class ResolvedJobContext:  # type: ignore[no-redef]
        historical = False


class SilverfortHandler(BaseToolHandler):

    @property
    def tool_key(self) -> str:
        return "silverfort"

    async def fetch_data(self, ctx: ResolvedJobContext) -> ExecutionResult:
        _ensure_env()

        # Override env from ctx if provided
        originals: dict[str, str | None] = {}
        env_overrides = {
            "SF_API_BASE_URL": getattr(ctx, "endpoint", None),
            "SF_SA_USER_ID": getattr(ctx, "sf_sa_user_id", None),
            "SF_SA_USER_SECRET": getattr(ctx, "sf_sa_user_secret", None),
            "SF_RISK_USER_ID": getattr(ctx, "sf_risk_user_id", None),
            "SF_RISK_USER_SECRET": getattr(ctx, "sf_risk_user_secret", None),
            "SF_POLICY_USER_ID": getattr(ctx, "sf_policy_user_id", None),
            "SF_POLICY_USER_SECRET": getattr(ctx, "sf_policy_user_secret", None),
        }
        for key, val in env_overrides.items():
            if val:
                originals[key] = os.environ.get(key)
                os.environ[key] = val

        try:
            from scheduler.handlers import silverfort_sync

            # Reload module-level vars from updated env
            silverfort_sync.SF_API_BASE_URL = os.environ.get("SF_API_BASE_URL", "")
            silverfort_sync.SF_SA_USER_ID = os.environ.get("SF_SA_USER_ID", "")
            silverfort_sync.SF_SA_USER_SECRET = os.environ.get("SF_SA_USER_SECRET", "")
            silverfort_sync.SF_RISK_USER_ID = os.environ.get("SF_RISK_USER_ID", "")
            silverfort_sync.SF_RISK_USER_SECRET = os.environ.get("SF_RISK_USER_SECRET", "")
            silverfort_sync.SF_POLICY_USER_ID = os.environ.get("SF_POLICY_USER_ID", "")
            silverfort_sync.SF_POLICY_USER_SECRET = os.environ.get("SF_POLICY_USER_SECRET", "")
            silverfort_sync.DB_CONFIG.update({
                "host": os.environ.get("DB_HOST", "localhost"),
                "port": int(os.environ.get("DB_PORT", "5432")),
                "dbname": os.environ.get("DB_NAME", "data-ingestion"),
                "user": os.environ.get("DATA_DB_USER", os.environ.get("DB_USER", "chandra")),
                "password": os.environ.get("DATA_DB_PASSWORD", os.environ.get("DB_PASSWORD", "")),
            })

            loop = asyncio.get_event_loop()
            if ctx.historical:
                sync_result = await loop.run_in_executor(
                    None, silverfort_sync.run_backfill, True
                )
            else:
                sync_result = await loop.run_in_executor(
                    None, silverfort_sync.run_daily_sync, True
                )

            return ExecutionResult(
                records_imported=sync_result.get("sa_upserted", 0)
                    + sync_result.get("pol_upserted", 0)
                    + sync_result.get("inc_upserted", 0),
                records_updated=0,
                records_skipped=0,
                records_errored=1 if sync_result.get("status") == "failed" else 0,
                metadata={
                    "run_id": sync_result.get("run_id"),
                    "status": sync_result.get("status"),
                    "sa_fetched": sync_result.get("sa_fetched", 0),
                    "sa_upserted": sync_result.get("sa_upserted", 0),
                    "pol_fetched": sync_result.get("pol_fetched", 0),
                    "pol_upserted": sync_result.get("pol_upserted", 0),
                    "inc_fetched": sync_result.get("inc_fetched", 0),
                    "inc_upserted": sync_result.get("inc_upserted", 0),
                    "sa_deactivated": sync_result.get("sa_deactivated", 0),
                    "error_message": sync_result.get("error_message"),
                },
            )

        except Exception as exc:
            logger.exception("[SilverfortHandler] fetch_data failed: %s", exc)
            return ExecutionResult(
                records_imported=0,
                records_updated=0,
                records_skipped=0,
                records_errored=1,
                metadata={"error_message": str(exc)[:500]},
            )

        finally:
            # Restore original env values
            for key, orig in originals.items():
                if orig is None:
                    os.environ.pop(key, None)
                else:
                    os.environ[key] = orig
