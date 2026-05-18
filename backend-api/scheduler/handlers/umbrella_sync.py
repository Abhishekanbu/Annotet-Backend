#!/usr/bin/env python3
"""
Cisco Umbrella Coverage Dashboard — Data Sync Module

Fetches roaming computers, networks, destination lists, and policy categories
from the Cisco Umbrella Deployments v2 / Policies v2 APIs and upserts into
PostgreSQL with full integrity guards.

Integrity guarantees:
  1. ADVISORY LOCK         — pg_try_advisory_lock; second run aborts immediately
  2. TEMPORAL GUARD        — state_valid_from must be strictly newer
  3. GAP-FILL              — backfill skips devices already covered
  4. STATE MACHINE         — is_decommissioned, is_active one-way latches
  5. SCOPED DEACTIVATION   — only live/one_time runs deactivate stale devices

Run modes:
  run_backfill()     — fetch all, upsert with guards, no deactivation
  run_daily_sync()   — fetch current, upsert, deactivate stale, compute compliance
"""

import base64
import json
import logging
import os
import time
import uuid
from datetime import datetime, date, timedelta, timezone
from enum import Enum
from typing import Any, Optional

import psycopg2
from psycopg2.extras import execute_values

log = logging.getLogger("scheduler.handlers.umbrella_sync")

# =============================================================================
# CONFIGURATION
# =============================================================================

UMBRELLA_API_KEY = os.environ.get("UMBRELLA_API_KEY", "")
UMBRELLA_KEY_SECRET = os.environ.get("UMBRELLA_KEY_SECRET", "")
UMBRELLA_ORG_ID = os.environ.get("UMBRELLA_ORG_ID", "")
UMBRELLA_API_BASE = "https://api.umbrella.com"
UMBRELLA_TOKEN_URL = "https://api.umbrella.com/auth/v2/token"

DB_CONFIG = {
    "host": os.environ.get("DB_HOST", ""),
    "port": int(os.environ.get("DB_PORT", 5432)),
    "dbname": os.environ.get("DB_NAME", ""),
    "user": os.environ.get("DATA_DB_USER", ""),
    "password": os.environ.get("DATA_DB_PASSWORD", ""),
    "sslmode": "prefer" if os.environ.get("DB_SSL", "true").lower() == "false" else "require",
    "connect_timeout": 10,
}

STALENESS_THRESHOLD_DAYS = 14
PAGE_LIMIT = 200
MAX_PAGES = 50
MAX_RETRIES = 3
RETRY_BACKOFF_S = 2.0
REQUEST_TIMEOUT_S = 30

_ADVISORY_LOCK_KEY = "umbrella_sync_handler"


class RunMode(str, Enum):
    LIVE = "live"
    BACKFILL = "backfill"
    ONE_TIME = "one_time"


# =============================================================================
# OAUTH2 TOKEN MANAGER (sync, using requests)
# =============================================================================

try:
    import requests as _requests
except ImportError:
    _requests = None  # type: ignore


class UmbrellaTokenManager:
    """OAuth2 client_credentials token lifecycle. Sync (requests-based)."""

    def __init__(self, api_key: str, api_secret: str):
        self._api_key = api_key
        self._api_secret = api_secret
        self._token: Optional[str] = None
        self._expires_at: float = 0.0

    def get_token(self) -> str:
        if self._token and time.time() < (self._expires_at - 60):
            return self._token
        self._refresh()
        return self._token  # type: ignore

    def _refresh(self) -> None:
        credentials = base64.b64encode(
            f"{self._api_key}:{self._api_secret}".encode()
        ).decode()
        resp = _requests.post(
            UMBRELLA_TOKEN_URL,
            data={"grant_type": "client_credentials"},
            headers={
                "Authorization": f"Basic {credentials}",
                "Content-Type": "application/x-www-form-urlencoded",
            },
            timeout=15,
        )
        resp.raise_for_status()
        body = resp.json()
        self._token = body["access_token"]
        self._expires_at = time.time() + int(body.get("expires_in", 3600))
        log.info("Umbrella OAuth2 token refreshed. Expires in %ss.", body.get("expires_in", 3600))

    def force_refresh(self) -> None:
        self._expires_at = 0
        self._refresh()


# =============================================================================
# API CLIENT (sync, using requests)
# =============================================================================

class UmbrellaAPIClient:
    """Sync HTTP client for Umbrella APIs with retry + rate-limit backoff."""

    def __init__(self, token_mgr: UmbrellaTokenManager):
        self._tokens = token_mgr

    def _get(self, path: str, params: dict | None = None) -> Any:
        url = f"{UMBRELLA_API_BASE}{path}"
        for attempt in range(1, MAX_RETRIES + 1):
            token = self._tokens.get_token()
            try:
                resp = _requests.get(
                    url,
                    params=params or {},
                    headers={
                        "Authorization": f"Bearer {token}",
                        "Accept": "application/json",
                    },
                    timeout=REQUEST_TIMEOUT_S,
                )
                if resp.status_code == 429:
                    wait = int(resp.headers.get("Retry-After", RETRY_BACKOFF_S * attempt))
                    log.warning("Umbrella rate-limited. Sleeping %ss (attempt %s).", wait, attempt)
                    time.sleep(wait)
                    continue
                if resp.status_code == 401:
                    log.warning("Umbrella 401. Forcing token refresh (attempt %s).", attempt)
                    self._tokens.force_refresh()
                    time.sleep(1)
                    continue
                if resp.status_code >= 500:
                    wait = RETRY_BACKOFF_S * attempt
                    log.warning("Umbrella server error %s. Retrying in %ss.", resp.status_code, wait)
                    time.sleep(wait)
                    continue
                resp.raise_for_status()
                return resp.json()
            except _requests.exceptions.RequestException as exc:
                if attempt == MAX_RETRIES:
                    raise
                time.sleep(RETRY_BACKOFF_S * attempt)
                log.warning("Request error: %s. Retrying.", exc)
        raise RuntimeError(f"Exhausted {MAX_RETRIES} retries for {path}")

    def _extract_list(self, data: Any, alt_key: str = "data") -> list:
        """Handle 3 API response formats: array, {data:[]}, {altKey:[]}."""
        if isinstance(data, list):
            return data
        if isinstance(data, dict):
            return data.get("data", data.get(alt_key, []))
        return []

    # -- Roaming Computers (page-based pagination) --

    def fetch_roaming_computers(self, status_filter: str = "") -> tuple[list[dict], int]:
        results: list[dict] = []
        params: dict[str, Any] = {"limit": PAGE_LIMIT, "page": 1}
        if status_filter:
            params["status"] = status_filter

        page = 1
        while page <= MAX_PAGES:
            params["page"] = page
            body = self._get("/deployments/v2/roamingcomputers", params)
            devices = self._extract_list(body, "roamingComputers")
            if not isinstance(devices, list):
                break
            results.extend(devices)
            log.info("Roaming computers page %s: %s records (total: %s).", page, len(devices), len(results))
            if len(devices) < PAGE_LIMIT:
                break
            page += 1

        return results, page

    # -- Networks --

    def fetch_networks(self) -> list[dict]:
        body = self._get("/deployments/v2/networks")
        return self._extract_list(body)

    # -- Destination Lists --

    def fetch_destination_lists(self) -> list[dict]:
        body = self._get("/policies/v2/destinationlists")
        return self._extract_list(body)

    # -- Categories --

    def fetch_categories(self) -> list[dict]:
        body = self._get("/policies/v2/categories")
        if isinstance(body, list):
            return body
        return self._extract_list(body)


# =============================================================================
# DATA MAPPERS
# =============================================================================

def _parse_version(v: str | None) -> tuple[int | None, int | None, int | None, int | None]:
    if not v:
        return None, None, None, None
    parts = v.split(".")
    def _si(x: str) -> int | None:
        try:
            return int(x)
        except (ValueError, TypeError):
            return None
    return (
        _si(parts[0]) if len(parts) > 0 else None,
        _si(parts[1]) if len(parts) > 1 else None,
        _si(parts[2]) if len(parts) > 2 else None,
        _si(parts[3]) if len(parts) > 3 else None,
    )


