"""
alert_routes.py
AnnoPulse — Alert Framework FastAPI Router

Mount in main.py:
    from scheduler.alert_routes import alert_router
    app.include_router(alert_router, prefix="/alerts", tags=["alerts"])

All config/history endpoints are scoped to the authenticated user.
A user can only read, create, update, delete, and view history for
their own alerts.  Channel configs are system-level (admin use).

Endpoints:
    GET  /alerts/profile                          → current user's profile
    PUT  /alerts/profile                          → update notification contact details
    GET  /alerts/dashboard/{dashboard_key}        → drawer (current user's configs only)
    GET  /alerts/configs/{metric_key}             → current user's config for a metric
    PUT  /alerts/configs/{metric_key}             → upsert (user_id from auth, never body)
    DELETE /alerts/configs/{id}                   → delete own alert only
    PATCH  /alerts/configs/{id}/toggle            → pause/activate own alert
    POST /alerts/configs/{metric_key}/evaluate     → real evaluation (no notification)
    POST /alerts/configs/{metric_key}/test        → real evaluation + send notification
    GET  /alerts/history                          → current user's evaluation log
    GET  /alerts/channels                         → system channel configs (read)
    PUT  /alerts/channels/{channel}               → update system channel config (admin)
"""

from __future__ import annotations

import logging
from typing import AsyncGenerator

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from sqlalchemy.ext.asyncio import AsyncSession

from .alert_auth import get_current_user
from .alert_models import (
    AlertChannelConfigRead,
    AlertChannelConfigUpdate,
    AlertConfigCreate,
    AlertConfigRead,
    AlertConfigUpdate,
    AlertEvalResult,
    AlertMetricDef,
    ConditionEvalResult,
    DashboardDrawerPayload,
    NotificationLogPage,
    UserProfile,
    UserProfileUpdate,
)
from .alert_executor import AlertExecutor
from .alert_repository import AlertRepository
from .db import get_session

logger = logging.getLogger(__name__)
alert_router = APIRouter()


# ---------------------------------------------------------
# Dependencies
# ---------------------------------------------------------

async def _get_db_session() -> AsyncGenerator[AsyncSession, None]:
    """FastAPI-compatible async generator dependency wrapping get_session()."""
    async with get_session() as session:
        yield session


async def get_alert_repo(
    session: AsyncSession = Depends(_get_db_session),
) -> AlertRepository:
    return AlertRepository(session)


# ---------------------------------------------------------
# User Profile — notification contact details
# ---------------------------------------------------------

@alert_router.get(
    "/profile",
    response_model=UserProfile,
    summary="Get current user's notification profile",
)
async def get_profile(
    current_user: UserProfile = Depends(get_current_user),
) -> UserProfile:
    return current_user


@alert_router.put(
    "/profile",
    response_model=UserProfile,
    summary="Update notification contact details",
)
async def update_profile(
    body: UserProfileUpdate,
    current_user: UserProfile = Depends(get_current_user),
    repo: AlertRepository = Depends(get_alert_repo),
) -> UserProfile:
    return await repo.upsert_user_profile(body, user_id=current_user.user_id)


# ---------------------------------------------------------
# Dashboard Drawer  (current user's configs only)
# ---------------------------------------------------------

@alert_router.get(
    "/dashboard/{dashboard_key}",
    response_model=DashboardDrawerPayload,
    summary="Dashboard drawer payload (current user)",
)
async def get_dashboard_drawer(
    dashboard_key: str,
    current_user: UserProfile = Depends(get_current_user),
    repo: AlertRepository = Depends(get_alert_repo),
) -> DashboardDrawerPayload:
    payload = await repo.get_dashboard_drawer(dashboard_key, user_id=current_user.user_id)
    if not payload:
        raise HTTPException(404, f"Dashboard '{dashboard_key}' not found")
    return payload


# ---------------------------------------------------------
# Alert Configs — CRUD (all user-scoped)
# ---------------------------------------------------------

@alert_router.get(
    "/configs/{metric_key}",
    response_model=AlertConfigRead,
    summary="Get current user's alert config for a metric",
)
async def get_alert_config(
    metric_key: str,
    scope: str = Query(default="All"),
    current_user: UserProfile = Depends(get_current_user),
    repo: AlertRepository = Depends(get_alert_repo),
) -> AlertConfigRead:
    config = await repo.get_alert_config(metric_key, scope, user_id=current_user.user_id)
    if not config:
        raise HTTPException(
            404,
            f"No alert config for metric_key='{metric_key}' scope='{scope}' "
            f"owned by the current user"
        )
    return config


