"""
notifier.py
AnnoPulse — User-Specific Notification Dispatcher

Each notification goes to the alert OWNER's personal contact
details (email, Teams UPN, phone number) sourced from their
UserProfile row.  The system-level channel configs supply only
the sending infrastructure (SMTP/Graph OAuth credentials, Twilio
account, Teams shared-channel webhook).

If no user_profile is provided (legacy path), falls back to
reading recipient addresses from alert_channel_configs.config
(to_addrs / to_numbers).

Recipient routing summary:
  outlook  → user_profile.email (preferred) or config.to_addrs (fallback)
  teams    → user_profile.teams_upn (@mention) or shared channel only
  text     → user_profile.phone_number or config.to_numbers (fallback)
  annotet  → in-app only; user_id links the log row to the user's inbox
"""

from __future__ import annotations

import asyncio
import json
import logging
from typing import TYPE_CHECKING

import httpx

from .alert_models import AlertChannelConfigRead, AlertEvalResult, UserProfile

if TYPE_CHECKING:
    pass

logger = logging.getLogger(__name__)

OPERATOR_LABELS: dict[str, str] = {
    "lt":  "dropped below",
    "lte": "is at or below",
    "gt":  "exceeded",
    "gte": "is at or above",
}


def _format_value(value: float | None, unit: str = "") -> str:
    if value is None:
        return "N/A"
    if unit in {"%"}:
        return f"{value:.1f}{unit}"
    if unit in {"days", "hours"}:
        return f"{value:.1f} {unit}"
    return f"{value:.0f}{(' ' + unit) if unit else ''}"


def _build_alert_body(result: AlertEvalResult, unit: str = "") -> dict:
    op_label = OPERATOR_LABELS.get(result.operator, result.operator)
    value_str = _format_value(result.metric_value, unit)
    thr_str   = _format_value(result.threshold, unit)

    body = {
        "metric_key":   result.metric_key,
        "display_name": result.display_name,
        "scope":        result.scope,
        "dashboard":    result.dashboard_key,
        "value":        value_str,
        "threshold":    thr_str,
        "operator":     op_label,
        "outcome":      result.outcome,
        "condition_logic": result.condition_logic,
        "condition_results": [],
    }

    if result.condition_logic == "single" or not result.condition_results:
        body["summary"] = (
            f"[AnnoPulse] {result.display_name} ({result.scope}) "
            f"{op_label} threshold: {value_str} (threshold: {thr_str})"
        )
    else:
        # Multi-condition summary
        logic_label = result.condition_logic.upper()
        parts = []
        for cr in result.condition_results:
            cr_op = OPERATOR_LABELS.get(cr.operator, cr.operator)
            cr_val = _format_value(cr.metric_value, unit)
            cr_thr = _format_value(cr.threshold, unit)
            status = "TRIGGERED" if cr.triggered else "OK"
            parts.append(f"{cr.metric_key}: {cr_val} {cr_op} {cr_thr} [{status}]")
            body["condition_results"].append({
                "metric_key": cr.metric_key,
                "value": cr_val,
                "threshold": cr_thr,
                "operator": cr_op,
                "triggered": cr.triggered,
            })
        body["summary"] = (
            f"[AnnoPulse] {result.display_name} ({result.scope}) "
            f"— {logic_label} conditions: " + " | ".join(parts)
        )

    return body


