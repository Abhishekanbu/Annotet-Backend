"""
scheduler/daemon.py
APScheduler-based daemon for the Data Import Job Scheduler.

Responsibilities:
  1. On startup — read all enabled job configs, schedule each one
  2. Periodic config sync — detect admin changes (enable/disable/frequency edits)
  3. Job execution — create run record → call executor → update run record
  4. Graceful shutdown — drain in-flight jobs, clean up pending runs

Uses APScheduler 3.x (BackgroundScheduler) running in-process alongside FastAPI.
"""

from __future__ import annotations

import logging
import signal
import asyncio
from datetime import datetime, timedelta, date, timezone
from typing import Optional

from apscheduler.schedulers.asyncio import AsyncIOScheduler
from apscheduler.triggers.cron import CronTrigger
from apscheduler.triggers.interval import IntervalTrigger
from apscheduler.triggers.date import DateTrigger
from apscheduler.events import EVENT_JOB_ERROR, EVENT_JOB_MISSED, JobExecutionEvent

from scheduler.config import settings
from scheduler.models import (
    JobConfig,
    JobFrequency,
    RunStatus,
    TriggerType,
)
from scheduler.repository import RunRepository, ConfigRepository
from scheduler.executor import JobExecutor
from scheduler.alert_executor import AlertExecutor
from scheduler.alert_repository import AlertRepository
from scheduler.alert_models import AlertMetricDef, AlertConfigRead

logger = logging.getLogger("scheduler.daemon")

# ────────────────────────────────────────────────────────────
# Constants
# ────────────────────────────────────────────────────────────
CONFIG_SYNC_INTERVAL_SEC = 60          # re-read configs every 60s
JOB_TIMEOUT_SEC = 600                  # 10 min default timeout per run
DAILY_RUN_HOUR = 11                    # daily jobs fire at 11:00 UTC (06:00 EST)
DAILY_RUN_MINUTE = 0
JOB_ID_PREFIX = "import_"             # APScheduler job id prefix
SYNC_JOB_ID = "__config_sync__"


