"""
scheduler/repository.py
Data-access layer for the scheduler daemon.
Uses raw SQL via SQLAlchemy's text() for direct mapping to the schema.

NOTE: We use CAST(x AS type) instead of x::type because SQLAlchemy's text()
parser confuses :: casts with :name parameter syntax when using asyncpg.
"""

from __future__ import annotations

import json
import logging
from datetime import date, datetime, timezone
from typing import Any, Optional

from sqlalchemy import text

from scheduler.db import get_session
from scheduler.models import (
    JobConfig,
    JobFrequency,
    RunStatus,
    ToolCategory,
    TriggerType,
)

logger = logging.getLogger("scheduler.repository")


class ConfigRepository:
    """Reads import_job_configs + import_tools."""

    async def get_enabled_configs(self) -> list[JobConfig]:
        """
        Fetch all enabled job configs with tool metadata.
        This is the primary query the daemon's sync loop calls.
        """
        query = text("""
            SELECT
                jc.id,
                jc.tool_key,
                jc.enabled,
                jc.endpoint,
                jc.auth_header_vault,
                jc.auth_token_vault,
                CAST(jc.frequency AS text)   AS frequency,
                jc.interval_days,
                jc.historical,
                jc.date_start,
                jc.date_end,
                jc.projects,
                jc.version,
                CAST(jc.updated_by AS text)  AS updated_by,
                jc.created_at,
                jc.updated_at,
                t.label                      AS tool_label,
                CAST(t.category AS text)     AS tool_category,
                t.color_hex                  AS tool_color,
                t.is_custom
            FROM import_job_configs jc
            JOIN import_tools t ON t.tool_key = jc.tool_key
            WHERE jc.enabled = true
              AND t.is_active = true
            ORDER BY t.category, t.label
        """)

        async with get_session() as session:
            result = await session.execute(query)
            rows = result.mappings().all()

        return [self._row_to_config(r) for r in rows]

    async def get_config_by_tool(self, tool_key: str) -> Optional[JobConfig]:
        """Fetch a single config by tool_key (even if disabled)."""
        query = text("""
            SELECT
                jc.id, jc.tool_key, jc.enabled, jc.endpoint,
                jc.auth_header_vault, jc.auth_token_vault,
                CAST(jc.frequency AS text) AS frequency, jc.interval_days,
                jc.historical, jc.date_start, jc.date_end,
                jc.projects, jc.version,
                CAST(jc.updated_by AS text) AS updated_by,
                jc.created_at, jc.updated_at,
                t.label AS tool_label, CAST(t.category AS text) AS tool_category,
                t.color_hex AS tool_color, t.is_custom
            FROM import_job_configs jc
            JOIN import_tools t ON t.tool_key = jc.tool_key
            WHERE jc.tool_key = :tool_key AND t.is_active = true
        """)

        async with get_session() as session:
            result = await session.execute(query, {"tool_key": tool_key})
            row = result.mappings().first()

        return self._row_to_config(row) if row else None

    def _row_to_config(self, row) -> JobConfig:
        return JobConfig(
            id=row["id"],
            tool_key=row["tool_key"],
            enabled=row["enabled"],
            endpoint=row["endpoint"],
            auth_header_vault=row["auth_header_vault"],
            auth_token_vault=row["auth_token_vault"],
            frequency=JobFrequency(row["frequency"]),
            interval_days=row["interval_days"],
            historical=row["historical"],
            date_start=row["date_start"],
            date_end=row["date_end"],
            projects=row["projects"] or [],
            version=row["version"],
            updated_by=row["updated_by"],
            created_at=row["created_at"],
            updated_at=row["updated_at"],
            tool_label=row["tool_label"],
            tool_category=ToolCategory(row["tool_category"]),
            tool_color=row["tool_color"],
            is_custom=row["is_custom"],
        )


