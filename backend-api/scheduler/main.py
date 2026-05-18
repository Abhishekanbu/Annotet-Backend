"""
scheduler/main.py
FastAPI application that boots the scheduler daemon on startup and
exposes health/status + manual trigger endpoints.

Run:
    uvicorn scheduler.main:app --host 0.0.0.0 --port 8080
"""

from __future__ import annotations

import logging
from contextlib import asynccontextmanager
from typing import Optional

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel

from scheduler.config import settings
from scheduler.daemon import SchedulerDaemon
from scheduler.db import dispose_engine, ensure_alert_tables, ensure_silverfort_tables
from scheduler.alert_routes import alert_router

# ── Logging ───────────────────────────────────────────────
logging.basicConfig(level=settings.log_level, format=settings.log_format)
logger = logging.getLogger("scheduler.main")

# ── Singleton daemon ──────────────────────────────────────
daemon = SchedulerDaemon()


# ── Lifespan (startup / shutdown) ─────────────────────────
@asynccontextmanager
async def lifespan(app: FastAPI):
    await ensure_alert_tables()
    await ensure_silverfort_tables()
    await daemon.start()
    yield
    await daemon.stop()
    await dispose_engine()


app = FastAPI(
    title="AnnoPulse Import Scheduler",
    version="1.0.0",
    lifespan=lifespan,
)

# Mount alert framework routes
app.include_router(alert_router, prefix="/alerts", tags=["alerts"])


# ── Health & Status ───────────────────────────────────────

@app.get("/health")
async def health():
    return {
        "status": "healthy" if daemon.is_running else "degraded",
        "scheduler_running": daemon.is_running,
        "active_jobs": daemon.get_active_config_count(),
    }


@app.get("/status/jobs")
async def list_scheduled_jobs():
    """Return all currently scheduled APScheduler jobs with next run times."""
    return {"jobs": daemon.get_scheduled_jobs()}


# ── Manual Trigger Endpoints ──────────────────────────────

class RunRequest(BaseModel):
    triggered_by: Optional[str] = None


@app.post("/jobs/{tool_key}/run")
async def trigger_run(tool_key: str, body: RunRequest = RunRequest()):
    """
    Manually trigger a run for a single tool (powers the "Run Now" button).
    Returns the created run_id immediately; execution happens in background.
    """
    try:
        run_id = await daemon.trigger_manual_run(tool_key, body.triggered_by)
        return {"run_id": run_id, "tool_key": tool_key, "status": "pending"}
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except Exception as exc:
        logger.exception("Failed to trigger run for %s", tool_key)
        raise HTTPException(status_code=500, detail=str(exc))


@app.post("/jobs/run-all")
async def trigger_run_all(body: RunRequest = RunRequest()):
    """
    Trigger runs for all enabled jobs (powers the "Run All Active" button).
    Returns list of created run_ids.
    """
    run_ids = await daemon.trigger_run_all(body.triggered_by)
    return {"run_ids": run_ids, "count": len(run_ids), "status": "pending"}


# ── Config Sync (force re-read from DB) ──────────────────

@app.post("/internal/sync-configs")
async def force_sync():
    """Force the daemon to re-read configs from DB immediately."""
    await daemon._sync_all_configs()
    return {
        "synced": True,
        "active_jobs": daemon.get_active_config_count(),
        "jobs": daemon.get_scheduled_jobs(),
    }