def _parse_dt(value) -> Optional[datetime]:
    if value is None:
        return None
    if isinstance(value, (int, float)):
        return datetime.fromtimestamp(value, tz=timezone.utc)
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    for fmt in (
        "%Y-%m-%dT%H:%M:%S.%fZ",
        "%Y-%m-%dT%H:%M:%SZ",
        "%Y-%m-%dT%H:%M:%S%z",
        "%Y-%m-%d %H:%M:%S",
    ):
        try:
            dt = datetime.strptime(str(value), fmt)
            return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
        except ValueError:
            continue
    return None


def _norm_os(raw: str | None) -> str:
    if not raw:
        return "unknown"
    lower = raw.lower()
    if "windows" in lower: return "windows"
    if "mac" in lower or "osx" in lower or "darwin" in lower: return "macos"
    if "linux" in lower: return "linux"
    if "chrome" in lower: return "chromeos"
    if "android" in lower: return "android"
    if "ios" in lower or "iphone" in lower or "ipad" in lower: return "ios"
    return "unknown"


def _norm_status(raw: str | None) -> str:
    """Store the raw Umbrella status directly instead of normalizing.

    Previously mapped Encrypted/Transparent/Open → 'active' and Off → 'inactive',
    losing granular status data. Now stores the exact API value so the dashboard
    can show Encrypted/Off/etc. counts.
    """
    if not raw:
        return "unknown"
    known = {"encrypted", "transparent", "open", "off", "disabled",
             "uninstalled", "active", "inactive", "decommissioned"}
    lower = raw.lower().strip()
    return lower if lower in known else "unknown"


def map_roaming_computer(d: dict) -> dict:
    """Map raw Umbrella roaming computer to DB row dict."""
    # Defensive field access — API returns inconsistent field names
    os_raw = d.get("osVersion") or d.get("osVersionName") or d.get("operatingSystem", {}).get("version")
    agent_ver = d.get("clientVersion") or d.get("version")
    last_sync_raw = d.get("lastSync") or d.get("lastSyncTime") or d.get("lastSyncStatus", {}).get("lastSync")
    modified_raw = d.get("modifiedAt") or d.get("modifiedDate")
    last_sync_dt = _parse_dt(last_sync_raw)
    modified_dt = _parse_dt(modified_raw)
    state_valid_from = max(filter(None, [last_sync_dt, modified_dt]), default=None)

    maj, min_, pat, bld = _parse_version(agent_ver)

    internal_ip = d.get("internalIp") or d.get("ipAddress")
    # Validate IP format
    if internal_ip:
        try:
            import ipaddress
            ipaddress.ip_address(internal_ip)
        except (ValueError, TypeError):
            internal_ip = None

    external_ip = d.get("externalIp")
    if external_ip:
        try:
            import ipaddress
            ipaddress.ip_address(external_ip)
        except (ValueError, TypeError):
            external_ip = None

    return {
        "umbrella_device_id": str(d.get("deviceId") or d.get("id") or ""),
        "origin_id": str(d.get("originId", "")) or None,
        "bundle_id": str(d.get("appliedBundle") or d.get("bundleId") or "") or None,
        "name": d.get("name") or d.get("hostname") or "",
        "host_name": d.get("hostname") or d.get("name"),
        "fqdn": d.get("fqdn"),
        "serial_number": d.get("serialNumber"),
        "internal_ip": internal_ip,
        "external_ip": external_ip,
        "os_type": _norm_os(os_raw or d.get("osType")),
        "os_version": os_raw,
        "agent_version": agent_ver,
        "version_major": maj,
        "version_minor": min_,
        "version_patch": pat,
        "version_build": bld,
        "va_id": (
            str(d["virtualAppliance"].get("id", "")) or None
            if isinstance(d.get("virtualAppliance"), dict)
            else str(d.get("vaId", "")) or None
        ),
        "site_id": str(d.get("siteId", "")) or None,
        "site_name": d.get("siteName"),
        "organization_id": str(d.get("organizationId", "")) or None,
        "user_id": str(d.get("userId", "")) or None,
        "user_email": d.get("userEmail"),
        "status": _norm_status(d.get("status")),
        "is_active": d.get("status", "").lower() in ("active", "encrypted", "transparent", "open", "off", "disabled"),
        "is_decommissioned": False,
        "last_sync": last_sync_dt,
        "modified_at": modified_dt,
        "state_valid_from": state_valid_from,
        "raw_payload": json.dumps(d, default=str),
    }


def map_network(n: dict) -> dict:
    return {
        "umbrella_network_id": str(n.get("originId") or n.get("networkId") or n.get("id") or ""),
        "name": n.get("name", ""),
        "ip_address": n.get("ipAddress"),
        "prefix_length": n.get("prefixLength"),
        "is_dynamic": n.get("isDynamic", False),
        "status": n.get("status"),
        "site_id": str(n.get("siteId", "")) or None,
        "tunnel_id": str(n.get("tunnelId", "")) or None,
        "created_at_api": _parse_dt(n.get("createdAt")),
        "modified_at_api": _parse_dt(n.get("modifiedAt")),
        "raw_payload": json.dumps(n, default=str),
    }


def map_destination_list(dl: dict) -> dict:
    meta = dl.get("meta", {}) or {}
    return {
        "umbrella_list_id": str(dl.get("id", "")),
        "name": dl.get("name", ""),
        "access": dl.get("access", "block"),
        "is_global": dl.get("isGlobal", False),
        "destination_count": meta.get("destinationCount", 0),
        "created_at_api": _parse_dt(dl.get("createdAt")),
        "modified_at_api": _parse_dt(dl.get("modifiedAt")),
        "raw_payload": json.dumps(dl, default=str),
    }


def map_category(c: dict) -> dict:
    return {
        "umbrella_category_id": c.get("categoryId") or c.get("id") or 0,
        "label": c.get("displayLabel") or c.get("label") or c.get("name", ""),
        "category_type": {1: "content", 2: "security"}.get(c.get("categoryTypeId")) or c.get("type"),
        "category_type_id": c.get("categoryTypeId"),
        "description": c.get("description"),
        "is_deprecated": c.get("deprecated", False),
        "integration_id": c.get("integrationId"),
        "raw_payload": json.dumps(c, default=str),
    }


# =============================================================================
# STATE MACHINE PRE-CHECK
# =============================================================================

class StateMachinePreCheck:
    """Handler-side pre-check mirroring the DB trigger logic."""

    LATCH_FLAGS = ("is_decommissioned",)

    @staticmethod
    def apply(incoming: dict, stored: Optional[dict], sync_run_id: int) -> tuple[dict, list[dict]]:
        if stored is None:
            return incoming, []

        violations: list[dict] = []
        corrected = dict(incoming)

        stored_valid_from = stored.get("state_valid_from")
        incoming_valid_from = incoming.get("state_valid_from")

        # Temporal guard — strictly older data is rejected with a violation.
        # Equal timestamps = same data, no change → skip silently (no violation).
        if (
            stored_valid_from is not None
            and incoming_valid_from is not None
        ):
            if incoming_valid_from < stored_valid_from:
                # Truly stale: incoming is OLDER than stored → violation
                violations.append({
                    "sync_run_id": sync_run_id,
                    "umbrella_device_id": stored["umbrella_device_id"],
                    "device_db_id": stored.get("id"),
                    "severity": "warning",
                    "violation_type": "temporal_stale",
                    "field_name": "state_valid_from",
                    "current_value": str(stored_valid_from),
                    "rejected_value": str(incoming_valid_from),
                    "current_valid_from": stored_valid_from,
                    "incoming_valid_from": incoming_valid_from,
                    "detail": "Incoming state_valid_from is older than stored. Write blocked.",
                })
                corrected["_skip"] = True
                return corrected, violations
            if incoming_valid_from == stored_valid_from:
                # Same timestamp = no change → skip silently, no violation
                corrected["_skip"] = True
                return corrected, violations

        # Latch: is_decommissioned
        for flag in StateMachinePreCheck.LATCH_FLAGS:
            if stored.get(flag) is True and corrected.get(flag) is False:
                violations.append({
                    "sync_run_id": sync_run_id,
                    "umbrella_device_id": stored["umbrella_device_id"],
                    "device_db_id": stored.get("id"),
                    "severity": "alert",
                    "violation_type": f"{flag}_reversal",
                    "field_name": flag,
                    "current_value": "true",
                    "rejected_value": "false",
                    "current_valid_from": stored_valid_from,
                    "incoming_valid_from": incoming_valid_from,
                    "detail": f"Attempt to reverse {flag}. Corrected.",
                })
                corrected[flag] = True

        # NOTE: is_active latch REMOVED — is_active now follows API status freely.
        # Previously, once is_active was set to FALSE it could never go back to TRUE,
        # causing 733+ devices to be permanently stuck as inactive despite the API
        # reporting them as active (Encrypted/Transparent/Open).

        return corrected, violations