@alert_router.put(
    "/configs/{metric_key}",
    response_model=AlertConfigRead,
    summary="Create or update an alert rule",
)
async def upsert_alert_config(
    metric_key: str,
    body: AlertConfigUpdate,
    current_user: UserProfile = Depends(get_current_user),
    repo: AlertRepository = Depends(get_alert_repo),
) -> AlertConfigRead:
    # Inject metric_key from URL path
    if not body.metric_key:
        body.metric_key = metric_key
    elif body.metric_key != metric_key:
        raise HTTPException(
            422,
            f"URL metric_key '{metric_key}' does not match body metric_key '{body.metric_key}'"
        )

    # Validate scope against dashboard's allowed scopes
    dash = await repo.get_dashboard_config(body.dashboard_key)
    if dash and dash.scopes:
        if isinstance(dash.scopes, list):
            # Code quality style: single-dimension scope, must be in list
            if body.scope not in dash.scopes:
                raise HTTPException(
                    422,
                    f"scope '{body.scope}' is not valid for dashboard '{body.dashboard_key}'. "
                    f"Valid scopes: {dash.scopes}"
                )
        # For dict scopes (vulnerability), scope_filters validation is done
        # at the handler level — the scope field is informational ("All" or custom label)

    # Validate multi-condition: condition_logic must match conditions presence
    if body.condition_logic != "single" and not body.conditions:
        raise HTTPException(
            422,
            f"condition_logic='{body.condition_logic}' requires at least one entry in 'conditions'"
        )
    if body.condition_logic == "single" and body.conditions:
        raise HTTPException(
            422,
            "conditions must be empty when condition_logic='single'. "
            "Set condition_logic to 'and' or 'or' to use multiple conditions."
        )

    # Validate that all condition metric_keys exist in this dashboard
    if body.conditions:
        dashboard_metrics = await repo.get_metric_defs(body.dashboard_key)
        valid_metric_keys = {m.metric_key for m in dashboard_metrics}
        invalid_keys = [
            c.metric_key for c in body.conditions
            if c.metric_key not in valid_metric_keys
        ]
        if invalid_keys:
            raise HTTPException(
                422,
                f"Invalid metric_key(s) in conditions: {invalid_keys}. "
                f"Valid keys for dashboard '{body.dashboard_key}': {sorted(valid_metric_keys)}"
            )

    try:
        # user_id injected from auth — never trusted from body
        return await repo.upsert_alert_config(body, user_id=current_user.user_id)
    except Exception as exc:
        logger.exception("Failed to upsert alert config for %s", metric_key)
        raise HTTPException(500, detail=str(exc))


@alert_router.delete(
    "/configs/{alert_id}",
    status_code=204,
    summary="Delete own alert config",
    response_class=Response,
)
async def delete_alert_config(
    alert_id: int,
    current_user: UserProfile = Depends(get_current_user),
    repo: AlertRepository = Depends(get_alert_repo),
):
    deleted = await repo.delete_alert_config(alert_id, user_id=current_user.user_id)
    if not deleted:
        raise HTTPException(
            404,
            f"Alert config id={alert_id} not found or not owned by current user"
        )


@alert_router.patch(
    "/dashboard/{dashboard_key}/toggle",
    summary="Toggle all alerts for a dashboard (master switch)",
)
async def toggle_dashboard_alerts(
    dashboard_key: str,
    is_active: bool = Query(...),
    current_user: UserProfile = Depends(get_current_user),
    repo: AlertRepository = Depends(get_alert_repo),
) -> dict:
    count = await repo.toggle_dashboard_alerts(
        dashboard_key, is_active, user_id=current_user.user_id
    )
    return {
        "dashboard_key": dashboard_key,
        "is_active": is_active,
        "alerts_updated": count,
        "message": f"{'Enabled' if is_active else 'Disabled'} {count} alert(s) for {dashboard_key}",
    }


@alert_router.patch(
    "/configs/{alert_id}/toggle",
    response_model=AlertConfigRead,
    summary="Pause or activate own alert",
)
async def toggle_alert(
    alert_id: int,
    is_active: bool = Query(...),
    current_user: UserProfile = Depends(get_current_user),
    repo: AlertRepository = Depends(get_alert_repo),
) -> AlertConfigRead:
    config = await repo.toggle_alert_active(
        alert_id, is_active, user_id=current_user.user_id
    )
    if not config:
        raise HTTPException(
            404,
            f"Alert config id={alert_id} not found or not owned by current user"
        )
    return config


