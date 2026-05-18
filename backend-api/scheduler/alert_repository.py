"""
alert_repository.py
AnnoPulse — Alert Framework Repository

All database access for alert configs, user profiles, channel
configs, notification log, and the dashboard drawer payload.

Key ownership rules enforced here:
  • Alert configs are owned by a user_id.
  • Every write (upsert / toggle / delete) requires the caller
    to supply the owner's user_id — the query adds a WHERE clause
    so a user can never modify another user's alert.
  • Read methods that serve the API accept user_id and filter
    accordingly.  The daemon's get_active_alert_configs() loads
    ALL active configs across all users (needed for scheduling).
  • Notification log rows always record user_id.
"""

from __future__ import annotations

import json
import logging
from datetime import datetime

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from .alert_models import (
    AlertChannelConfigRead,
    AlertChannelConfigUpdate,
    AlertCondition,
    AlertConditionCreate,
    AlertConfigCreate,
    AlertConfigRead,
    AlertConfigUpdate,
    AlertEvalResult,
    AlertMetricDef,
    DashboardConfig,
    DashboardDrawerPayload,
    NotificationLogPage,
    NotificationLogRead,
    UserProfile,
    UserProfileUpdate,
)

logger = logging.getLogger(__name__)


class AlertRepository:
    def __init__(self, session: AsyncSession) -> None:
        self._s = session

    # -------------------------------------------------
    # User Profiles
    # -------------------------------------------------

    async def get_user_profile(self, user_id: str) -> UserProfile | None:
        row = await self._s.execute(
            text("SELECT * FROM user_profiles WHERE user_id = :uid"),
            {"uid": user_id},
        )
        r = row.mappings().first()
        if not r:
            return None
        return UserProfile(
            user_id=r["user_id"],
            display_name=r["display_name"],
            email=r["email"],
            teams_upn=r["teams_upn"],
            phone_number=r["phone_number"],
            created_at=r["created_at"],
            updated_at=r["updated_at"],
        )

    async def upsert_user_profile(
        self, profile: UserProfile | UserProfileUpdate, user_id: str | None = None
    ) -> UserProfile:
        uid          = getattr(profile, "user_id", None) or user_id
        display_name = profile.display_name
        email        = profile.email
        teams_upn    = profile.teams_upn
        phone_number = profile.phone_number

        row = await self._s.execute(
            text("""
                INSERT INTO user_profiles (user_id, display_name, email, teams_upn, phone_number)
                VALUES (:uid, :dn, :em, :tu, :ph)
                ON CONFLICT (user_id) DO UPDATE SET
                    display_name = EXCLUDED.display_name,
                    email        = EXCLUDED.email,
                    teams_upn    = EXCLUDED.teams_upn,
                    phone_number = EXCLUDED.phone_number
                RETURNING *
            """),
            {"uid": uid, "dn": display_name, "em": email, "tu": teams_upn, "ph": phone_number},
        )
        await self._s.commit()
        r = row.mappings().first()
        return UserProfile(
            user_id=r["user_id"],
            display_name=r["display_name"],
            email=r["email"],
            teams_upn=r["teams_upn"],
            phone_number=r["phone_number"],
            created_at=r["created_at"],
            updated_at=r["updated_at"],
        )

    # -------------------------------------------------
    # Dashboard / Scope helpers
    # -------------------------------------------------

    async def get_dashboard_config(self, dashboard_key: str) -> DashboardConfig | None:
        row = await self._s.execute(
            text("SELECT * FROM alert_dashboard_configs WHERE dashboard_key = :k"),
            {"k": dashboard_key},
        )
        r = row.mappings().first()
        if not r:
            return None
        raw_scopes = r["scopes"]
        if isinstance(raw_scopes, (list, dict)):
            scopes = raw_scopes
        else:
            scopes = json.loads(raw_scopes)
        return DashboardConfig(
            dashboard_key=r["dashboard_key"],
            label=r["label"],
            icon=r["icon"],
            color=r["color"],
            source_label=r["source_label"],
            scopes=scopes,
            is_framework=r["is_framework"],
        )

    async def get_all_dashboard_configs(self) -> list[DashboardConfig]:
        rows = await self._s.execute(
            text("SELECT * FROM alert_dashboard_configs ORDER BY dashboard_key")
        )
        result = []
        for r in rows.mappings():
            raw_scopes = r["scopes"]
            scopes = raw_scopes if isinstance(raw_scopes, (list, dict)) else json.loads(raw_scopes)
            result.append(DashboardConfig(
                dashboard_key=r["dashboard_key"],
                label=r["label"],
                icon=r["icon"],
                color=r["color"],
                source_label=r["source_label"],
                scopes=scopes,
                is_framework=r["is_framework"],
            ))
        return result

    # -------------------------------------------------
    # Metric Definitions
    # -------------------------------------------------

    async def get_metric_defs(self, dashboard_key: str | None = None) -> list[AlertMetricDef]:
        sql = "SELECT * FROM alert_metric_definitions"
        params: dict = {}
        if dashboard_key:
            sql += " WHERE dashboard_key = :dk"
            params["dk"] = dashboard_key
        sql += " ORDER BY metric_key"
        rows = await self._s.execute(text(sql), params)
        return [self._row_to_metric_def(r) for r in rows.mappings()]

    async def get_metric_def(self, metric_key: str) -> AlertMetricDef | None:
        row = await self._s.execute(
            text("SELECT * FROM alert_metric_definitions WHERE metric_key = :k"),
            {"k": metric_key},
        )
        r = row.mappings().first()
        return self._row_to_metric_def(r) if r else None

    def _row_to_metric_def(self, r) -> AlertMetricDef:
        hc = r["handler_config"] if isinstance(r["handler_config"], dict) else json.loads(r["handler_config"])
        return AlertMetricDef(
            metric_key=r["metric_key"],
            dashboard_key=r["dashboard_key"],
            label=r["label"],
            icon=r["icon"],
            unit=r["unit"],
            handler_type=r["handler_type"],
            handler_config=hc,
            default_operator=r["default_operator"],
            default_threshold=float(r["default_threshold"]),
        )

    # -------------------------------------------------
    # Alert Configs  (CRUD)
    # -------------------------------------------------

    def _row_to_config(self, r, resolved_conditions: list[AlertCondition] | None = None) -> AlertConfigRead:
        channels = r["channels"] if isinstance(r["channels"], dict) else json.loads(r["channels"])
        # Parse scope_filters (JSONB or None)
        raw_sf = r.get("scope_filters")
        if raw_sf is not None and not isinstance(raw_sf, dict):
            raw_sf = json.loads(raw_sf)
        return AlertConfigRead(
            id=r["id"],
            user_id=r.get("user_id"),    # None for legacy rows
            metric_key=r["metric_key"],
            dashboard_key=r["dashboard_key"],
            display_name=r["display_name"],
            scope=r["scope"],
            operator=r["operator"],
            threshold=float(r["threshold"]),
            eval_interval_min=r["eval_interval_min"],
            cooldown_min=r["cooldown_min"],
            is_active=r["is_active"],
            channels=channels,
            condition_logic=r.get("condition_logic", "single"),
            scope_filters=raw_sf,
            window_months=r.get("window_months") or 1,
            trend_unit=r.get("trend_unit") or "pct_change",
            version=r["version"],
            created_at=r["created_at"],
            updated_at=r["updated_at"],
            resolved_conditions=resolved_conditions or [],
        )

    async def get_active_alert_configs(self) -> list[AlertConfigRead]:
        """
        All active configs across ALL users — used by the daemon scheduler.
        Do NOT use this for API responses (use get_alert_configs_for_user instead).
        """
        rows = await self._s.execute(
            text("""
                SELECT * FROM alert_configs
                WHERE  is_active = TRUE
                ORDER  BY user_id, dashboard_key, metric_key, scope
            """)
        )
        configs = [self._row_to_config(r) for r in rows.mappings()]
        # Batch-load conditions for multi-condition configs
        multi_ids = [c.id for c in configs if c.condition_logic != "single"]
        if multi_ids:
            cond_map = await self.get_conditions_for_configs(multi_ids)
            for c in configs:
                c.resolved_conditions = cond_map.get(c.id, [])
        return configs

    async def get_alert_config(
        self, metric_key: str, scope: str = "All", user_id: str | None = None
    ) -> AlertConfigRead | None:
        """Fetch a single config. If user_id is given, enforces ownership."""
        if user_id:
            row = await self._s.execute(
                text("""
                    SELECT * FROM alert_configs
                    WHERE  metric_key = :mk AND scope = :sc AND user_id = :uid
                """),
                {"mk": metric_key, "sc": scope, "uid": user_id},
            )
        else:
            # Legacy path (daemon with old rows that have no user_id)
            row = await self._s.execute(
                text("""
                    SELECT * FROM alert_configs
                    WHERE  metric_key = :mk AND scope = :sc
                    LIMIT 1
                """),
                {"mk": metric_key, "sc": scope},
            )
        r = row.mappings().first()
        if not r:
            return None
        config = self._row_to_config(r)
        if config.condition_logic != "single":
            config.resolved_conditions = await self.get_conditions_for_config(config.id)
        return config

    async def get_alert_configs_for_user(
        self, user_id: str, dashboard_key: str | None = None
    ) -> list[AlertConfigRead]:
        """All configs owned by a specific user, optionally filtered by dashboard."""
        sql    = "SELECT * FROM alert_configs WHERE user_id = :uid"
        params: dict = {"uid": user_id}
        if dashboard_key:
            sql += " AND dashboard_key = :dk"
            params["dk"] = dashboard_key
        sql += " ORDER BY metric_key, scope"
        rows = await self._s.execute(text(sql), params)
        configs = [self._row_to_config(r) for r in rows.mappings()]
        # Batch-load conditions for multi-condition configs
        multi_ids = [c.id for c in configs if c.condition_logic != "single"]
        if multi_ids:
            cond_map = await self.get_conditions_for_configs(multi_ids)
            for c in configs:
                c.resolved_conditions = cond_map.get(c.id, [])
        return configs

    async def get_alert_configs_for_dashboard(
        self, dashboard_key: str
    ) -> list[AlertConfigRead]:
        """All configs for a dashboard (legacy — used when no user context)."""
        rows = await self._s.execute(
            text("""
                SELECT * FROM alert_configs
                WHERE  dashboard_key = :dk
                ORDER  BY metric_key, scope
            """),
            {"dk": dashboard_key},
        )
        return [self._row_to_config(r) for r in rows.mappings()]

    async def upsert_alert_config(
        self, body: AlertConfigCreate | AlertConfigUpdate, user_id: str | None = None
    ) -> AlertConfigRead:
        """
        INSERT … ON CONFLICT (metric_key, scope, user_id) DO UPDATE.
        user_id is injected server-side from the authenticated session.
        Falls back to ON CONFLICT (metric_key, scope) for legacy callers.

        Also handles multi-condition: if body.conditions is non-empty and
        condition_logic != 'single', persists them to alert_conditions.
        """
        channels_json = json.dumps(body.channels)
        condition_logic = body.condition_logic or "single"
        scope_filters_json = json.dumps(body.scope_filters) if body.scope_filters else None
        window_months = body.window_months or 1
        trend_unit = body.trend_unit or "pct_change"

        if user_id:
            row = await self._s.execute(
                text("""
                    INSERT INTO alert_configs
                        (metric_key, dashboard_key, display_name, scope, user_id,
                         operator, threshold, eval_interval_min, cooldown_min,
                         is_active, channels, condition_logic,
                         scope_filters, window_months, trend_unit)
                    VALUES
                        (:mk, :dk, :dn, :sc, :uid,
                         :op, :thr, :eim, :cm,
                         :ia, CAST(:ch AS jsonb), :cl,
                         CAST(:sf AS jsonb), :wm, :tu)
                    ON CONFLICT (metric_key, scope, user_id) DO UPDATE SET
                        dashboard_key     = EXCLUDED.dashboard_key,
                        display_name      = EXCLUDED.display_name,
                        operator          = EXCLUDED.operator,
                        threshold         = EXCLUDED.threshold,
                        eval_interval_min = EXCLUDED.eval_interval_min,
                        cooldown_min      = EXCLUDED.cooldown_min,
                        is_active         = EXCLUDED.is_active,
                        channels          = EXCLUDED.channels,
                        condition_logic   = EXCLUDED.condition_logic,
                        scope_filters     = EXCLUDED.scope_filters,
                        window_months     = EXCLUDED.window_months,
                        trend_unit        = EXCLUDED.trend_unit
                    RETURNING *
                """),
                {
                    "mk":  body.metric_key,
                    "dk":  body.dashboard_key,
                    "dn":  body.display_name,
                    "sc":  body.scope,
                    "uid": user_id,
                    "op":  body.operator,
                    "thr": body.threshold,
                    "eim": body.eval_interval_min,
                    "cm":  body.cooldown_min,
                    "ia":  body.is_active,
                    "ch":  channels_json,
                    "cl":  condition_logic,
                    "sf":  scope_filters_json,
                    "wm":  window_months,
                    "tu":  trend_unit,
                },
            )
        else:
            # Legacy path — no user_id
            row = await self._s.execute(
                text("""
                    INSERT INTO alert_configs
                        (metric_key, dashboard_key, display_name, scope,
                         operator, threshold, eval_interval_min, cooldown_min,
                         is_active, channels, condition_logic,
                         scope_filters, window_months, trend_unit)
                    VALUES
                        (:mk, :dk, :dn, :sc,
                         :op, :thr, :eim, :cm,
                         :ia, CAST(:ch AS jsonb), :cl,
                         CAST(:sf AS jsonb), :wm, :tu)
                    ON CONFLICT (metric_key, scope) DO UPDATE SET
                        dashboard_key     = EXCLUDED.dashboard_key,
                        display_name      = EXCLUDED.display_name,
                        operator          = EXCLUDED.operator,
                        threshold         = EXCLUDED.threshold,
                        eval_interval_min = EXCLUDED.eval_interval_min,
                        cooldown_min      = EXCLUDED.cooldown_min,
                        is_active         = EXCLUDED.is_active,
                        channels          = EXCLUDED.channels,
                        condition_logic   = EXCLUDED.condition_logic,
                        scope_filters     = EXCLUDED.scope_filters,
                        window_months     = EXCLUDED.window_months,
                        trend_unit        = EXCLUDED.trend_unit
                    RETURNING *
                """),
                {
                    "mk":  body.metric_key,
                    "dk":  body.dashboard_key,
                    "dn":  body.display_name,
                    "sc":  body.scope,
                    "op":  body.operator,
                    "thr": body.threshold,
                    "eim": body.eval_interval_min,
                    "cm":  body.cooldown_min,
                    "ia":  body.is_active,
                    "ch":  channels_json,
                    "cl":  condition_logic,
                    "sf":  scope_filters_json,
                    "wm":  window_months,
                    "tu":  trend_unit,
                },
            )
        await self._s.commit()
        r = row.mappings().first()
        config = self._row_to_config(r)

        # Persist multi-condition entries
        if condition_logic != "single" and body.conditions:
            resolved = await self.replace_conditions(config.id, body.conditions)
            config.resolved_conditions = resolved
        elif condition_logic == "single":
            # Clear any leftover conditions when switching back to single
            await self._s.execute(
                text("DELETE FROM alert_conditions WHERE alert_config_id = :cid"),
                {"cid": config.id},
            )
            await self._s.commit()

        return config

    async def toggle_alert_active(
        self, alert_id: int, is_active: bool, user_id: str | None = None
    ) -> AlertConfigRead | None:
        """Toggle active/paused. If user_id given, enforces ownership."""
        if user_id:
            row = await self._s.execute(
                text("""
                    UPDATE alert_configs
                    SET    is_active = :ia
                    WHERE  id = :id AND user_id = :uid
                    RETURNING *
                """),
                {"ia": is_active, "id": alert_id, "uid": user_id},
            )
        else:
            row = await self._s.execute(
                text("""
                    UPDATE alert_configs
                    SET    is_active = :ia
                    WHERE  id = :id
                    RETURNING *
                """),
                {"ia": is_active, "id": alert_id},
            )
        await self._s.commit()
        r = row.mappings().first()
        return self._row_to_config(r) if r else None

    async def toggle_dashboard_alerts(
        self, dashboard_key: str, is_active: bool, user_id: str
    ) -> int:
        """Toggle all alerts for a dashboard owned by a user. Returns count of updated rows."""
        result = await self._s.execute(
            text("""
                UPDATE alert_configs
                SET    is_active = :ia
                WHERE  dashboard_key = :dk AND user_id = :uid
                RETURNING id
            """),
            {"ia": is_active, "dk": dashboard_key, "uid": user_id},
        )
        await self._s.commit()
        return len(result.fetchall())

    async def delete_alert_config(self, alert_id: int, user_id: str | None = None) -> bool:
        """Delete config. If user_id given, enforces ownership."""
        if user_id:
            result = await self._s.execute(
                text("DELETE FROM alert_configs WHERE id = :id AND user_id = :uid"),
                {"id": alert_id, "uid": user_id},
            )
        else:
            result = await self._s.execute(
                text("DELETE FROM alert_configs WHERE id = :id"),
                {"id": alert_id},
            )
        await self._s.commit()
        return result.rowcount > 0

    # -------------------------------------------------
    # Alert Conditions  (multi-condition support)
    # -------------------------------------------------

    def _row_to_condition(self, r) -> AlertCondition:
        return AlertCondition(
            id=r["id"],
            alert_config_id=r["alert_config_id"],
            metric_key=r["metric_key"],
            operator=r["operator"],
            threshold=float(r["threshold"]),
            sort_order=r["sort_order"],
            created_at=r["created_at"],
            updated_at=r["updated_at"],
        )

    async def get_conditions_for_config(self, alert_config_id: int) -> list[AlertCondition]:
        rows = await self._s.execute(
            text("""
                SELECT * FROM alert_conditions
                WHERE  alert_config_id = :cid
                ORDER  BY sort_order, id
            """),
            {"cid": alert_config_id},
        )
        return [self._row_to_condition(r) for r in rows.mappings()]

    async def get_conditions_for_configs(self, config_ids: list[int]) -> dict[int, list[AlertCondition]]:
        """Batch-load conditions for multiple configs. Returns {config_id: [conditions]}."""
        if not config_ids:
            return {}
        rows = await self._s.execute(
            text("""
                SELECT * FROM alert_conditions
                WHERE  alert_config_id = ANY(:ids)
                ORDER  BY alert_config_id, sort_order, id
            """),
            {"ids": config_ids},
        )
        result: dict[int, list[AlertCondition]] = {}
        for r in rows.mappings():
            cid = r["alert_config_id"]
            result.setdefault(cid, []).append(self._row_to_condition(r))
        return result

    async def replace_conditions(
        self, alert_config_id: int, conditions: list[AlertConditionCreate]
    ) -> list[AlertCondition]:
        """Delete existing conditions and insert new ones (full replace)."""
        await self._s.execute(
            text("DELETE FROM alert_conditions WHERE alert_config_id = :cid"),
            {"cid": alert_config_id},
        )
        created = []
        for idx, cond in enumerate(conditions):
            row = await self._s.execute(
                text("""
                    INSERT INTO alert_conditions
                        (alert_config_id, metric_key, operator, threshold, sort_order)
                    VALUES (:cid, :mk, :op, :thr, :so)
                    RETURNING *
                """),
                {
                    "cid": alert_config_id,
                    "mk":  cond.metric_key,
                    "op":  cond.operator,
                    "thr": cond.threshold,
                    "so":  cond.sort_order if cond.sort_order else idx,
                },
            )
            r = row.mappings().first()
            created.append(self._row_to_condition(r))
        await self._s.commit()
        return created

    # -------------------------------------------------
    # Channel Configs  (system-level — no user_id filter)
    # -------------------------------------------------

    async def get_channel_config(self, channel: str) -> AlertChannelConfigRead | None:
        row = await self._s.execute(
            text("SELECT * FROM alert_channel_configs WHERE channel = :c"),
            {"c": channel},
        )
        r = row.mappings().first()
        if not r:
            return None
        cfg = r["config"] if isinstance(r["config"], dict) else json.loads(r["config"])
        return AlertChannelConfigRead(
            channel=r["channel"],
            enabled=r["enabled"],
            vault_path=r["vault_path"],
            config=cfg,
            updated_at=r["updated_at"],
        )

    async def get_all_channel_configs(self) -> list[AlertChannelConfigRead]:
        rows = await self._s.execute(
            text("SELECT * FROM alert_channel_configs ORDER BY channel")
        )
        result = []
        for r in rows.mappings():
            cfg = r["config"] if isinstance(r["config"], dict) else json.loads(r["config"])
            result.append(AlertChannelConfigRead(
                channel=r["channel"],
                enabled=r["enabled"],
                vault_path=r["vault_path"],
                config=cfg,
                updated_at=r["updated_at"],
            ))
        return result

    async def upsert_channel_config(
        self, channel: str, body: AlertChannelConfigUpdate
    ) -> AlertChannelConfigRead:
        cfg_json = json.dumps(body.config)
        row = await self._s.execute(
            text("""
                INSERT INTO alert_channel_configs (channel, enabled, vault_path, config)
                VALUES (:ch, :en, :vp, CAST(:cfg AS jsonb))
                ON CONFLICT (channel) DO UPDATE SET
                    enabled    = EXCLUDED.enabled,
                    vault_path = EXCLUDED.vault_path,
                    config     = EXCLUDED.config,
                    updated_at = NOW()
                RETURNING *
            """),
            {"ch": channel, "en": body.enabled, "vp": body.vault_path, "cfg": cfg_json},
        )
        await self._s.commit()
        r = row.mappings().first()
        cfg = r["config"] if isinstance(r["config"], dict) else json.loads(r["config"])
        return AlertChannelConfigRead(
            channel=r["channel"],
            enabled=r["enabled"],
            vault_path=r["vault_path"],
            config=cfg,
            updated_at=r["updated_at"],
        )

    # -------------------------------------------------
    # Notification Log
    # -------------------------------------------------

    async def log_evaluation(self, result: AlertEvalResult, channels_sent: list[str]) -> None:
        channels_json = json.dumps(channels_sent)
        await self._s.execute(
            text("""
                INSERT INTO alert_notification_log
                    (alert_config_id, metric_key, dashboard_key, scope, user_id,
                     display_name, metric_value, threshold, operator,
                     outcome, channels_sent, error_message)
                VALUES
                    (:cid, :mk, :dk, :sc, :uid,
                     :dn, :mv, :thr, :op,
                     :out, CAST(:ch AS jsonb), :err)
            """),
            {
                "cid": result.alert_config_id,
                "mk":  result.metric_key,
                "dk":  result.dashboard_key,
                "sc":  result.scope,
                "uid": result.user_id,
                "dn":  result.display_name,
                "mv":  result.metric_value,
                "thr": result.threshold,
                "op":  result.operator,
                "out": result.outcome,
                "ch":  channels_json,
                "err": result.error,
            },
        )
        await self._s.commit()

    async def get_last_triggered_at(
        self, metric_key: str, scope: str, user_id: str | None = None
    ) -> datetime | None:
        """
        Return the most recent 'triggered' log entry.
        If user_id given, cooldown is per-user.
        """
        if user_id:
            row = await self._s.execute(
                text("""
                    SELECT evaluated_at
                    FROM   alert_notification_log
                    WHERE  metric_key = :mk
                    AND    scope      = :sc
                    AND    user_id    = :uid
                    AND    outcome    = 'triggered'
                    ORDER  BY evaluated_at DESC
                    LIMIT  1
                """),
                {"mk": metric_key, "sc": scope, "uid": user_id},
            )
        else:
            row = await self._s.execute(
                text("""
                    SELECT evaluated_at
                    FROM   alert_notification_log
                    WHERE  metric_key = :mk
                    AND    scope      = :sc
                    AND    outcome    = 'triggered'
                    ORDER  BY evaluated_at DESC
                    LIMIT  1
                """),
                {"mk": metric_key, "sc": scope},
            )
        r = row.first()
        return r[0] if r else None

    async def get_history(
        self,
        user_id:       str  = "",
        dashboard_key: str  = "",
        scope:         str  = "",
        outcome:       str  = "",
        metric_key:    str  = "",
        limit:         int  = 25,
        offset:        int  = 0,
    ) -> NotificationLogPage:
        conditions = ["1=1"]
        params: dict = {"lim": limit, "off": offset}

        if user_id:
            conditions.append("l.user_id = :uid")
            params["uid"] = user_id
        if dashboard_key:
            conditions.append("l.dashboard_key = :dk")
            params["dk"] = dashboard_key
        if scope:
            conditions.append("l.scope = :sc")
            params["sc"] = scope
        if outcome:
            conditions.append("l.outcome = :out")
            params["out"] = outcome
        if metric_key:
            conditions.append("l.metric_key = :mk")
            params["mk"] = metric_key

        where = " AND ".join(conditions)

        count_row = await self._s.execute(
            text(f"SELECT COUNT(*) FROM alert_notification_log l WHERE {where}"),
            params,
        )
        total = count_row.scalar() or 0

        rows = await self._s.execute(
            text(f"""
                SELECT l.*,
                       d.label  AS dashboard_label,
                       u.display_name AS user_display_name
                FROM   alert_notification_log l
                JOIN   alert_dashboard_configs d  ON d.dashboard_key = l.dashboard_key
                LEFT JOIN user_profiles u         ON u.user_id       = l.user_id
                WHERE  {where}
                ORDER  BY l.evaluated_at DESC
                LIMIT  :lim OFFSET :off
            """),
            params,
        )

        items = []
        for r in rows.mappings():
            ch_sent = r["channels_sent"] if isinstance(r["channels_sent"], list) else json.loads(r["channels_sent"])
            items.append(NotificationLogRead(
                id=r["id"],
                alert_config_id=r["alert_config_id"],
                metric_key=r["metric_key"],
                dashboard_key=r["dashboard_key"],
                dashboard_label=r["dashboard_label"],
                scope=r["scope"],
                user_id=r.get("user_id"),
                user_display_name=r.get("user_display_name"),
                display_name=r["display_name"],
                evaluated_at=r["evaluated_at"],
                metric_value=float(r["metric_value"]) if r["metric_value"] is not None else None,
                threshold=float(r["threshold"]) if r["threshold"] is not None else None,
                operator=r["operator"],
                outcome=r["outcome"],
                channels_sent=ch_sent,
                error_message=r["error_message"],
            ))

        return NotificationLogPage(total=total, offset=offset, limit=limit, items=items)

    # -------------------------------------------------
    # Dashboard Drawer Payload
    # -------------------------------------------------

    async def get_dashboard_drawer(
        self, dashboard_key: str, user_id: str | None = None
    ) -> DashboardDrawerPayload | None:
        """
        Returns dashboard metadata + metrics + alert configs.
        If user_id is given, returns only that user's configs.
        Otherwise returns all configs for the dashboard (legacy).
        """
        dash = await self.get_dashboard_config(dashboard_key)
        if not dash:
            return None
        metrics = await self.get_metric_defs(dashboard_key)
        if user_id:
            configs = await self.get_alert_configs_for_user(user_id, dashboard_key)
        else:
            configs = await self.get_alert_configs_for_dashboard(dashboard_key)
        return DashboardDrawerPayload(
            dashboard_key=dash.dashboard_key,
            label=dash.label,
            icon=dash.icon,
            color=dash.color,
            source_label=dash.source_label,
            available_scopes=dash.scopes,
            metrics=metrics,
            configs=configs,
        )