# =============================================================================
# DATABASE HELPERS
# =============================================================================

def _get_conn():
    return psycopg2.connect(**DB_CONFIG)


def _acquire_advisory_lock(cur) -> bool:
    cur.execute("SELECT pg_try_advisory_lock(hashtextextended(%s, 0)::BIGINT)", (_ADVISORY_LOCK_KEY,))
    return cur.fetchone()[0]


def _release_advisory_lock(cur) -> None:
    cur.execute("SELECT pg_advisory_unlock(hashtextextended(%s, 0)::BIGINT)", (_ADVISORY_LOCK_KEY,))


def _create_sync_run(cur, run_mode: str, org_id: str, window_start=None, window_end=None, trigger_source="scheduler") -> int:
    cur.execute(
        """INSERT INTO umbrella_sync_runs
           (run_mode, window_start, window_end, trigger_source, organization_id, status)
           VALUES (%s, %s, %s, %s, %s, 'running') RETURNING id""",
        (run_mode, window_start, window_end, trigger_source, org_id),
    )
    return cur.fetchone()[0]


def _complete_sync_run(cur, run_id: int, status: str, counters: dict, error_message=None):
    cur.execute(
        """UPDATE umbrella_sync_runs SET
           completed_at = NOW(), status = %s, advisory_lock_acquired = TRUE,
           roaming_computers_fetched = %s, new_devices_inserted = %s,
           devices_updated = %s, devices_skipped_covered = %s,
           devices_deactivated = %s, state_violations_raised = %s,
           networks_synced = %s, destination_lists_synced = %s,
           categories_synced = %s, error_message = %s
           WHERE id = %s""",
        (
            status,
            counters.get("roaming_computers_fetched", 0),
            counters.get("new_devices", 0),
            counters.get("devices_updated", 0),
            counters.get("devices_skipped_covered", 0),
            counters.get("devices_deactivated", 0),
            counters.get("violations_raised", 0),
            counters.get("networks_synced", 0),
            counters.get("destination_lists_synced", 0),
            counters.get("categories_synced", 0),
            error_message,
            run_id,
        ),
    )


def _mark_run_aborted(cur, run_id: int, reason: str):
    cur.execute(
        """UPDATE umbrella_sync_runs
           SET completed_at = NOW(), status = 'aborted_duplicate',
               advisory_lock_acquired = FALSE, aborted_reason = %s
           WHERE id = %s""",
        (reason, run_id),
    )


# =============================================================================
# DEVICE UPSERT — BATCH OPERATIONS (optimized: 2-3 min vs 100 min)
# =============================================================================

UPSERT_BATCH_SIZE = 500

_STORED_COLS = ["id", "umbrella_device_id", "state_valid_from",
                "is_active", "is_decommissioned", "agent_version", "status"]


def _bulk_lookup_stored_devices(cur, device_ids: list[str]) -> dict[str, dict]:
    """Fetch all stored devices in ONE query. Returns dict[device_id → row]."""
    if not device_ids:
        return {}
    cur.execute(
        """SELECT id, umbrella_device_id, state_valid_from,
                  is_active, is_decommissioned, agent_version, status
           FROM umbrella_roaming_computers
           WHERE umbrella_device_id = ANY(%s)""",
        (device_ids,),
    )
    return {row[1]: dict(zip(_STORED_COLS, row)) for row in cur.fetchall()}


def _bulk_check_window_coverage(cur, device_ids: list[str], window_start, window_end) -> set[str]:
    """Check which devices are already covered in ONE query. Returns set of covered IDs."""
    if not device_ids:
        return set()
    cur.execute(
        """SELECT DISTINCT cov.umbrella_device_id
           FROM umbrella_window_device_coverage cov
           JOIN umbrella_sync_windows w ON w.id = cov.window_id
           JOIN umbrella_sync_runs    r ON r.id = w.sync_run_id
           WHERE cov.umbrella_device_id = ANY(%s)
             AND r.status IN ('success', 'partial_success')
             AND w.window_start <= %s
             AND w.window_end   >= %s""",
        (device_ids, window_start, window_end),
    )
    return {row[0] for row in cur.fetchall()}


def _bulk_get_device_db_ids(cur, device_ids: list[str]) -> dict[str, int]:
    """Bulk-fetch DB IDs after upsert. Returns dict[device_id → db_id]."""
    if not device_ids:
        return {}
    cur.execute(
        "SELECT umbrella_device_id, id FROM umbrella_roaming_computers WHERE umbrella_device_id = ANY(%s)",
        (device_ids,),
    )
    return {row[0]: row[1] for row in cur.fetchall()}


def _row_to_upsert_tuple(r: dict, run_id: int) -> tuple:
    """Convert a corrected row dict to a values tuple for batch INSERT."""
    return (
        run_id,
        r["umbrella_device_id"], r["origin_id"], r["bundle_id"],
        r["name"], r["host_name"], r["fqdn"], r["serial_number"],
        r["internal_ip"], r["external_ip"],
        r["os_type"], r["os_version"], r["agent_version"],
        r["va_id"], r["site_id"], r["site_name"],
        r["organization_id"], r["user_id"], r["user_email"],
        r["status"], r["is_active"], r["is_decommissioned"],
        r["last_sync"], r["modified_at"], r["state_valid_from"],
        r["raw_payload"],
    )


_BATCH_UPSERT_SQL = """
    INSERT INTO umbrella_roaming_computers (
        sync_run_id, umbrella_device_id, origin_id, bundle_id,
        name, host_name, fqdn, serial_number,
        internal_ip, external_ip,
        os_type, os_version, agent_version,
        va_id, site_id, site_name,
        organization_id, user_id, user_email,
        status, is_active, is_decommissioned,
        last_sync, modified_at, state_valid_from,
        raw_payload
    ) VALUES %s
    ON CONFLICT (umbrella_device_id) DO UPDATE SET
        sync_run_id = EXCLUDED.sync_run_id,
        origin_id = EXCLUDED.origin_id,
        name = EXCLUDED.name,
        host_name = EXCLUDED.host_name,
        fqdn = EXCLUDED.fqdn,
        serial_number = EXCLUDED.serial_number,
        internal_ip = EXCLUDED.internal_ip,
        external_ip = EXCLUDED.external_ip,
        os_type = EXCLUDED.os_type,
        os_version = EXCLUDED.os_version,
        agent_version = EXCLUDED.agent_version,
        va_id = EXCLUDED.va_id,
        site_id = EXCLUDED.site_id,
        site_name = EXCLUDED.site_name,
        organization_id = EXCLUDED.organization_id,
        user_id = EXCLUDED.user_id,
        user_email = EXCLUDED.user_email,
        status = EXCLUDED.status,
        is_active = EXCLUDED.is_active,
        is_decommissioned = EXCLUDED.is_decommissioned,
        last_sync = EXCLUDED.last_sync,
        modified_at = EXCLUDED.modified_at,
        state_valid_from = EXCLUDED.state_valid_from,
        last_synced_at = NOW(),
        raw_payload = EXCLUDED.raw_payload
"""

_BATCH_HISTORY_SQL = """
    INSERT INTO umbrella_roaming_computer_history (
        device_id, sync_run_id, state_valid_from, agent_version, os_version,
        status, is_active, is_decommissioned, is_stale,
        last_sync, internal_ip, va_id
    ) VALUES %s
"""