def _build_html_body(body: dict, user_profile: UserProfile | None = None) -> str:
    greeting = ""
    if user_profile and (user_profile.display_name or user_profile.email):
        name = user_profile.display_name or user_profile.email
        greeting = f"<p>Hi {name},</p><p>An alert you configured in AnnoPulse has triggered.</p>"

    condition_rows = ""
    if body.get("condition_results"):
        logic = body.get("condition_logic", "and").upper()
        condition_rows = f"""
      <tr><td style="padding:4px 12px 4px 0;color:#888">Logic</td>
          <td><strong>{logic}</strong></td></tr>"""
        for idx, cr in enumerate(body["condition_results"]):
            status_color = "#ef4444" if cr["triggered"] else "#10b981"
            status_text = "TRIGGERED" if cr["triggered"] else "OK"
            condition_rows += f"""
      <tr><td style="padding:4px 12px 4px 0;color:#888">Condition {idx + 1}</td>
          <td>{cr['metric_key']}: <strong>{cr['value']}</strong> {cr['operator']} {cr['threshold']}
              <span style="color:{status_color};font-weight:bold"> [{status_text}]</span></td></tr>"""
    else:
        condition_rows = f"""
      <tr><td style="padding:4px 12px 4px 0;color:#888">Current Value</td>
          <td><strong>{body['value']}</strong></td></tr>
      <tr><td style="padding:4px 12px 4px 0;color:#888">Condition</td>
          <td>{body['operator']} {body['threshold']}</td></tr>"""

    return f"""
    <h3>🔔 {body['display_name']}</h3>
    {greeting}
    <table style="border-collapse:collapse;font-size:14px">
      <tr><td style="padding:4px 12px 4px 0;color:#888">Metric</td>
          <td><strong>{body['display_name']}</strong></td></tr>
      <tr><td style="padding:4px 12px 4px 0;color:#888">Scope</td>
          <td>{body['scope']}</td></tr>
      <tr><td style="padding:4px 12px 4px 0;color:#888">Dashboard</td>
          <td>{body['dashboard']}</td></tr>{condition_rows}
    </table>
    """


# ---------------------------------------------------------
# Teams — @mention user_profile.teams_upn in shared channel card
# ---------------------------------------------------------

async def _send_teams(
    result: AlertEvalResult,
    ch: AlertChannelConfigRead,
    resolved_webhook: str,
    unit: str = "",
    user_profile: UserProfile | None = None,
) -> bool:
    body = _build_alert_body(result, unit)

    # Build @mention if user has teams_upn
    mention_text = ""
    entities = []
    if user_profile and user_profile.teams_upn:
        mention_text = f"<at>{user_profile.display_name or user_profile.teams_upn}</at>"
        entities = [{
            "type":    "mention",
            "text":    mention_text,
            "mentioned": {
                "id":   user_profile.teams_upn,
                "name": user_profile.display_name or user_profile.teams_upn,
            },
        }]

    subtitle = f"Scope: {body['scope']} · Dashboard: {body['dashboard']}"
    if mention_text:
        subtitle = f"{mention_text} · {subtitle}"

    card = {
        "@type":    "MessageCard",
        "@context": "http://schema.org/extensions",
        "themeColor": "ef4444" if result.triggered else "10b981",
        "summary":  body["summary"],
        "sections": [{
            "activityTitle":    f"🔔 {body['display_name']}",
            "activitySubtitle": subtitle,
            "facts": [
                {"name": "Current Value", "value": body["value"]},
                {"name": "Threshold",     "value": f"{body['operator']} {body['threshold']}"},
                {"name": "Outcome",       "value": body["outcome"].upper()},
            ],
        }],
    }
    if entities:
        card["entities"] = entities

    try:
        async with httpx.AsyncClient(timeout=10) as client:
            r = await client.post(resolved_webhook, json=card)
            r.raise_for_status()
        logger.info("Teams notification sent for %s scope=%s", result.metric_key, result.scope)
        return True
    except Exception as exc:
        logger.error("Teams send failed for %s: %s", result.metric_key, exc)
        return False


# ---------------------------------------------------------
# Outlook — send to user_profile.email or config.to_addrs
# ---------------------------------------------------------

