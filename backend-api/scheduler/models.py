"""
scheduler/models.py
Pydantic models and enums mirroring the DB schema types.
"""

from __future__ import annotations

import enum
from datetime import date, datetime
from typing import Any, Optional

from pydantic import BaseModel, Field


# ── Enums (mirror PostgreSQL ENUMs) ───────────────────────

class ToolCategory(str, enum.Enum):
    SECURITY = "security"
    QUALITY = "quality"
    PROJECT = "project"
    PERFORMANCE = "performance"
    OPERATIONAL = "operational"


class JobFrequency(str, enum.Enum):
    ONE_TIME = "one_time"
    DAILY = "daily"
    INTERVAL = "interval"


class RunStatus(str, enum.Enum):
    PENDING = "pending"
    RUNNING = "running"
    SUCCESS = "success"
    FAILED = "failed"
    CANCELLED = "cancelled"
    TIMEOUT = "timeout"


class TriggerType(str, enum.Enum):
    SCHEDULED = "scheduled"
    MANUAL = "manual"
    RUN_ALL = "run_all"
    RETRY = "retry"


class JobConfigAction(str, enum.Enum):
    TOOL_CREATED = "tool_created"
    TOOL_DELETED = "tool_deleted"
    JOB_CREATED = "job_created"
    JOB_UPDATED = "job_updated"
    JOB_ENABLED = "job_enabled"
    JOB_DISABLED = "job_disabled"
    JOB_DELETED = "job_deleted"
    JOB_RESET = "job_reset"
    MANUAL_RUN_TRIGGERED = "manual_run_triggered"
    RUN_ALL_TRIGGERED = "run_all_triggered"
    CONFIG_SNAPSHOT_PUBLISHED = "config_snapshot_published"
    CONFIG_SNAPSHOT_ROLLED_BACK = "config_snapshot_rolled_back"


# ── Domain Models ─────────────────────────────────────────

class ImportTool(BaseModel):
    """Mirrors import_tools row."""
    tool_key: str
    label: str
    category: ToolCategory
    description: str = ""
    default_endpoint: str
    color_hex: str = "#94a3b8"
    is_custom: bool = False
    is_active: bool = True
    created_by: Optional[str] = None
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None


class JobConfig(BaseModel):
    """Mirrors import_job_configs row — the primary model the daemon works with."""
    id: int
    tool_key: str
    enabled: bool = False
    endpoint: str
    auth_header_vault: Optional[str] = None
    auth_token_vault: Optional[str] = None
    frequency: JobFrequency = JobFrequency.DAILY
    interval_days: Optional[int] = 1
    historical: bool = False
    date_start: Optional[date] = None
    date_end: Optional[date] = None
    projects: list[str] = Field(default_factory=list)
    version: int = 1
    updated_by: Optional[str] = None
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None

    # Joined from import_tools (optional, populated by repo queries)
    tool_label: Optional[str] = None
    tool_category: Optional[ToolCategory] = None
    tool_color: Optional[str] = None
    is_custom: bool = False


class ExecutionResult(BaseModel):
    """Returned by JobExecutor.execute() — maps to import_job_runs columns."""
    records_imported: int = 0
    records_updated: int = 0
    records_skipped: int = 0
    records_errored: int = 0
    metadata: dict[str, Any] = Field(default_factory=dict)


class JobRun(BaseModel):
    """Mirrors import_job_runs row."""
    id: int
    tool_key: str
    job_config_id: Optional[int] = None
    config_version: int
    status: RunStatus = RunStatus.PENDING
    trigger_type: TriggerType = TriggerType.SCHEDULED
    started_at: Optional[datetime] = None
    completed_at: Optional[datetime] = None
    duration_ms: Optional[int] = None
    records_imported: int = 0
    records_updated: int = 0
    records_skipped: int = 0
    records_errored: int = 0
    date_window_start: Optional[date] = None
    date_window_end: Optional[date] = None
    error_message: Optional[str] = None
    error_details: Optional[dict[str, Any]] = None
    run_metadata: dict[str, Any] = Field(default_factory=dict)
    triggered_by: Optional[str] = None