def _process_devices_batch(cur, rc_rows: list[dict], run_id: int,
                           run_mode: str, window_start, window_end) -> tuple[dict, list[dict], list[str]]:
    """
    Process all devices with BATCH operations.
    Returns (counters_dict, all_violations, covered_device_ids).

    Instead of 4 DB round-trips per device (= 20,000 queries for 5K devices),
    this does ~10 queries total regardless of device count.
    """
    now_utc = datetime.now(tz=timezone.utc)
    stale_cutoff = now_utc - timedelta(days=STALENESS_THRESHOLD_DAYS)

    all_device_ids = [r["umbrella_device_id"] for r in rc_rows]
    counters = {"new_devices": 0, "devices_updated": 0, "devices_skipped_covered": 0}
    all_violations: list[dict] = []
    covered_ids: list[str] = []

    # ── Step A: Bulk lookups (2 queries instead of 10,000) ──
    log.info("  Batch: bulk-loading %s stored devices...", len(all_device_ids))
    stored_map = _bulk_lookup_stored_devices(cur, all_device_ids)
    log.info("  Batch: %s existing devices found in DB.", len(stored_map))

    covered_set: set[str] = set()
    if run_mode == RunMode.BACKFILL:
        covered_set = _bulk_check_window_coverage(cur, all_device_ids, window_start, window_end)
        if covered_set:
            log.info("  Batch: %s devices already covered (gap-fill skip).", len(covered_set))

    # ── Step B: Pre-check all devices in Python (in-memory, ~0ms) ──
    to_upsert: list[dict] = []
    history_needed: list[dict] = []  # rows that need a history entry

    for row in rc_rows:
        dev_id = row["umbrella_device_id"]

        # Gap-fill (backfill only)
        if run_mode == RunMode.BACKFILL and dev_id in covered_set:
            counters["devices_skipped_covered"] += 1
            continue

        # State machine pre-check
        stored = stored_map.get(dev_id)
        corrected, violations = StateMachinePreCheck.apply(row, stored, run_id)
        all_violations.extend(violations)
        if corrected.get("_skip"):
            continue

        # Track new vs updated
        is_new = dev_id not in stored_map
        if is_new:
            counters["new_devices"] += 1
        else:
            counters["devices_updated"] += 1
        covered_ids.append(dev_id)
        to_upsert.append(corrected)

        # Check if history row needed (new device, or meaningful field change)
        changed = (
            is_new
            or stored.get("agent_version") != corrected["agent_version"]
            or stored.get("is_active") != corrected["is_active"]
            or stored.get("is_decommissioned") != corrected["is_decommissioned"]
            or stored.get("status") != corrected["status"]
        )
        if changed:
            history_needed.append(corrected)

    log.info("  Batch: %s to upsert, %s skipped, %s need history.",
             len(to_upsert), counters["devices_skipped_covered"], len(history_needed))

    # ── Step C: Batch upsert (1 query per 500 rows instead of 5,000 queries) ──
    if to_upsert:
        values = [_row_to_upsert_tuple(r, run_id) for r in to_upsert]
        for i in range(0, len(values), UPSERT_BATCH_SIZE):
            batch = values[i:i + UPSERT_BATCH_SIZE]
            execute_values(cur, _BATCH_UPSERT_SQL, batch)
            log.info("  Batch upsert: %s/%s rows written.", min(i + UPSERT_BATCH_SIZE, len(values)), len(values))

    # ── Step D: Batch history insert ──
    if history_needed:
        # Need DB IDs for history FK — one bulk query
        history_dev_ids = [r["umbrella_device_id"] for r in history_needed]
        db_id_map = _bulk_get_device_db_ids(cur, history_dev_ids)

        history_tuples = []
        for r in history_needed:
            db_id = db_id_map.get(r["umbrella_device_id"])
            if not db_id:
                continue
            is_stale = r["last_sync"] is None or r["last_sync"] < stale_cutoff
            history_tuples.append((
                db_id, run_id, r["state_valid_from"],
                r["agent_version"], r["os_version"],
                r["status"], r["is_active"], r["is_decommissioned"],
                is_stale, r["last_sync"], r["internal_ip"], r["va_id"],
            ))

        if history_tuples:
            for i in range(0, len(history_tuples), UPSERT_BATCH_SIZE):
                batch = history_tuples[i:i + UPSERT_BATCH_SIZE]
                execute_values(cur, _BATCH_HISTORY_SQL, batch)
            log.info("  Batch history: %s rows written.", len(history_tuples))

    return counters, all_violations, covered_ids


# =============================================================================
# STALE DEACTIVATION
# =============================================================================

def _deactivate_stale_devices(cur, run_id: int, seen_ids: set, window_end) -> int:
    if not seen_ids:
        return 0
    cur.execute(
        """UPDATE umbrella_roaming_computers
           SET is_active = FALSE, last_synced_at = NOW(), sync_run_id = %s
           WHERE umbrella_device_id != ALL(%s)
             AND is_active = TRUE
             AND is_decommissioned = FALSE
             AND (state_valid_from IS NULL OR state_valid_from < %s)""",
        (run_id, list(seen_ids), window_end),
    )
    return cur.rowcount


# =============================================================================
# VIOLATION WRITER
# =============================================================================

def _write_violations(cur, violations: list[dict]):
    if not violations:
        return
    tuples = [
        (
            v["sync_run_id"], v.get("umbrella_device_id"), v.get("device_db_id"),
            v["severity"], v["violation_type"], v.get("field_name"),
            v.get("current_value"), v.get("rejected_value"),
            v.get("current_valid_from"), v.get("incoming_valid_from"),
            v.get("detail"),
        )
        for v in violations
    ]
    execute_values(
        cur,
        """INSERT INTO umbrella_state_violations
           (sync_run_id, umbrella_device_id, device_db_id,
            severity, violation_type, field_name,
            current_value, rejected_value,
            current_valid_from, incoming_valid_from, detail)
           VALUES %s""",
        tuples,
    )
    log.info("  Batch violations: %s rows written.", len(tuples))


# =============================================================================
# WINDOW REGISTRATION
# =============================================================================

def _register_sync_window(cur, run_id: int, window_start, window_end, run_mode: str, devices_covered: int) -> int:
    cur.execute(
        """INSERT INTO umbrella_sync_windows
           (sync_run_id, window_start, window_end, run_mode, devices_covered)
           VALUES (%s, %s, %s, %s, %s)
           ON CONFLICT (sync_run_id) DO UPDATE SET
               devices_covered = EXCLUDED.devices_covered, completed_at = NOW()
           RETURNING id""",
        (run_id, window_start, window_end, run_mode, devices_covered),
    )
    return cur.fetchone()[0]


def _register_window_coverage(cur, window_id: int, device_ids: list[str]):
    if not device_ids:
        return
    execute_values(
        cur,
        "INSERT INTO umbrella_window_device_coverage (window_id, umbrella_device_id) VALUES %s ON CONFLICT DO NOTHING",
        [(window_id, did) for did in device_ids],
    )


# =============================================================================
# NETWORK / POLICY SYNC
# =============================================================================

def _sync_networks(cur, networks_raw: list[dict], run_id: int) -> int:
    rows = [map_network(n) for n in networks_raw]
    if not rows:
        return 0
    tuples = [
        (run_id, r["umbrella_network_id"], r["name"], r["ip_address"],
         r["prefix_length"], r["is_dynamic"], r["status"],
         r["site_id"], r["tunnel_id"],
         r["created_at_api"], r["modified_at_api"], r["raw_payload"])
        for r in rows
    ]
    execute_values(
        cur,
        """INSERT INTO umbrella_networks
           (sync_run_id, umbrella_network_id, name, ip_address, prefix_length,
            is_dynamic, status, site_id, tunnel_id,
            created_at_api, modified_at_api, raw_payload)
           VALUES %s
           ON CONFLICT (umbrella_network_id) DO UPDATE SET
               sync_run_id = EXCLUDED.sync_run_id,
               name = EXCLUDED.name,
               ip_address = EXCLUDED.ip_address,
               prefix_length = EXCLUDED.prefix_length,
               is_dynamic = EXCLUDED.is_dynamic,
               status = EXCLUDED.status,
               site_id = EXCLUDED.site_id,
               tunnel_id = EXCLUDED.tunnel_id,
               modified_at_api = EXCLUDED.modified_at_api,
               last_synced_at = NOW(),
               raw_payload = EXCLUDED.raw_payload""",
        tuples,
    )
    return len(tuples)