class RunRepository:
    """Manages import_job_runs lifecycle."""

    async def create_run(
        self,
        tool_key: str,
        job_config_id: int,
        config_version: int,
        trigger_type: TriggerType = TriggerType.SCHEDULED,
        triggered_by: Optional[str] = None,
        date_window_start: Optional[date] = None,
        date_window_end: Optional[date] = None,
    ) -> int:
        """INSERT a new pending run and return its id."""
        query = text("""
            INSERT INTO import_job_runs (
                tool_key, job_config_id, config_version,
                status, trigger_type, triggered_by,
                date_window_start, date_window_end
            ) VALUES (
                :tool_key, :job_config_id, :config_version,
                CAST('pending' AS run_status), :trigger_type, :triggered_by,
                :date_window_start, :date_window_end
            )
            RETURNING id
        """)

        async with get_session() as session:
            result = await session.execute(query, {
                "tool_key": tool_key,
                "job_config_id": job_config_id,
                "config_version": config_version,
                "trigger_type": trigger_type.value,
                "triggered_by": triggered_by,
                "date_window_start": date_window_start,
                "date_window_end": date_window_end,
            })
            return result.scalar_one()

    async def update_status(self, run_id: int, status: RunStatus) -> None:
        """Transition a run to a new status (e.g. pending → running)."""
        query = text("""
            UPDATE import_job_runs
            SET status = CAST(:status AS run_status),
                started_at = CASE WHEN :status = 'running' THEN now() ELSE started_at END
            WHERE id = :run_id
        """)

        async with get_session() as session:
            await session.execute(query, {"run_id": run_id, "status": status.value})

    async def complete_run(
        self,
        run_id: int,
        status: RunStatus = RunStatus.SUCCESS,
        records_imported: int = 0,
        records_updated: int = 0,
        records_skipped: int = 0,
        records_errored: int = 0,
        run_metadata: Optional[dict[str, Any]] = None,
    ) -> None:
        """Mark a run as completed (success) with record counts."""
        query = text("""
            UPDATE import_job_runs
            SET status = CAST(:status AS run_status),
                completed_at = now(),
                records_imported = :records_imported,
                records_updated = :records_updated,
                records_skipped = :records_skipped,
                records_errored = :records_errored,
                run_metadata = CAST(:run_metadata AS jsonb)
            WHERE id = :run_id
        """)

        async with get_session() as session:
            await session.execute(query, {
                "run_id": run_id,
                "status": status.value,
                "records_imported": records_imported,
                "records_updated": records_updated,
                "records_skipped": records_skipped,
                "records_errored": records_errored,
                "run_metadata": json.dumps(run_metadata or {}),
            })

    async def fail_run(
        self,
        run_id: int,
        status: RunStatus = RunStatus.FAILED,
        error_message: Optional[str] = None,
        error_details: Optional[dict[str, Any]] = None,
    ) -> None:
        """Mark a run as failed/timeout/cancelled with error info."""
        query = text("""
            UPDATE import_job_runs
            SET status = CAST(:status AS run_status),
                completed_at = now(),
                error_message = :error_message,
                error_details = CAST(:error_details AS jsonb)
            WHERE id = :run_id
        """)

        async with get_session() as session:
            await session.execute(query, {
                "run_id": run_id,
                "status": status.value,
                "error_message": error_message,
                "error_details": json.dumps(error_details or {}),
            })

    async def cancel_orphan_runs(self) -> int:
        """
        On shutdown, mark any pending/running runs as cancelled.
        Returns the count of affected rows.
        """
        query = text("""
            UPDATE import_job_runs
            SET status = CAST('cancelled' AS run_status),
                completed_at = now(),
                error_message = 'Cancelled: scheduler daemon shutdown'
            WHERE status IN (CAST('pending' AS run_status), CAST('running' AS run_status))
            RETURNING id
        """)

        async with get_session() as session:
            result = await session.execute(query)
            ids = result.scalars().all()

        if ids:
            logger.info("Cancelled %d orphan runs on shutdown: %s", len(ids), ids)
        return len(ids)