async def _send_outlook(
    result: AlertEvalResult,
    ch: AlertChannelConfigRead,
    access_token: str,
    unit: str = "",
    user_profile: UserProfile | None = None,
) -> bool:
    body = _build_alert_body(result, unit)
    cfg  = ch.config

    # Determine recipients: prefer user_profile.email, fall back to config.to_addrs
    if user_profile and user_profile.email:
        to_addrs = [user_profile.email]
    else:
        to_addrs = [a.strip() for a in cfg.get("to_addrs", "").split(",") if a.strip()]

    if not to_addrs:
        logger.warning("Outlook: no recipients — user has no email and no to_addrs configured")
        return False

    html_body = _build_html_body(body, user_profile)

    payload = {
        "message": {
            "subject": f"[AnnoPulse Alert] {body['display_name']} — {result.scope}",
            "body": {"contentType": "HTML", "content": html_body},
            "toRecipients": [{"emailAddress": {"address": a}} for a in to_addrs],
        }
    }

    from_addr = cfg.get("from_addr", "")
    url = (
        f"https://graph.microsoft.com/v1.0/users/{from_addr}/sendMail"
        if from_addr
        else "https://graph.microsoft.com/v1.0/me/sendMail"
    )

    try:
        async with httpx.AsyncClient(timeout=15) as client:
            r = await client.post(
                url,
                json=payload,
                headers={"Authorization": f"Bearer {access_token}"},
            )
            r.raise_for_status()
        logger.info("Outlook notification sent for %s scope=%s to %s", result.metric_key, result.scope, to_addrs)
        return True
    except Exception as exc:
        logger.error("Outlook send failed for %s: %s", result.metric_key, exc)
        return False


# ---------------------------------------------------------
# SMTP fallback — when vault_path is not configured
# ---------------------------------------------------------

async def _send_smtp(
    result: AlertEvalResult,
    ch: AlertChannelConfigRead,
    unit: str = "",
    user_profile: UserProfile | None = None,
) -> bool:
    """Send alert email via SMTP (uses EMAIL_HOST/EMAIL_PORT/EMAIL_USER from env)."""
    import os
    import smtplib
    from email.mime.multipart import MIMEMultipart
    from email.mime.text import MIMEText

    body = _build_alert_body(result, unit)
    cfg = ch.config

    # Determine recipients: prefer user_profile.email, fall back to config.to_addrs
    if user_profile and user_profile.email:
        to_addrs = [user_profile.email]
    else:
        to_addrs = [a.strip() for a in cfg.get("to_addrs", "").split(",") if a.strip()]

    if not to_addrs:
        logger.warning("SMTP: no recipients — user has no email and no to_addrs configured")
        return False

    smtp_host = os.environ.get("EMAIL_HOST", "bizmail.demo.com")
    smtp_port = int(os.environ.get("EMAIL_PORT", "25"))
    from_addr = cfg.get("from_addr", "") or os.environ.get("EMAIL_USER", "TechOps_SRE@Demo.com")

    subject = f"[AnnoPulse Alert] {body['display_name']} — {result.scope}"
    html_body = _build_html_body(body, user_profile)

    msg = MIMEMultipart("alternative")
    msg["Subject"] = subject
    msg["From"] = from_addr
    msg["To"] = ", ".join(to_addrs)
    msg.attach(MIMEText(body["summary"], "plain"))
    msg.attach(MIMEText(html_body, "html"))

    try:
        loop = asyncio.get_event_loop()
        await loop.run_in_executor(None, _smtp_send, smtp_host, smtp_port, from_addr, to_addrs, msg)
        logger.info("SMTP notification sent for %s scope=%s to %s", result.metric_key, result.scope, to_addrs)
        return True
    except Exception as exc:
        logger.error("SMTP send failed for %s: %s", result.metric_key, exc)
        return False


def _smtp_send(host: str, port: int, from_addr: str, to_addrs: list[str], msg) -> None:
    import smtplib
    with smtplib.SMTP(host, port, timeout=15) as server:
        server.sendmail(from_addr, to_addrs, msg.as_string())


# ---------------------------------------------------------
# SMS — send to user_profile.phone_number or config.to_numbers
# ---------------------------------------------------------