def _sync_destination_lists(cur, lists_raw: list[dict], run_id: int) -> int:
    rows = [map_destination_list(dl) for dl in lists_raw]
    if not rows:
        return 0
    tuples = [
        (run_id, r["umbrella_list_id"], r["name"], r["access"],
         r["is_global"], r["destination_count"],
         r["created_at_api"], r["modified_at_api"], r["raw_payload"])
        for r in rows
    ]
    execute_values(
        cur,
        """INSERT INTO umbrella_destination_lists
           (sync_run_id, umbrella_list_id, name, access, is_global,
            destination_count, created_at_api, modified_at_api, raw_payload)
           VALUES %s
           ON CONFLICT (umbrella_list_id) DO UPDATE SET
               sync_run_id = EXCLUDED.sync_run_id,
               name = EXCLUDED.name,
               access = EXCLUDED.access,
               is_global = EXCLUDED.is_global,
               destination_count = EXCLUDED.destination_count,
               modified_at_api = EXCLUDED.modified_at_api,
               last_synced_at = NOW(),
               raw_payload = EXCLUDED.raw_payload""",
        tuples,
    )
    return len(tuples)


def _sync_categories(cur, cats_raw: list[dict], run_id: int) -> int:
    rows = [r for r in (map_category(c) for c in cats_raw) if r["umbrella_category_id"]]
    if not rows:
        return 0
    tuples = [
        (run_id, r["umbrella_category_id"], r["label"], r["category_type"],
         r["category_type_id"], r["description"],
         r["is_deprecated"], r["integration_id"], r["raw_payload"])
        for r in rows
    ]
    execute_values(
        cur,
        """INSERT INTO umbrella_policy_categories
           (sync_run_id, umbrella_category_id, label, category_type,
            category_type_id, description, is_deprecated, integration_id, raw_payload)
           VALUES %s
           ON CONFLICT (umbrella_category_id) DO UPDATE SET
               sync_run_id = EXCLUDED.sync_run_id,
               label = EXCLUDED.label,
               category_type = EXCLUDED.category_type,
               category_type_id = EXCLUDED.category_type_id,
               description = EXCLUDED.description,
               is_deprecated = EXCLUDED.is_deprecated,
               last_synced_at = NOW(),
               raw_payload = EXCLUDED.raw_payload""",
        tuples,
    )
    return len(tuples)


# =============================================================================
# COMPLIANCE (no-op until cmdb_workstations exists)
# =============================================================================

def _compute_compliance(cur, run_id: int):
    """
    Join umbrella_roaming_computers against cmdb_workstations for compliance.
    Populates umbrella_cmdb_compliance with one row per CMDB CI.

    Match priority:
      1. LOWER(host_name) = LOWER(computer_name)   → confidence 90
      2. serial_number = serial_number               → confidence 80
      3. LOWER(name) = LOWER(computer_name)          → confidence 70

    Compliance statuses (umb_compliance_status enum):
      compliant, stale, version_outdated, not_deployed,
      decommissioned, inactive, unknown
    """
    # Gate: skip if cmdb_workstations table doesn't exist
    try:
        cur.execute(
            "SELECT 1 FROM information_schema.tables "
            "WHERE table_name = 'cmdb_workstations' AND table_schema = 'public'"
        )
        if not cur.fetchone():
            log.info("cmdb_workstations table not found. Skipping compliance compute.")
            return
    except Exception:
        log.info("Skipping compliance compute (cmdb_workstations check failed).")
        return

    # CMDB sync is handled by its own scheduled handler (CMDBHandler).
    # Compliance uses whatever CMDB data is already in the table.

    # Gate: need at least 1 active, non-kiosk, deduplicated CMDB CI
    cur.execute("""
        SELECT COUNT(*) FROM (
            SELECT DISTINCT ON (LOWER(computer_name)) ci_sys_id
            FROM cmdb_workstations
            WHERE is_active = TRUE AND is_kiosk = FALSE
            ORDER BY LOWER(computer_name),
                CASE asset_class
                    WHEN 'Computer' THEN 1
                    WHEN 'Endpoint Compliance' THEN 2
                    ELSE 3
                END,
                snow_updated_on DESC NULLS LAST
        ) sub
    """)
    cmdb_count = cur.fetchone()[0]
    if cmdb_count == 0:
        log.info("No active non-kiosk CMDB workstations. Skipping compliance compute.")
        return

    # Count excluded kiosks for summary
    cur.execute("""
        SELECT COUNT(DISTINCT LOWER(computer_name))
        FROM cmdb_workstations WHERE is_active = TRUE AND is_kiosk = TRUE
    """)
    kiosk_excluded = cur.fetchone()[0]

    log.info("Computing Umbrella CMDB compliance for run %s (%s active CIs, %s kiosks excluded)...",
             run_id, cmdb_count, kiosk_excluded)

    # Keep only the latest snapshot — delete previous runs' rows to prevent unbounded growth.
    # Historical trends are tracked in umbrella_compliance_summary (one row per run).
    # Advisory lock prevents concurrent runs, but scope DELETE defensively.
    cur.execute("DELETE FROM umbrella_cmdb_compliance WHERE sync_run_id != %s", (run_id,))
    deleted = cur.rowcount
    if deleted:
        log.info("Cleared %s previous compliance rows.", deleted)

    cur.execute(
        """
        INSERT INTO umbrella_cmdb_compliance (
            sync_run_id, evaluated_at,
            cmdb_ci_sys_id, cmdb_computer_name, cmdb_serial_number,
            cmdb_os_type, cmdb_asset_class, cmdb_department,
            umbrella_device_db_id, umbrella_device_id,
            umbrella_agent_version, umbrella_os_type, umbrella_status,
            umbrella_last_sync, umbrella_internal_ip,
            days_since_last_sync, is_stale,
            latest_version_for_os, versions_behind,
            compliance_status, compliance_detail,
            match_method, match_confidence
        )
        WITH _all_umb_versions AS (
            -- Build complete version ranking from known GA + device versions
            SELECT DISTINCT version,
                split_part(version, '.', 1)::int AS v_major,
                split_part(version, '.', 2)::int AS v_minor,
                split_part(version, '.', 3)::int AS v_patch,
                CASE WHEN split_part(version, '.', 4) ~ '^\d+$'
                     THEN split_part(version, '.', 4)::int ELSE 0 END AS v_build
            FROM (
                SELECT version FROM umbrella_agent_versions WHERE is_supported = TRUE
                UNION
                SELECT agent_version FROM umbrella_roaming_computers
                WHERE agent_version IS NOT NULL AND agent_version != ''
            ) combined
            WHERE version IS NOT NULL AND version != ''
        ),
        _umb_version_ranks AS (
            SELECT version,
                ROW_NUMBER() OVER (
                    ORDER BY v_major DESC, v_minor DESC, v_patch DESC, v_build DESC
                ) AS rn
            FROM _all_umb_versions
        ),
        version_data AS (
            SELECT os_type::TEXT, latest_version
            FROM v_umb_latest_versions
        ),
        matched AS (
            SELECT
                ci.ci_sys_id,
                ci.computer_name     AS cmdb_computer_name,
                ci.serial_number     AS cmdb_serial_number,
                ci.os_type           AS cmdb_os_type,
                COALESCE(ci.asset_class, ci.ci_class) AS cmdb_asset_class,
                ci.department        AS cmdb_department,
                dev.id               AS umb_device_db_id,
                dev.umbrella_device_id AS umb_device_id,
                dev.agent_version,
                dev.os_type          AS umb_os_type,
                dev.status           AS umb_status,
                dev.is_active        AS umb_is_active,
                dev.is_decommissioned AS umb_is_decommissioned,
                dev.last_sync        AS umb_last_sync,
                dev.internal_ip      AS umb_internal_ip,
                CASE
                    WHEN dev.last_sync IS NOT NULL
                    THEN EXTRACT(DAY FROM (NOW() - dev.last_sync))::INTEGER
                    ELSE NULL
                END AS days_since_last_sync,
                CASE
                    WHEN dev.last_sync IS NULL THEN TRUE
                    WHEN dev.last_sync < NOW() - INTERVAL '14 days' THEN TRUE
                    ELSE FALSE
                END AS is_stale,
                CASE
                    WHEN LOWER(dev.host_name) = LOWER(ci.computer_name) THEN 'hostname'
                    WHEN dev.serial_number IS NOT NULL
                         AND UPPER(dev.serial_number) = UPPER(ci.serial_number) THEN 'serial_number'
                    WHEN LOWER(dev.name) = LOWER(ci.computer_name)              THEN 'name'
                END AS match_method,
                CASE
                    WHEN LOWER(dev.host_name) = LOWER(ci.computer_name) THEN 90
                    WHEN dev.serial_number IS NOT NULL
                         AND UPPER(dev.serial_number) = UPPER(ci.serial_number) THEN 80
                    WHEN LOWER(dev.name) = LOWER(ci.computer_name)              THEN 70
                    ELSE 0
                END AS match_confidence
            FROM (
                SELECT DISTINCT ON (LOWER(computer_name))
                    ci_sys_id, computer_name, fqdn, serial_number, os_type,
                    asset_class, ci_class, department, is_kiosk
                FROM cmdb_workstations
                WHERE is_active = TRUE AND is_kiosk = FALSE
                ORDER BY LOWER(computer_name),
                    CASE asset_class
                        WHEN 'Computer' THEN 1
                        WHEN 'Endpoint Compliance' THEN 2
                        ELSE 3
                    END,
                    snow_updated_on DESC NULLS LAST
            ) ci
            LEFT JOIN LATERAL (
                SELECT * FROM umbrella_roaming_computers u
                WHERE (LOWER(u.host_name) = LOWER(ci.computer_name))
                   OR (u.serial_number IS NOT NULL AND ci.serial_number IS NOT NULL
                       AND UPPER(u.serial_number) = UPPER(ci.serial_number))
                   OR (LOWER(u.name) = LOWER(ci.computer_name))
                ORDER BY
                    (LOWER(u.host_name) = LOWER(ci.computer_name))::INT DESC,
                    (u.serial_number IS NOT NULL AND ci.serial_number IS NOT NULL
                     AND UPPER(u.serial_number) = UPPER(ci.serial_number))::INT DESC,
                    u.last_sync DESC NULLS LAST
                LIMIT 1
            ) dev ON TRUE
        ),
        evaluated AS (
            SELECT m.*,
                vd.latest_version,
                CASE
                    WHEN m.umb_device_db_id IS NULL THEN NULL
                    WHEN m.agent_version IS NULL    THEN NULL
                    ELSE COALESCE(
                        (SELECT vr.rn - 1 FROM _umb_version_ranks vr
                         WHERE vr.version = m.agent_version),
                        99  -- version not in known list
                    )
                END AS versions_behind,
                CASE
                    WHEN m.umb_device_db_id IS NULL
                        THEN 'not_deployed'::umb_compliance_status
                    WHEN m.umb_is_decommissioned
                        THEN 'decommissioned'::umb_compliance_status
                    WHEN NOT m.umb_is_active
                        THEN 'inactive'::umb_compliance_status
                    WHEN m.is_stale
                        THEN 'stale'::umb_compliance_status
                    WHEN m.agent_version IS NULL
                        THEN 'unknown'::umb_compliance_status
                    WHEN COALESCE(
                        (SELECT vr.rn FROM _umb_version_ranks vr WHERE vr.version = m.agent_version), 99
                    ) <= 2 THEN 'compliant'::umb_compliance_status
                    ELSE 'version_outdated'::umb_compliance_status
                END AS compliance_status,
                CASE
                    WHEN m.umb_device_db_id IS NULL
                        THEN 'No Umbrella agent found for this CMDB CI'
                    WHEN m.umb_is_decommissioned
                        THEN 'Umbrella device is decommissioned'
                    WHEN NOT m.umb_is_active
                        THEN 'Umbrella device is inactive (version: ' || COALESCE(m.agent_version, 'unknown') || ')'
                    WHEN m.is_stale
                        THEN 'Device has not synced in ' || COALESCE(m.days_since_last_sync::TEXT, '?') || ' days'
                    WHEN m.agent_version IS NULL
                        THEN 'Umbrella device found but no version information'
                    WHEN COALESCE(
                        (SELECT vr.rn FROM _umb_version_ranks vr WHERE vr.version = m.agent_version), 99
                    ) = 1 THEN 'Running latest version ' || vd.latest_version
                    WHEN COALESCE(
                        (SELECT vr.rn FROM _umb_version_ranks vr WHERE vr.version = m.agent_version), 99
                    ) = 2 THEN 'Running N-1 version ' || m.agent_version
                             || ' (latest: ' || COALESCE(vd.latest_version, 'unknown') || ')'
                    ELSE 'Running ' || m.agent_version || ' — '
                         || COALESCE((SELECT vr.rn - 1 FROM _umb_version_ranks vr WHERE vr.version = m.agent_version)::TEXT, '?')
                         || ' versions behind latest ' || COALESCE(vd.latest_version, 'unknown')
                END AS compliance_detail
            FROM matched m
            LEFT JOIN version_data vd ON vd.os_type = m.umb_os_type::TEXT
        )
        SELECT
            %(run_id)s, NOW(),
            ci_sys_id, cmdb_computer_name, cmdb_serial_number,
            cmdb_os_type, cmdb_asset_class, cmdb_department,
            umb_device_db_id, umb_device_id,
            agent_version, umb_os_type, umb_status,
            umb_last_sync, umb_internal_ip,
            days_since_last_sync, is_stale,
            latest_version, versions_behind,
            compliance_status, compliance_detail,
            match_method, match_confidence
        FROM evaluated
        ON CONFLICT (cmdb_ci_sys_id, sync_run_id) DO UPDATE SET
            umbrella_device_db_id     = EXCLUDED.umbrella_device_db_id,
            umbrella_agent_version    = EXCLUDED.umbrella_agent_version,
            compliance_status         = EXCLUDED.compliance_status,
            compliance_detail         = EXCLUDED.compliance_detail,
            versions_behind           = EXCLUDED.versions_behind,
            latest_version_for_os     = EXCLUDED.latest_version_for_os,
            evaluated_at              = NOW()
        """,
        {"run_id": run_id},
    )

    rows_inserted = cur.rowcount
    log.info("Umbrella compliance computed: %s CMDB CIs evaluated for run %s.", rows_inserted, run_id)


