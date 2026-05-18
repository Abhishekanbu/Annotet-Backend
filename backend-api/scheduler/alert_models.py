"""
alert_models.py
AnnoPulse — Alert Framework Pydantic Models

All data shapes that flow between the API, repository, executor,
and daemon.  SQLAlchemy ORM models are intentionally NOT used here
— the repository layer uses raw SQL / text() queries to stay
lightweight and explicit.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any

from pydantic import BaseModel, Field, field_validator


# ---------------------------------------------------------
# User Profile
#
# One row per application user.  Written on first login or
# when the user saves their notification preferences.
# Recipient contact details for ALL channels live here.
# ---------------------------------------------------------

class UserProfile(BaseModel):
    user_id:      str
    display_name: str = ""
    email:        str = ""
    teams_upn:    str = ""
    phone_number: str = ""
    created_at:   datetime | None = None
    updated_at:   datetime | None = None

    model_config = {"from_attributes": True}


class UserProfileUpdate(BaseModel):
    """Body for PUT /alerts/profile — user updates their own contact details."""
    display_name: str = ""
    email:        str = ""
    teams_upn:    str = ""
    phone_number: str = ""


# ---------------------------------------------------------
# Dashboard / Scope
# ---------------------------------------------------------

class DashboardConfig(BaseModel):
    dashboard_key: str
    label: str
    icon: str = ""
    color: str = "#00d4aa"
    source_label: str = ""
    scopes: list[str] | dict[str, list[str]] = []
    is_framework: bool = True


# ---------------------------------------------------------
# Metric Definitions  (read-only, seeded via migration)
# ---------------------------------------------------------

class AlertMetricDef(BaseModel):
    metric_key: str
    dashboard_key: str
    label: str
    icon: str = ""
    unit: str = ""
    handler_type: str
    handler_config: dict[str, Any] = Field(default_factory=dict)
    default_operator: str = "gt"
    default_threshold: float = 0.0


# ---------------------------------------------------------
# Alert Configs
# ---------------------------------------------------------

VALID_OPERATORS = {"lt", "lte", "gt", "gte", "eq"}
VALID_CONDITION_LOGIC = {"single", "and", "or"}

# Scopes that are considered "no filter" — handler skips WHERE clause
ALL_SCOPE_VALUES = {"All", "All Endpoints", "All Projects"}


# ---------------------------------------------------------
# Alert Conditions  (multi-condition support)
# ---------------------------------------------------------

class AlertCondition(BaseModel):
    """A single condition within a multi-condition alert."""
    id: int | None = None
    alert_config_id: int | None = None
    metric_key: str
    operator: str = "gt"
    threshold: float = 0.0
    sort_order: int = 0
    created_at: datetime | None = None
    updated_at: datetime | None = None

    @field_validator("operator")
    @classmethod
    def validate_operator(cls, v: str) -> str:
        if v not in VALID_OPERATORS:
            raise ValueError(f"operator must be one of {VALID_OPERATORS}")
        return v

    model_config = {"from_attributes": True}


class AlertConditionCreate(BaseModel):
    """Body shape for creating a condition (no id/timestamps)."""
    metric_key: str
    operator: str = "gt"
    threshold: float = 0.0
    sort_order: int = 0

    @field_validator("operator")
    @classmethod
    def validate_operator(cls, v: str) -> str:
        if v not in VALID_OPERATORS:
            raise ValueError(f"operator must be one of {VALID_OPERATORS}")
        return v


class AlertConfigBase(BaseModel):
    metric_key: str
    dashboard_key: str
    display_name: str
    scope: str = "All"
    operator: str = "gt"
    threshold: float = 0.0
    eval_interval_min: int = Field(default=1, ge=1, le=1440)
    cooldown_min: int = Field(default=2, ge=0)
    is_active: bool = True
    channels: dict[str, bool] = Field(
        default_factory=lambda: {
            "outlook": False,
            "teams": False,
            "text": False,
            "annotet": True,
        }
    )
    condition_logic: str = Field(
        default="single",
        description="How multiple conditions combine: 'single' (default), 'and', 'or'",
    )
    conditions: list[AlertConditionCreate] = Field(
        default_factory=list,
        description="Additional conditions for multi-condition alerts (empty for single-condition)",
    )
    # ── Vulnerability dashboard fields ──
    scope_filters: dict[str, list[str]] | None = Field(
        default=None,
        description="Multi-dimensional scope selections for vulnerability alerts, "
                    "e.g. {\"platform\":[\"Windows Server\"],\"severity\":[\"Critical\",\"High\"]}",
    )
    window_months: int = Field(
        default=1, ge=1, le=24,
        description="Time window in months for trend and time-bounded count metrics",
    )
    trend_unit: str = Field(
        default="pct_change",
        description="'pct_change' (percentage) or 'abs_change' (absolute difference)",
    )

    @field_validator("condition_logic")
    @classmethod
    def validate_condition_logic(cls, v: str) -> str:
        if v not in VALID_CONDITION_LOGIC:
            raise ValueError(f"condition_logic must be one of {VALID_CONDITION_LOGIC}")
        return v

    @field_validator("operator")
    @classmethod
    def validate_operator(cls, v: str) -> str:
        if v not in VALID_OPERATORS:
            raise ValueError(f"operator must be one of {VALID_OPERATORS}")
        return v

    @field_validator("scope")
    @classmethod
    def validate_scope_not_empty(cls, v: str) -> str:
        if not v.strip():
            raise ValueError("scope must not be empty — use 'All' for no filter")
        return v.strip()


class AlertConfigCreate(AlertConfigBase):
    """Body for POST (create) — user_id is injected server-side from auth."""
    pass


class AlertConfigUpdate(AlertConfigBase):
    """Body for PUT (upsert by metric_key + scope + user_id)."""
    metric_key: str = ""  # type: ignore[assignment]  # overridden by route from path param


class AlertConfigRead(AlertConfigBase):
    """Full DB row returned to the client."""
    id: int
    user_id: str | None = None    # None for legacy rows created before per-user migration
    version: int
    created_at: datetime
    updated_at: datetime
    resolved_conditions: list[AlertCondition] = Field(
        default_factory=list,
        description="Persisted conditions with IDs (read-only, loaded from alert_conditions table)",
    )

    model_config = {"from_attributes": True}


# ---------------------------------------------------------
# Channel Configs  (system-level sending infrastructure)
#
# These hold SMTP / Graph / Twilio credentials + to_addrs.
# Per-user dispatch uses user_profiles for recipient address,
# but SMTP fallback still reads to_addrs from config.
# ---------------------------------------------------------

class AlertChannelConfigRead(BaseModel):
    channel: str
    enabled: bool
    vault_path: str | None = None
    config: dict[str, Any] = Field(default_factory=dict)
    updated_at: datetime

    model_config = {"from_attributes": True}


class AlertChannelConfigUpdate(BaseModel):
    enabled: bool
    vault_path: str | None = None
    config: dict[str, Any] = Field(default_factory=dict)


# ---------------------------------------------------------
# Notification Log
# ---------------------------------------------------------

class NotificationLogRead(BaseModel):
    id: int
    alert_config_id: int | None
    metric_key: str
    dashboard_key: str
    dashboard_label: str = ""
    scope: str
    user_id: str | None = None
    user_display_name: str | None = None
    display_name: str
    evaluated_at: datetime
    metric_value: float | None
    threshold: float | None
    operator: str | None
    outcome: str
    channels_sent: list[str] = Field(default_factory=list)
    error_message: str | None

    model_config = {"from_attributes": True}


class NotificationLogPage(BaseModel):
    total: int
    offset: int
    limit: int
    items: list[NotificationLogRead]


# ---------------------------------------------------------
# Dashboard Drawer Payload
# ---------------------------------------------------------

class DashboardDrawerPayload(BaseModel):
    dashboard_key: str
    label: str
    icon: str
    color: str
    source_label: str
    available_scopes: list[str] | dict[str, list[str]]
    metrics: list[AlertMetricDef]
    configs: list[AlertConfigRead]    # only the current user's configs


# ---------------------------------------------------------
# Internal evaluation result
# ---------------------------------------------------------

class ConditionEvalResult(BaseModel):
    """Result of evaluating one condition within a multi-condition alert."""
    metric_key: str
    metric_value: float | None
    threshold: float
    operator: str
    triggered: bool
    error: str | None = None


class AlertEvalResult(BaseModel):
    metric_key: str
    dashboard_key: str
    scope: str
    user_id: str | None = None    # owner — needed by daemon for dispatch + logging
    display_name: str
    alert_config_id: int | None
    metric_value: float | None
    threshold: float
    operator: str
    triggered: bool
    suppressed: bool = False
    error: str | None = None
    condition_logic: str = "single"
    condition_results: list[ConditionEvalResult] = Field(
        default_factory=list,
        description="Per-condition evaluation details (populated for multi-condition alerts)",
    )

    @property
    def outcome(self) -> str:
        if self.error:
            return "error"
        if self.suppressed:
            return "suppressed"
        return "triggered" if self.triggered else "ok"