async def _send_sms(
    result: AlertEvalResult,
    ch: AlertChannelConfigRead,
    auth_token: str,
    unit: str = "",
    user_profile: UserProfile | None = None,
) -> bool:
    body = _build_alert_body(result, unit)
    cfg  = ch.config
    account_sid = cfg.get("account_sid_vault", "")
    from_number = cfg.get("from_number", "")

    # Determine recipients: prefer user_profile.phone_number, fall back to config.to_numbers
    if user_profile and user_profile.phone_number:
        to_numbers = [user_profile.phone_number]
    else:
        to_numbers = [n.strip() for n in cfg.get("to_numbers", "").split(",") if n.strip()]

    if not account_sid or not from_number or not to_numbers:
        logger.warning("SMS (Twilio): incomplete config — skipping")
        return False

    url      = f"https://api.twilio.com/2010-04-01/Accounts/{account_sid}/Messages.json"
    msg_body = (
        f"[AnnoPulse] {body['display_name']} ({body['scope']}) "
        f"{body['operator']} threshold. Value: {body['value']}"
    )
    success = True
    async with httpx.AsyncClient(timeout=10) as client:
        for to in to_numbers:
            try:
                r = await client.post(
                    url,
                    auth=(account_sid, auth_token),
                    data={"From": from_number, "To": to, "Body": msg_body},
                )
                r.raise_for_status()
            except Exception as exc:
                logger.error("SMS send failed to %s for %s: %s", to, result.metric_key, exc)
                success = False
    return success


async def _send_annotet(
    result: AlertEvalResult, unit: str = "", user_profile: UserProfile | None = None
) -> bool:
    logger.debug(
        "Annotet (in-app) logged for user %s metric %s scope=%s",
        result.user_id or "(legacy)", result.metric_key, result.scope,
    )
    return True


# ---------------------------------------------------------
# Main dispatch entry point
# ---------------------------------------------------------

async def dispatch_notifications(
    result: AlertEvalResult,
    channel_configs: dict[str, AlertChannelConfigRead],
    resolve_secret_fn,
    unit: str = "",
    user_profile: UserProfile | None = None,
    alert_channels: dict[str, bool] | None = None,
) -> list[str]:
    """
    Dispatch notifications for a triggered alert.

    If user_profile is provided, notifications go to that user's
    contact details.  Otherwise falls back to legacy config-based
    recipients (to_addrs / to_numbers from channel config).

    A channel fires if ALL conditions are true:
      1. Enabled globally  (alert_channel_configs.enabled = TRUE)
      2. Enabled per-alert (alert_channels[ch] = TRUE, or legacy _channels attr)
      3. User has contact details OR config has fallback addresses
    """
    if not result.triggered or result.suppressed:
        return []

    # Determine per-alert channel opt-in
    if alert_channels is None:
        alert_channels = getattr(result, "_channels", {})

    fired: list[str] = []
    tasks: list = []

    for ch_key, ch_cfg in channel_configs.items():
        if not ch_cfg.enabled:
            continue
        if not alert_channels.get(ch_key, True):
            continue

        if ch_key == "annotet":
            tasks.append(("annotet", _send_annotet(result, unit, user_profile)))

        elif ch_key == "teams" and ch_cfg.vault_path:
            try:
                webhook_url = await resolve_secret_fn(ch_cfg.vault_path)
                if webhook_url:
                    tasks.append(("teams", _send_teams(result, ch_cfg, webhook_url, unit, user_profile)))
            except Exception as exc:
                logger.error("Failed to resolve Teams secret: %s", exc)

        elif ch_key == "outlook":
            if ch_cfg.vault_path:
                try:
                    token = await resolve_secret_fn(ch_cfg.vault_path)
                    if token:
                        tasks.append(("outlook", _send_outlook(result, ch_cfg, token, unit, user_profile)))
                except Exception as exc:
                    logger.error("Failed to resolve Outlook secret: %s", exc)
            else:
                # No vault_path → fall back to SMTP
                tasks.append(("outlook", _send_smtp(result, ch_cfg, unit, user_profile)))

        elif ch_key == "text" and ch_cfg.vault_path:
            try:
                auth_token = await resolve_secret_fn(ch_cfg.vault_path)
                if auth_token:
                    tasks.append(("text", _send_sms(result, ch_cfg, auth_token, unit, user_profile)))
            except Exception as exc:
                logger.error("Failed to resolve Twilio secret: %s", exc)

    if tasks:
        results = await asyncio.gather(*[t[1] for t in tasks], return_exceptions=True)
        for (ch_key, _), success in zip(tasks, results):
            if success is True:
                fired.append(ch_key)
            else:
                logger.warning("Channel %s did not fire for %s: %s", ch_key, result.metric_key, success)

    return fired