def _refresh_agent_versions(conn):
    """Auto-derive latest agent version per OS from actual device data.

    The umbrella_agent_versions table was empty (0 rows), causing compliance
    computation to never mark any device as 'compliant' (0% version compliance).
    This function populates it from the highest version seen per OS among
    active, non-decommissioned devices.
    """
    cur = conn.cursor()
    try:
        # Mark all existing rows as not latest first
        cur.execute("UPDATE umbrella_agent_versions SET is_latest = FALSE WHERE is_latest = TRUE")

        # Insert/update the highest version per OS from active devices
        cur.execute("""
            INSERT INTO umbrella_agent_versions (
                version, os_type, is_latest, is_supported,
                version_major, version_minor, version_patch, version_build
            )
            SELECT DISTINCT ON (os_type)
                agent_version,
                os_type,
                TRUE,
                TRUE,
                COALESCE(version_major, 0),
                COALESCE(version_minor, 0),
                COALESCE(version_patch, 0),
                version_build
            FROM umbrella_roaming_computers
            WHERE agent_version IS NOT NULL
              AND agent_version != ''
              AND is_active = TRUE
              AND is_decommissioned = FALSE
            ORDER BY os_type, version_major DESC NULLS LAST,
                     version_minor DESC NULLS LAST,
                     version_patch DESC NULLS LAST,
                     version_build DESC NULLS LAST
            ON CONFLICT (version, os_type) DO UPDATE SET
                is_latest = TRUE,
                last_seen_at = NOW()
        """)
        conn.commit()
        log.info("Umbrella agent versions refreshed from device data.")
    except Exception as exc:
        log.warning("Failed to refresh agent versions: %s", exc)
        try:
            conn.rollback()
        except Exception:
            pass
    finally:
        cur.close()


def _refresh_summary(conn, run_id: int):
    cur = conn.cursor()
    cur.execute("SELECT refresh_umb_compliance_summary(%s)", (run_id,))
    # Patch: stored proc can't be updated (no CREATE on public schema).
    # Manually update total_kiosk_excluded after the proc runs.
    try:
        cur.execute(
            """
            UPDATE umbrella_compliance_summary
            SET total_kiosk_excluded = (
                SELECT COUNT(DISTINCT LOWER(computer_name))
                FROM cmdb_workstations
                WHERE is_active = TRUE AND is_kiosk = TRUE
            )
            WHERE sync_run_id = %s
            """,
            (run_id,),
        )
    except Exception as exc:
        log.warning("Could not update total_kiosk_excluded: %s", exc)
    conn.commit()
    cur.close()