class SchedulerDaemon:
    """
    Wraps AsyncIOScheduler and manages the lifecycle of import jobs.

    Usage:
        daemon = SchedulerDaemon()
        await daemon.start()   # called from FastAPI lifespan
        ...
        await daemon.stop()    # called on shutdown
    """

    def __init__(self) -> None:
        self._scheduler = AsyncIOScheduler(
            job_defaults={
                "coalesce": True,           # if multiple misfires, run once
                "max_instances": 1,         # no parallel runs of same job
                "misfire_grace_time": 900,  # 15 min grace for misfires
            },
            timezone=timezone.utc,
        )
        self._executor = JobExecutor()
        self._config_repo = ConfigRepository()
        self._run_repo = RunRepository()
        self._active_configs: dict[str, JobConfig] = {}  # tool_key → config
        self._running = False

        # Alert framework
        self._alert_executor = AlertExecutor()
        self._alert_versions: dict[str, int] = {}      # "{metric_key}:{scope}" → version
        self._alert_channel_cache: dict = {}            # channel key → AlertChannelConfigRead
        self._config = settings

    # ── Lifecycle ──────────────────────────────────────────

    async def start(self) -> None:
        """Boot the scheduler: load configs, schedule jobs, start tick loop."""
        logger.info("Starting scheduler daemon...")

        # Listen for APScheduler-level errors and misfires
        self._scheduler.add_listener(self._on_job_event, EVENT_JOB_ERROR | EVENT_JOB_MISSED)

        # Initial config load + schedule
        await self._sync_configs()
        await self._sync_alert_configs()

        # Periodic config re-sync (detects admin changes)
        self._scheduler.add_job(
            self._sync_all_configs,
            trigger=IntervalTrigger(seconds=CONFIG_SYNC_INTERVAL_SEC),
            id=SYNC_JOB_ID,
            name="config-sync",
            replace_existing=True,
        )

        self._scheduler.start()
        self._running = True
        logger.info(
            "Scheduler daemon started — %d jobs scheduled",
            len(self._active_configs),
        )

    async def stop(self) -> None:
        """Graceful shutdown: let in-flight jobs finish, mark orphan runs."""
        if not self._running:
            return
        logger.info("Stopping scheduler daemon...")
        self._scheduler.shutdown(wait=True)
        self._running = False

        # Mark any still-running runs as cancelled
        await self._run_repo.cancel_orphan_runs()
        logger.info("Scheduler daemon stopped.")

    @property
    def is_running(self) -> bool:
        return self._running

    # ── Config Sync ────────────────────────────────────────

    async def _sync_configs(self) -> None:
        """
        Read all enabled configs from DB, diff against in-memory state,
        and add/remove/update APScheduler jobs as needed.
        """
        try:
            db_configs = await self._config_repo.get_enabled_configs()
        except Exception:
            logger.exception("Failed to read configs from DB — skipping sync")
            return

        db_keys = {c.tool_key for c in db_configs}
        mem_keys = set(self._active_configs.keys())

        # ── Removed / disabled jobs ──
        for removed_key in mem_keys - db_keys:
            self._remove_job(removed_key)

        # ── New or updated jobs ──
        for config in db_configs:
            existing = self._active_configs.get(config.tool_key)
            if existing is None:
                self._schedule_job(config)
            elif self._config_changed(existing, config):
                logger.info(
                    "Config changed for %s (v%d → v%d) — rescheduling",
                    config.tool_key,
                    existing.version,
                    config.version,
                )
                self._remove_job(config.tool_key)
                self._schedule_job(config)

        self._active_configs = {c.tool_key: c for c in db_configs}

    def _config_changed(self, old: JobConfig, new: JobConfig) -> bool:
        """Detect meaningful scheduling changes (skip cosmetic fields)."""
        return (
            old.version != new.version
            or old.frequency != new.frequency
            or old.interval_days != new.interval_days
            or old.enabled != new.enabled
        )

    # ── Job Scheduling ────────────────────────────────────

    def _schedule_job(self, config: JobConfig) -> None:
        """Add an APScheduler job for the given config."""
        job_id = f"{JOB_ID_PREFIX}{config.tool_key}"
        trigger = self._build_trigger(config)

        self._scheduler.add_job(
            self._execute_run,
            trigger=trigger,
            id=job_id,
            name=f"import-{config.tool_key}",
            kwargs={"tool_key": config.tool_key},
            replace_existing=True,
        )
        logger.info(
            "Scheduled %s — frequency=%s, trigger=%s",
            config.tool_key,
            config.frequency.value,
            trigger,
        )

    def _remove_job(self, tool_key: str) -> None:
        """Remove a job from the scheduler."""
        job_id = f"{JOB_ID_PREFIX}{tool_key}"
        try:
            self._scheduler.remove_job(job_id)
        except Exception:
            pass  # already removed
        self._active_configs.pop(tool_key, None)
        logger.info("Removed scheduled job for %s", tool_key)

    def _build_trigger(self, config: JobConfig):
        """
        Map job_frequency enum → APScheduler trigger.

          daily    → CronTrigger at DAILY_RUN_HOUR:DAILY_RUN_MINUTE UTC
          interval → IntervalTrigger(days=interval_days)
          one_time → DateTrigger (next minute, runs once)
        """
        match config.frequency:
            case JobFrequency.DAILY:
                return CronTrigger(
                    hour=DAILY_RUN_HOUR,
                    minute=DAILY_RUN_MINUTE,
                    timezone=timezone.utc,
                )
            case JobFrequency.INTERVAL:
                return IntervalTrigger(
                    days=config.interval_days or 1,
                    start_date=datetime.now(timezone.utc) + timedelta(seconds=10),
                )
            case JobFrequency.ONE_TIME:
                return DateTrigger(
                    run_date=datetime.now(timezone.utc) + timedelta(seconds=10),
                )
            case _:
                logger.warning(
                    "Unknown frequency %s for %s — defaulting to daily",
                    config.frequency,
                    config.tool_key,
                )
                return CronTrigger(hour=DAILY_RUN_HOUR, minute=DAILY_RUN_MINUTE)

    # ── Job Execution Pipeline ────────────────────────────

    async def _execute_run(self, tool_key: str) -> None:
        """
        Full execution pipeline for a single import job run:

          1. Read latest config from memory
          2. INSERT a pending run record
          3. Mark running
          4. Call the executor (HTTP fetch + record processing)
          5. Mark success or failed
          6. Handle timeout / cancellation
        """
        config = self._active_configs.get(tool_key)
        if config is None:
            logger.warning("No config in memory for %s — skipping run", tool_key)
            return

        run_id: Optional[int] = None

        try:
            # ── Step 1: Create pending run ──
            run_id = await self._run_repo.create_run(
                tool_key=tool_key,
                job_config_id=config.id,
                config_version=config.version,
                trigger_type=TriggerType.SCHEDULED,
                date_window_start=self._compute_window_start(config),
                date_window_end=date.today(),
            )
            logger.info("[%s] Run #%d created (pending)", tool_key, run_id)

            # ── Step 2: Mark running ──
            await self._run_repo.update_status(run_id, RunStatus.RUNNING)
            logger.info("[%s] Run #%d → running", tool_key, run_id)

            # ── Step 3: Execute the import ──
            result = await asyncio.wait_for(
                self._executor.execute(config),
                timeout=settings.job_timeout_sec or JOB_TIMEOUT_SEC,
            )

            # ── Step 4: Mark success ──
            await self._run_repo.complete_run(
                run_id=run_id,
                status=RunStatus.SUCCESS,
                records_imported=result.records_imported,
                records_updated=result.records_updated,
                records_skipped=result.records_skipped,
                records_errored=result.records_errored,
                run_metadata=result.metadata,
            )
            logger.info(
                "[%s] Run #%d → success (imported=%d, updated=%d, skipped=%d, errored=%d)",
                tool_key,
                run_id,
                result.records_imported,
                result.records_updated,
                result.records_skipped,
                result.records_errored,
            )

        except asyncio.TimeoutError:
            logger.error("[%s] Run #%d timed out after %ds", tool_key, run_id, JOB_TIMEOUT_SEC)
            if run_id:
                await self._run_repo.fail_run(
                    run_id, RunStatus.TIMEOUT, f"Job timed out after {JOB_TIMEOUT_SEC}s"
                )

        except asyncio.CancelledError:
            logger.warning("[%s] Run #%d cancelled", tool_key, run_id)
            if run_id:
                await self._run_repo.fail_run(
                    run_id, RunStatus.CANCELLED, "Job cancelled during shutdown"
                )

        except Exception as exc:
            logger.exception("[%s] Run #%d failed", tool_key, run_id)
            if run_id:
                await self._run_repo.fail_run(
                    run_id,
                    RunStatus.FAILED,
                    str(exc),
                    error_details={"exception_type": type(exc).__name__},
                )

    def _compute_window_start(self, config: JobConfig) -> Optional[date]:
        """
        Determine the date window start for this run.

          - historical=true  → config.date_start
          - daily/interval   → yesterday (or last interval boundary)
          - one_time          → None
        """
        if config.historical and config.date_start:
            return config.date_start
        if config.frequency == JobFrequency.DAILY:
            return date.today() - timedelta(days=1)
        if config.frequency == JobFrequency.INTERVAL and config.interval_days:
            return date.today() - timedelta(days=config.interval_days)
        return None

    # ── Manual Triggers (called from API routes) ──────────

    async def trigger_manual_run(
        self, tool_key: str, triggered_by: Optional[str] = None
    ) -> int:
        """
        Fire a one-off run for the given tool (powers the "Run Now" button).
        Returns the new run_id.
        """
        config = self._active_configs.get(tool_key)
        if config is None:
            # Might be a disabled job — read directly from DB
            config = await self._config_repo.get_config_by_tool(tool_key)
            if config is None:
                raise ValueError(f"No config found for tool: {tool_key}")

        run_id = await self._run_repo.create_run(
            tool_key=tool_key,
            job_config_id=config.id,
            config_version=config.version,
            trigger_type=TriggerType.MANUAL,
            triggered_by=triggered_by,
            date_window_start=self._compute_window_start(config),
            date_window_end=date.today(),
        )

        # Fire-and-forget execution in background
        asyncio.create_task(self._execute_manual_run(run_id, config))
        return run_id

    async def _execute_manual_run(self, run_id: int, config: JobConfig) -> None:
        """Background task for a manually triggered run."""
        try:
            await self._run_repo.update_status(run_id, RunStatus.RUNNING)

            result = await asyncio.wait_for(
                self._executor.execute(config),
                timeout=settings.job_timeout_sec or JOB_TIMEOUT_SEC,
            )

            await self._run_repo.complete_run(
                run_id=run_id,
                status=RunStatus.SUCCESS,
                records_imported=result.records_imported,
                records_updated=result.records_updated,
                records_skipped=result.records_skipped,
                records_errored=result.records_errored,
                run_metadata=result.metadata,
            )
            logger.info("[manual:%s] Run #%d → success", config.tool_key, run_id)

        except asyncio.TimeoutError:
            await self._run_repo.fail_run(run_id, RunStatus.TIMEOUT, "Manual run timed out")
        except Exception as exc:
            logger.exception("[manual:%s] Run #%d failed", config.tool_key, run_id)
            await self._run_repo.fail_run(run_id, RunStatus.FAILED, str(exc))

    async def trigger_run_all(self, triggered_by: Optional[str] = None) -> list[int]:
        """
        Fire runs for ALL enabled jobs (powers the "Run All Active" button).
        Returns list of created run_ids.
        """
        run_ids = []
        for tool_key in list(self._active_configs.keys()):
            try:
                rid = await self.trigger_manual_run(tool_key, triggered_by)
                run_ids.append(rid)
            except Exception:
                logger.exception("Failed to trigger run for %s", tool_key)
        return run_ids

    # ── APScheduler Event Listener ────────────────────────

    def _on_job_event(self, event: JobExecutionEvent) -> None:
        """Handle APScheduler-level errors (not our app exceptions)."""
        if hasattr(event, "job_id") and event.job_id == SYNC_JOB_ID:
            return  # ignore sync job events

        if event.code == EVENT_JOB_MISSED:
            logger.warning("Missed job execution: %s", getattr(event, "job_id", "?"))
        elif event.code == EVENT_JOB_ERROR:
            logger.error(
                "APScheduler error for job %s: %s",
                getattr(event, "job_id", "?"),
                getattr(event, "exception", "unknown"),
            )

    # ── Introspection (for health/status endpoints) ───────

    def get_scheduled_jobs(self) -> list[dict]:
        """Return info about all currently scheduled jobs."""
        jobs = []
        for job in self._scheduler.get_jobs():
            if job.id == SYNC_JOB_ID:
                continue
            jobs.append({
                "job_id": job.id,
                "tool_key": job.id.removeprefix(JOB_ID_PREFIX),
                "name": job.name,
                "next_run": job.next_run_time.isoformat() if job.next_run_time else None,
                "trigger": str(job.trigger),
            })
        return jobs

    def get_active_config_count(self) -> int:
        return len(self._active_configs)

    # ── Combined Sync (import jobs + alert configs) ────────

    async def _sync_all_configs(self) -> None:
        """Combined sync called every 60s — import jobs + alert configs."""
        await self._sync_configs()
        await self._sync_alert_configs()

    # ── Alert Framework ────────────────────────────────────

    @staticmethod
    def _make_alert_job_id(user_id: str | None, metric_key: str, scope: str) -> str:
        """
        Stable job ID that encodes all three ownership dimensions.
        Including user_id ensures each user gets an independent APScheduler
        job with its own schedule and cooldown tracking.
        Legacy rows with no user_id use "__legacy__" as placeholder.
        """
        uid = user_id or "__legacy__"
        return f"alert__{uid}__{metric_key}__{scope}"

    async def _sync_alert_configs(self) -> None:
        """
        Reconcile APScheduler jobs with active alert_configs rows.
        Called on startup and on every 60-second daemon tick.
        Job ID format: "alert__{user_id}__{metric_key}__{scope}"
        Each user's alert runs as a separate job — schedules and cooldowns are independent.
        """
        from scheduler.db import get_session

        try:
            async with get_session() as session:
                repo = AlertRepository(session)
                configs = await repo.get_active_alert_configs()

                # Cache channel configs once per sync cycle
                self._alert_channel_cache = {
                    ch.channel: ch
                    for ch in await repo.get_all_channel_configs()
                }

            active_ids: set[str] = set()

            for cfg in configs:
                job_id    = self._make_alert_job_id(cfg.user_id, cfg.metric_key, cfg.scope)
                cache_key = job_id   # version is keyed by job_id
                active_ids.add(job_id)

                existing_version = self._alert_versions.get(cache_key, -1)

                if existing_version == cfg.version and self._scheduler.get_job(job_id):
                    continue

                if self._scheduler.get_job(job_id):
                    self._scheduler.remove_job(job_id)
                    logger.debug("Removed stale alert job %s (version bump)", job_id)

                self._scheduler.add_job(
                    self._execute_alert,
                    trigger=IntervalTrigger(minutes=cfg.eval_interval_min),
                    id=job_id,
                    name=f"{cfg.display_name} [{cfg.scope}] (user={cfg.user_id})",
                    args=[cfg.user_id, cfg.metric_key, cfg.scope],
                    replace_existing=True,
                    misfire_grace_time=60,
                    next_run_time=datetime.now(tz=timezone.utc),  # run immediately on first detection/version bump
                )
                self._alert_versions[cache_key] = cfg.version
                logger.info(
                    "Scheduled alert job %s every %d min "
                    "(user=%s scope=%s version=%d)",
                    job_id, cfg.eval_interval_min,
                    cfg.user_id, cfg.scope, cfg.version,
                )

            # Remove jobs for configs that were deactivated or deleted
            all_alert_jobs = [j for j in self._scheduler.get_jobs() if j.id.startswith("alert__")]
            for job in all_alert_jobs:
                if job.id not in active_ids:
                    self._scheduler.remove_job(job.id)
                    self._alert_versions.pop(job.id, None)
                    logger.info("Removed deactivated alert job %s", job.id)

        except Exception:
            logger.exception("_sync_alert_configs failed — will retry on next tick")

    async def _execute_alert(self, user_id: str | None, metric_key: str, scope: str) -> None:
        """
        APScheduler job target for alert evaluation.
        Called at each eval_interval for one user's alert on one metric+scope.

        Flow:
            1. Load metric_def + alert_config (ownership-verified via user_id)
            2. Load the alert owner's UserProfile (for recipient routing)
            3. Run handler.evaluate() via AlertExecutor
            4. Check per-user cooldown
            5. If triggered and not suppressed → dispatch_notifications()
               with user_profile so each channel sends to the right person
            6. Log evaluation to alert_notification_log (records user_id)
        """
        from scheduler.db import get_session
        from scheduler.notifier import dispatch_notifications
        from scheduler.vault import resolve_secret

        job_id = self._make_alert_job_id(user_id, metric_key, scope)
        logger.debug("Executing alert job %s", job_id)

        try:
            async with get_session() as session:
                repo = AlertRepository(session)

                # 1. Load alert config (user-owned)
                config = await repo.get_alert_config(metric_key, scope, user_id=user_id)
                if not config or not config.is_active:
                    logger.debug("Alert %s is inactive — skipping", job_id)
                    return

                # 2. Load metric definition
                metric_def = await repo.get_metric_def(metric_key)
                if not metric_def:
                    logger.error("No metric_def for %s — cannot evaluate", metric_key)
                    return

                # 3. Load the alert owner's profile for recipient routing
                user_profile = None
                if user_id:
                    user_profile = await repo.get_user_profile(user_id)
                    if not user_profile:
                        logger.warning(
                            "No user_profile for user_id=%s — will use fallback recipients "
                            "for alert %s", user_id, job_id,
                        )

                # 4. Per-user cooldown check
                last_triggered_at = await repo.get_last_triggered_at(
                    metric_key, scope, user_id=user_id
                )

                # 5. Evaluate
                # For multi-condition alerts, load all metric defs for the dashboard
                # so additional conditions can reference different metrics
                all_metric_defs: dict[str, AlertMetricDef] | None = None
                if config.condition_logic != "single" and config.resolved_conditions:
                    all_defs_list = await repo.get_metric_defs(config.dashboard_key)
                    all_metric_defs = {d.metric_key: d for d in all_defs_list}

                try:
                    result = await asyncio.wait_for(
                        self._alert_executor.evaluate(
                            config, metric_def, session, last_triggered_at,
                            metric_defs=all_metric_defs,
                        ),
                        timeout=getattr(self._config, "job_timeout_sec", 120),
                    )
                except asyncio.TimeoutError:
                    logger.error("Alert evaluation timed out: %s", job_id)
                    return

                # 6. Dispatch — only if triggered, not suppressed
                channels_fired: list[str] = []
                if result.triggered and not result.suppressed and not result.error:
                    channels_fired = await dispatch_notifications(
                        result=result,
                        channel_configs=self._alert_channel_cache,
                        resolve_secret_fn=resolve_secret,
                        unit=metric_def.unit,
                        user_profile=user_profile,
                        alert_channels=config.channels,
                    )

                # 7. Always log the evaluation outcome (records user_id)
                await repo.log_evaluation(result, channels_sent=channels_fired)

                if result.triggered and not result.suppressed:
                    logger.info(
                        "ALERT TRIGGERED: %s user=%s scope=%s value=%s — dispatched via %s",
                        metric_key, user_id, scope,
                        result.metric_value, channels_fired or ["(none)"],
                    )
                elif result.suppressed:
                    logger.debug("Alert %s suppressed (cooldown)", job_id)
                elif result.error:
                    logger.warning("Alert %s error: %s", job_id, result.error)

        except Exception as exc:
            logger.error("ALERT JOB FAILED %s: %s", job_id, exc, exc_info=True)