# ---------------------------------------------------------
# Evaluate — run real evaluation, return current metric values
# UI uses this to show live values without sending notifications
# Works for both single-condition and multi-condition alerts
# ---------------------------------------------------------

async def _run_real_evaluation(
    config: AlertConfigRead,
    repo: AlertRepository,
    session: AsyncSession,
) -> AlertEvalResult:
    """
    Shared helper: run real evaluation against the DB for any alert config.
    Returns AlertEvalResult with actual metric values from the database.
    Used by both /evaluate and /test endpoints.
    """
    executor = AlertExecutor()

    metric_def = await repo.get_metric_def(config.metric_key)
    if not metric_def:
        raise HTTPException(
            500,
            f"No metric definition found for '{config.metric_key}'"
        )

    # For multi-condition: load all metric defs for the dashboard
    all_metric_defs: dict[str, AlertMetricDef] | None = None
    if config.condition_logic != "single" and config.resolved_conditions:
        all_defs_list = await repo.get_metric_defs(config.dashboard_key)
        all_metric_defs = {d.metric_key: d for d in all_defs_list}

    result = await executor.evaluate(
        config, metric_def, session,
        last_triggered_at=None,  # ignore cooldown for evaluate/test
        metric_defs=all_metric_defs,
    )
    return result


@alert_router.post(
    "/configs/{metric_key}/evaluate",
    summary="Evaluate alert with real data (no notification sent)",
    description=(
        "Runs real-time evaluation against the database and returns actual metric values. "
        "Works for both single-condition and multi-condition alerts. "
        "No notification is sent — use /test to evaluate AND send notifications. "
        "UI can call this to display current values and trigger status."
    ),
)
async def evaluate_alert(
    metric_key: str,
    scope: str = Query(default="All"),
    current_user: UserProfile = Depends(get_current_user),
    session: AsyncSession = Depends(_get_db_session),
    repo: AlertRepository = Depends(get_alert_repo),
) -> dict:
    config = await repo.get_alert_config(metric_key, scope, user_id=current_user.user_id)
    if not config:
        raise HTTPException(
            404,
            f"No config for metric_key='{metric_key}' scope='{scope}' for current user"
        )

    result = await _run_real_evaluation(config, repo, session)

    # Build response with real values
    response: dict = {
        "metric_key": result.metric_key,
        "scope": config.scope,
        "condition_logic": result.condition_logic,
        "triggered": result.triggered,
        "error": result.error,
        "primary_condition": {
            "metric_key": config.metric_key,
            "operator": config.operator,
            "threshold": config.threshold,
            "current_value": result.metric_value,
            "triggered": result.metric_value is not None and _check_operator(
                result.metric_value, config.operator, config.threshold
            ),
        },
    }

    # Include per-condition results for multi-condition alerts
    if result.condition_results:
        response["conditions"] = [
            {
                "metric_key": cr.metric_key,
                "operator": cr.operator,
                "threshold": cr.threshold,
                "current_value": cr.metric_value,
                "triggered": cr.triggered,
                "error": cr.error,
            }
            for cr in result.condition_results
        ]
    else:
        response["conditions"] = []

    return response


def _check_operator(value: float, operator: str, threshold: float) -> bool:
    """Simple operator check for response building."""
    ops = {"lt": value < threshold, "lte": value <= threshold,
           "gt": value > threshold, "gte": value >= threshold,
           "eq": value == threshold}
    return ops.get(operator, False)


# ---------------------------------------------------------
# Test notification — real evaluation + send to current user
# ---------------------------------------------------------