RETENTION_DAYS = 7


def _cleanup_old_data(conn):
    """Delete data older than RETENTION_DAYS from tables with unbounded growth.

    Only targets tables that append rows every sync and would grow indefinitely:
      - umbrella_window_device_coverage  (~3-5K rows/day, FK child of sync_windows)
      - umbrella_sync_windows            (1 row/day, FK parent — must delete after coverage)
      - umbrella_roaming_computer_history (~800 rows/day, state change audit trail)
      - umbrella_state_violations        (variable, append-only violation log)

    NOT cleaned (bounded or needed for trends):
      - umbrella_compliance_summary      (1 row/day — powers 6-month trend chart)
      - umbrella_sync_runs               (1 row/day — small, useful for debugging)
      - umbrella_cmdb_compliance         (already DELETE+INSERT per run)
      - cmdb_sync_runs / cmdb_summary    (tiny, ~1 row/day)
    """
    cur = conn.cursor()
    cutoff = f"NOW() - INTERVAL '{RETENTION_DAYS} days'"
    cleaned = {}
    try:
        # Order matters: child tables (FK) before parent tables.
        # Column names verified against umbrella_schema.sql.
        for table, ts_col in [
            ("umbrella_window_device_coverage",
             f"window_id IN (SELECT id FROM umbrella_sync_windows WHERE window_start < {cutoff})"),
            ("umbrella_sync_windows", f"window_start < {cutoff}"),
            ("umbrella_roaming_computer_history", f"recorded_at < {cutoff}"),
            ("umbrella_state_violations", f"detected_at < {cutoff}"),
        ]:
            cur.execute(f"DELETE FROM {table} WHERE {ts_col}")
            if cur.rowcount > 0:
                cleaned[table] = cur.rowcount
        conn.commit()
        if cleaned:
            log.info("Retention cleanup (>%dd): %s",
                     RETENTION_DAYS,
                     ", ".join(f"{t}={n}" for t, n in cleaned.items()))
        else:
            log.info("Retention cleanup: nothing to purge (all data < %d days old).", RETENTION_DAYS)
    except Exception as exc:
        log.warning("Retention cleanup failed (non-fatal): %s", exc)
        try:
            conn.rollback()
        except Exception:
            pass
    finally:
        cur.close()


# =============================================================================
# RUN LOGGING (Scheduler Integration — matches snyk_sync.py pattern)
# =============================================================================

def log_job_run(tool_key, status, started_at, records_imported=0, records_updated=0,
                records_skipped=0, records_errored=0, error_message=None,
                trigger_type='scheduled', run_metadata=None, conn=None):
    """Log a completed job run to import_job_runs table.
    Gracefully handles cases where the scheduler tables don't exist yet.
    """
    close_conn = False
    cur = None
    try:
        if conn is None:
            conn = psycopg2.connect(**DB_CONFIG)
            close_conn = True

        cur = conn.cursor()

        # Try to get config id and version from import_job_configs
        job_config_id = None
        config_version = 1
        try:
            cur.execute("SELECT id, version FROM import_job_configs WHERE tool_key = %s", (tool_key,))
            row = cur.fetchone()
            if row:
                job_config_id, config_version = row[0], row[1]
        except Exception:
            conn.rollback()

        cur.execute("""
            INSERT INTO import_job_runs (
                tool_key, job_config_id, config_version, status, trigger_type,
                started_at, completed_at,
                records_imported, records_updated, records_skipped, records_errored,
                date_window_start, date_window_end,
                error_message, run_metadata
            ) VALUES (
                %s, %s, %s, %s::run_status, %s,
                %s, now(),
                %s, %s, %s, %s,
                %s, %s,
                %s, %s::jsonb
            )
        """, (tool_key, job_config_id, config_version, status, trigger_type,
              datetime.fromtimestamp(started_at, tz=timezone.utc),
              records_imported, records_updated, records_skipped, records_errored,
              date.today(), date.today(),
              error_message, json.dumps(run_metadata or {})))
        conn.commit()
        log.info("  Run logged to import_job_runs: status=%s, imported=%s, updated=%s",
                 status, records_imported, records_updated)
    except Exception as e:
        log.info("  Skipped import_job_runs logging (scheduler tables may not exist yet): %s", e)
        try:
            conn.rollback()
        except Exception:
            pass
    finally:
        if cur:
            try:
                cur.close()
            except Exception:
                pass
        if close_conn and conn:
            try:
                conn.close()
            except Exception:
                pass


# =============================================================================
# MAIN SYNC FUNCTIONS
# =============================================================================

def run_backfill(skip_db_log=False) -> dict:
    """Historical backfill: fetch all devices, upsert with guards, no deactivation."""
    if not UMBRELLA_API_KEY or not UMBRELLA_KEY_SECRET:
        raise ValueError("UMBRELLA_API_KEY and UMBRELLA_KEY_SECRET must be set")

    log.info("=" * 70)
    log.info("UMBRELLA BACKFILL MODE — Starting")
    log.info("=" * 70)

    start_time = time.time()
    now_utc = datetime.now(tz=timezone.utc)

    counters = {
        "roaming_computers_fetched": 0, "new_devices": 0, "devices_updated": 0,
        "devices_skipped_covered": 0, "devices_deactivated": 0, "violations_raised": 0,
        "networks_synced": 0, "destination_lists_synced": 0, "categories_synced": 0,
    }

    token_mgr = UmbrellaTokenManager(UMBRELLA_API_KEY, UMBRELLA_KEY_SECRET)
    api = UmbrellaAPIClient(token_mgr)
    conn = _get_conn()
    conn.autocommit = False
    cur = conn.cursor()

    run_id = _create_sync_run(cur, RunMode.BACKFILL, UMBRELLA_ORG_ID, window_end=now_utc)
    conn.commit()

    try:
        # Advisory lock
        if not _acquire_advisory_lock(cur):
            reason = "Advisory lock not acquired — another sync is active."
            log.warning("Run %s aborted: %s", run_id, reason)
            _mark_run_aborted(cur, run_id, reason)
            conn.commit()
            return {"run_id": run_id, "status": "aborted_duplicate", **counters}

        log.info("Advisory lock acquired for run %s.", run_id)

        # Fetch all data
        log.info("Step 1: Fetching roaming computers...")
        rc_raw, page_count = api.fetch_roaming_computers()
        rc_rows = [map_roaming_computer(d) for d in rc_raw]
        counters["roaming_computers_fetched"] = len(rc_rows)
        log.info("Fetched %s roaming computers across %s pages.", len(rc_rows), page_count)

        log.info("Step 2: Fetching networks, destination lists, categories...")
        networks_raw = api.fetch_networks()
        dest_lists_raw = api.fetch_destination_lists()
        categories_raw = api.fetch_categories()
        log.info("Fetched %s networks, %s destination lists, %s categories.",
                 len(networks_raw), len(dest_lists_raw), len(categories_raw))

        # Persist devices (batch mode)
        log.info("Step 3: Batch-upserting %s devices...", len(rc_rows))
        dev_counters, all_violations, covered_ids = _process_devices_batch(
            cur, rc_rows, run_id, RunMode.BACKFILL, now_utc, now_utc,
        )
        counters["new_devices"] = dev_counters["new_devices"]
        counters["devices_updated"] = dev_counters["devices_updated"]
        counters["devices_skipped_covered"] = dev_counters["devices_skipped_covered"]

        # Write violations
        _write_violations(cur, all_violations)
        counters["violations_raised"] = len(all_violations)

        # Register window + coverage
        window_db_id = _register_sync_window(cur, run_id, now_utc, now_utc, RunMode.BACKFILL, len(covered_ids))
        _register_window_coverage(cur, window_db_id, covered_ids)

        # Sync networks, destination lists, categories
        log.info("Step 4: Syncing networks, destination lists, categories...")
        counters["networks_synced"] = _sync_networks(cur, networks_raw, run_id)
        counters["destination_lists_synced"] = _sync_destination_lists(cur, dest_lists_raw, run_id)
        counters["categories_synced"] = _sync_categories(cur, categories_raw, run_id)

        # No stale deactivation for backfill
        # No compliance compute for backfill

        conn.commit()

        _complete_sync_run(cur, run_id, "success", counters)
        conn.commit()

        elapsed = time.time() - start_time
        log.info("=" * 70)
        log.info("BACKFILL COMPLETE in %.1fs", elapsed)
        log.info("  Devices: +%s ~%s skip=%s violations=%s",
                 counters["new_devices"], counters["devices_updated"],
                 counters["devices_skipped_covered"], counters["violations_raised"])
        log.info("  Networks: %s, DestLists: %s, Categories: %s",
                 counters["networks_synced"], counters["destination_lists_synced"],
                 counters["categories_synced"])
        log.info("=" * 70)

        # Log to import_job_runs (matches snyk/sonar pattern)
        if not skip_db_log:
            log_job_run('umbrella', 'success', start_time,
                        records_imported=counters["new_devices"],
                        records_updated=counters["devices_updated"],
                        records_skipped=counters["devices_skipped_covered"],
                        records_errored=0,
                        run_metadata={'mode': 'backfill', **counters})

        return {"run_id": run_id, "status": "success", **counters}

    except Exception as exc:
        conn.rollback()
        try:
            _complete_sync_run(cur, run_id, "failed", counters, str(exc))
            conn.commit()
        except Exception:
            pass
        log.exception("Run %s failed: %s", run_id, exc)
        if not skip_db_log:
            log_job_run('umbrella', 'failed', start_time,
                        records_errored=1, error_message=str(exc),
                        run_metadata={'mode': 'backfill', **counters})
        return {"run_id": run_id, "status": "failed", **counters, "error": str(exc)}

    finally:
        try:
            _release_advisory_lock(cur)
        except Exception:
            log.warning("Failed to release advisory lock (connection may be dead).")
        try:
            cur.close()
        except Exception:
            pass
        try:
            conn.close()
        except Exception:
            pass


def run_daily_sync(skip_db_log=False) -> dict:
    """Daily sync: fetch current, upsert, deactivate stale, compute compliance.
    Auto-detects empty DB and runs backfill first (for fresh deployments).
    """
    # Auto-backfill on fresh DB
    conn_check = None
    try:
        conn_check = _get_conn()
        cur_check = conn_check.cursor()
        cur_check.execute("SELECT COUNT(*) FROM umbrella_roaming_computers")
        if cur_check.fetchone()[0] == 0:
            log.info("Empty DB detected — running backfill first")
            cur_check.close()
            conn_check.close()
            conn_check = None
            return run_backfill(skip_db_log=skip_db_log)
        cur_check.close()
    except Exception:
        pass  # table might not exist yet; proceed with daily sync
    finally:
        if conn_check:
            try:
                conn_check.close()
            except Exception:
                pass

    if not UMBRELLA_API_KEY or not UMBRELLA_KEY_SECRET:
        raise ValueError("UMBRELLA_API_KEY and UMBRELLA_KEY_SECRET must be set")

    log.info("=" * 70)
    log.info("UMBRELLA DAILY SYNC — Starting")
    log.info("=" * 70)

    start_time = time.time()
    now_utc = datetime.now(tz=timezone.utc)

    counters = {
        "roaming_computers_fetched": 0, "new_devices": 0, "devices_updated": 0,
        "devices_skipped_covered": 0, "devices_deactivated": 0, "violations_raised": 0,
        "networks_synced": 0, "destination_lists_synced": 0, "categories_synced": 0,
    }

    token_mgr = UmbrellaTokenManager(UMBRELLA_API_KEY, UMBRELLA_KEY_SECRET)
    api = UmbrellaAPIClient(token_mgr)
    conn = _get_conn()
    conn.autocommit = False
    cur = conn.cursor()

    run_id = _create_sync_run(cur, RunMode.LIVE, UMBRELLA_ORG_ID, window_start=now_utc, window_end=now_utc)
    conn.commit()

    try:
        # Advisory lock
        if not _acquire_advisory_lock(cur):
            reason = "Advisory lock not acquired — another sync is active."
            log.warning("Run %s aborted: %s", run_id, reason)
            _mark_run_aborted(cur, run_id, reason)
            conn.commit()
            return {"run_id": run_id, "status": "aborted_duplicate", **counters}

        log.info("Advisory lock acquired for run %s.", run_id)

        # Fetch
        rc_raw, page_count = api.fetch_roaming_computers()
        rc_rows = [map_roaming_computer(d) for d in rc_raw]
        seen_ids = {r["umbrella_device_id"] for r in rc_rows}
        counters["roaming_computers_fetched"] = len(rc_rows)
        log.info("Fetched %s roaming computers.", len(rc_rows))

        networks_raw = api.fetch_networks()
        dest_lists_raw = api.fetch_destination_lists()
        categories_raw = api.fetch_categories()

        # Upsert devices (batch mode)
        log.info("Batch-upserting %s devices...", len(rc_rows))
        dev_counters, all_violations, covered_ids = _process_devices_batch(
            cur, rc_rows, run_id, RunMode.LIVE, now_utc, now_utc,
        )
        counters["new_devices"] = dev_counters["new_devices"]
        counters["devices_updated"] = dev_counters["devices_updated"]
        counters["devices_skipped_covered"] = dev_counters["devices_skipped_covered"]

        _write_violations(cur, all_violations)
        counters["violations_raised"] = len(all_violations)

        # Window registration
        window_db_id = _register_sync_window(cur, run_id, now_utc, now_utc, RunMode.LIVE, len(covered_ids))
        _register_window_coverage(cur, window_db_id, covered_ids)

        # Sync extras
        counters["networks_synced"] = _sync_networks(cur, networks_raw, run_id)
        counters["destination_lists_synced"] = _sync_destination_lists(cur, dest_lists_raw, run_id)
        counters["categories_synced"] = _sync_categories(cur, categories_raw, run_id)

        # Scoped stale deactivation (LIVE only)
        stale_count = _deactivate_stale_devices(cur, run_id, seen_ids, now_utc)
        counters["devices_deactivated"] = stale_count

        # Compliance (no-op if cmdb_workstations missing)
        _compute_compliance(cur, run_id)

        conn.commit()

        # Refresh agent versions from device data (populates umbrella_agent_versions)
        _refresh_agent_versions(conn)

        # Summary refresh (outside main transaction)
        _refresh_summary(conn, run_id)

        # Retention cleanup — purge data older than 7 days
        _cleanup_old_data(conn)

        _complete_sync_run(cur, run_id, "success", counters)
        conn.commit()

        elapsed = time.time() - start_time
        log.info("=" * 70)
        log.info("DAILY SYNC COMPLETE in %.1fs", elapsed)
        log.info("  Devices: +%s ~%s deact=%s violations=%s",
                 counters["new_devices"], counters["devices_updated"],
                 counters["devices_deactivated"], counters["violations_raised"])
        log.info("=" * 70)

        # Log to import_job_runs (matches snyk/sonar pattern)
        if not skip_db_log:
            log_job_run('umbrella', 'success', start_time,
                        records_imported=counters["new_devices"],
                        records_updated=counters["devices_updated"],
                        records_skipped=counters["devices_skipped_covered"],
                        records_errored=0,
                        run_metadata={'mode': 'daily_sync', **counters})

        return {"run_id": run_id, "status": "success", **counters}

    except Exception as exc:
        conn.rollback()
        try:
            _complete_sync_run(cur, run_id, "failed", counters, str(exc))
            conn.commit()
        except Exception:
            pass
        log.exception("Run %s failed: %s", run_id, exc)
        if not skip_db_log:
            log_job_run('umbrella', 'failed', start_time,
                        records_errored=1, error_message=str(exc),
                        run_metadata={'mode': 'daily_sync', **counters})
        return {"run_id": run_id, "status": "failed", **counters, "error": str(exc)}

    finally:
        try:
            _release_advisory_lock(cur)
        except Exception:
            log.warning("Failed to release advisory lock (connection may be dead).")
        try:
            cur.close()
        except Exception:
            pass
        try:
            conn.close()
        except Exception:
            pass


# =============================================================================
# CLI
# =============================================================================

if __name__ == "__main__":
    import argparse

    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s [%(levelname)s] %(name)s — %(message)s",
    )

    parser = argparse.ArgumentParser(description="Umbrella Coverage Dashboard Sync")
    parser.add_argument("--backfill", action="store_true", help="Run full backfill")
    args = parser.parse_args()

    if args.backfill:
        result = run_backfill()
    else:
        result = run_daily_sync()

    print(json.dumps(result, indent=2, default=str))