@alert_router.post(
    "/configs/{metric_key}/test",
    summary="Evaluate with real data and send test notification",
    description=(
        "Runs real-time evaluation against the database (same as /evaluate) "
        "AND dispatches a test notification to the current user. "
        "For multi-condition alerts, the email includes all condition results with real values."
    ),
)
async def test_alert(
    metric_key: str,
    scope: str = Query(default="All"),
    current_user: UserProfile = Depends(get_current_user),
    session: AsyncSession = Depends(_get_db_session),
    repo: AlertRepository = Depends(get_alert_repo),
) -> dict:
    from .notifier import dispatch_notifications
    from .vault import resolve_secret

    config = await repo.get_alert_config(metric_key, scope, user_id=current_user.user_id)
    if not config:
        raise HTTPException(
            404,
            f"No config for metric_key='{metric_key}' scope='{scope}' for current user"
        )

    # Validate user has contact details for at least one enabled channel
    missing: list[str] = []
    if config.channels.get("outlook") and not current_user.email:
        missing.append("email (for outlook)")
    if config.channels.get("teams") and not current_user.teams_upn:
        missing.append("teams_upn (for teams)")
    if config.channels.get("text") and not current_user.phone_number:
        missing.append("phone_number (for text)")
    if missing:
        raise HTTPException(
            422,
            f"Test cannot fire — missing contact details in your profile: {missing}. "
            f"Update via PUT /alerts/profile first."
        )

    # Run real evaluation against DB
    result = await _run_real_evaluation(config, repo, session)

    # Mark as test but respect actual trigger result
    result.display_name = f"[TEST] {config.display_name}"
    result.suppressed = False

    fired: list[str] = []
    if result.triggered:
        channel_configs = {ch.channel: ch for ch in await repo.get_all_channel_configs()}
        metric_def = await repo.get_metric_def(metric_key)

        fired = await dispatch_notifications(
            result=result,
            channel_configs=channel_configs,
            user_profile=current_user,
            resolve_secret_fn=resolve_secret,
            alert_channels=config.channels,
            unit=metric_def.unit if metric_def else "",
        )

    # Build response with real values
    response: dict = {
        "channels_fired": fired,
        "sent_to": {
            "email":        current_user.email        or "(not set)",
            "teams_upn":    current_user.teams_upn    or "(not set)",
            "phone_number": current_user.phone_number or "(not set)",
        },
        "message": (
            f"Test dispatched via {fired}" if fired
            else "Condition not met — no notification sent"
        ),
        "real_evaluation": {
            "condition_logic": result.condition_logic,
            "triggered": result.triggered,
            "primary_value": result.metric_value,
        },
    }

    if result.condition_results:
        response["real_evaluation"]["conditions"] = [
            {
                "metric_key": cr.metric_key,
                "operator": cr.operator,
                "threshold": cr.threshold,
                "current_value": cr.metric_value,
                "triggered": cr.triggered,
            }
            for cr in result.condition_results
        ]

    return response


# ---------------------------------------------------------
# Notification History  (current user's own log only)
# ---------------------------------------------------------

@alert_router.get(
    "/history",
    response_model=NotificationLogPage,
    summary="Current user's evaluation log",
)
async def get_alert_history(
    dashboard:  str = Query(default=""),
    scope:      str = Query(default=""),
    outcome:    str = Query(default="", description="triggered | ok | suppressed | error"),
    metric_key: str = Query(default=""),
    limit:      int = Query(default=25, ge=1, le=200),
    offset:     int = Query(default=0, ge=0),
    current_user: UserProfile = Depends(get_current_user),
    repo: AlertRepository = Depends(get_alert_repo),
) -> NotificationLogPage:
    return await repo.get_history(
        user_id=current_user.user_id,
        dashboard_key=dashboard,
        scope=scope,
        outcome=outcome,
        metric_key=metric_key,
        limit=limit,
        offset=offset,
    )


# ---------------------------------------------------------
# Channel Configs  (system-level — no user_id filter)
# ---------------------------------------------------------

@alert_router.get(
    "/channels",
    response_model=list[AlertChannelConfigRead],
    summary="System notification channel configs",
)
async def get_channels(
    _: UserProfile = Depends(get_current_user),   # auth required
    repo: AlertRepository = Depends(get_alert_repo),
) -> list[AlertChannelConfigRead]:
    return await repo.get_all_channel_configs()


@alert_router.put(
    "/channels/{channel}",
    response_model=AlertChannelConfigRead,
    summary="Update system channel config (admin)",
)
async def upsert_channel(
    channel: str,
    body: AlertChannelConfigUpdate,
    _: UserProfile = Depends(get_current_user),
    repo: AlertRepository = Depends(get_alert_repo),
) -> AlertChannelConfigRead:
    valid_channels = {"outlook", "teams", "text", "annotet"}
    if channel not in valid_channels:
        raise HTTPException(422, f"Unknown channel '{channel}'. Valid: {valid_channels}")
    return await repo.upsert_channel_config(channel, body)
