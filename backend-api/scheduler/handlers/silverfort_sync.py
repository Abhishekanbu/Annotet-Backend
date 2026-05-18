"""
silverfort_sync.py — Core data synchronization engine for Silverfort API.

Fetches service accounts, policies, and incidents from the Silverfort
on-prem admin console and upserts into PostgreSQL.

Pattern: mirrors umbrella_sync.py (sync psycopg2, batch upsert, advisory lock).
"""

from __future__ import annotations

import json
import logging
import os
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from enum import Enum
from typing import Any, Optional

import jwt
import psycopg2
import psycopg2.extras
import requests

logger = logging.getLogger(__name__)

# ═══════════════════════════════════════════════════════════════════════════
# Configuration
# ═══════════════════════════════════════════════════════════════════════════

SF_API_BASE_URL = os.environ.get("SF_API_BASE_URL", "")
SF_SA_USER_ID = os.environ.get("SF_SA_USER_ID", "")
SF_SA_USER_SECRET = os.environ.get("SF_SA_USER_SECRET", "")
SF_RISK_USER_ID = os.environ.get("SF_RISK_USER_ID", "")
SF_RISK_USER_SECRET = os.environ.get("SF_RISK_USER_SECRET", "")
SF_POLICY_USER_ID = os.environ.get("SF_POLICY_USER_ID", "")
SF_POLICY_USER_SECRET = os.environ.get("SF_POLICY_USER_SECRET", "")

DB_CONFIG: dict[str, Any] = {
    "host": os.environ.get("DB_HOST", "localhost"),
    "port": int(os.environ.get("DB_PORT", "5432")),
    "dbname": os.environ.get("DB_NAME", "data-ingestion"),
    "user": os.environ.get("DATA_DB_USER", os.environ.get("DB_USER", "chandra")),
    "password": os.environ.get("DATA_DB_PASSWORD", os.environ.get("DB_PASSWORD", "")),
    "sslmode": "require",
    "connect_timeout": 10,
}

PAGE_LIMIT = 1000
MAX_RETRIES = 3
RETRY_BACKOFF_S = 2.0
REQUEST_TIMEOUT_S = 30
UPSERT_BATCH_SIZE = 500

_ADVISORY_LOCK_KEY = "silverfort_sync_handler"


class RunMode(str, Enum):
    LIVE = "live"
    BACKFILL = "backfill"
    ONE_TIME = "one_time"


# ═══════════════════════════════════════════════════════════════════════════
# API Client
# ═══════════════════════════════════════════════════════════════════════════

class SilverfortClient:
    """HTTP client for the Silverfort on-prem admin console API."""

    def __init__(self, base_url: str | None = None):
        self._base = (base_url or SF_API_BASE_URL).rstrip("/")
        self._session = requests.Session()
        self._session.verify = False  # Internal self-signed cert
        # Suppress SSL warnings for internal cert
        requests.packages.urllib3.disable_warnings(
            requests.packages.urllib3.exceptions.InsecureRequestWarning
        )

    def _make_token(self, user_id: str, secret: str) -> str:
        now_ms = int(time.time() * 1000)
        payload = {"issuer": user_id, "iat": now_ms, "exp": now_ms + 60_000}
        return jwt.encode(payload, secret, algorithm="HS256")

    def _get(self, path: str, user_id: str, secret: str,
             params: dict | None = None) -> Any:
        token = self._make_token(user_id, secret)
        headers = {"Authorization": f"Bearer {token}"}
        for attempt in range(1, MAX_RETRIES + 1):
            try:
                resp = self._session.get(
                    f"{self._base}{path}",
                    headers=headers, params=params,
                    timeout=REQUEST_TIMEOUT_S,
                )
                if resp.status_code == 429:
                    wait = int(resp.headers.get("Retry-After", RETRY_BACKOFF_S * attempt))
                    logger.warning("Rate limited (429), waiting %ds", wait)
                    time.sleep(wait)
                    continue
                if resp.status_code >= 500:
                    logger.warning("Server error %d on %s, retry %d/%d",
                                   resp.status_code, path, attempt, MAX_RETRIES)
                    time.sleep(RETRY_BACKOFF_S * attempt)
                    continue
                resp.raise_for_status()
                return resp.json()
            except requests.exceptions.RequestException as exc:
                if attempt == MAX_RETRIES:
                    raise
                logger.warning("Request error on %s: %s, retry %d/%d",
                               path, exc, attempt, MAX_RETRIES)
                time.sleep(RETRY_BACKOFF_S * attempt)
        return None

    def _post(self, path: str, user_id: str, secret: str,
              body: dict | None = None) -> Any:
        token = self._make_token(user_id, secret)
        headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}
        for attempt in range(1, MAX_RETRIES + 1):
            try:
                resp = self._session.post(
                    f"{self._base}{path}",
                    headers=headers, json=body or {},
                    timeout=REQUEST_TIMEOUT_S,
                )
                if resp.status_code == 429:
                    wait = int(resp.headers.get("Retry-After", RETRY_BACKOFF_S * attempt))
                    time.sleep(wait)
                    continue
                if resp.status_code >= 500:
                    time.sleep(RETRY_BACKOFF_S * attempt)
                    continue
                resp.raise_for_status()
                return resp.json()
            except requests.exceptions.RequestException as exc:
                if attempt == MAX_RETRIES:
                    raise
                time.sleep(RETRY_BACKOFF_S * attempt)
        return None

    # ── Service Accounts ──────────────────────────────────────────────────

    def fetch_service_accounts(self) -> list[dict]:
        """Fetch all service accounts (paginated)."""
        all_accounts: list[dict] = []
        page = 1
        while True:
            data = self._get(
                "/v2/public/serviceAccounts",
                SF_SA_USER_ID, SF_SA_USER_SECRET,
                params={"page_size": PAGE_LIMIT, "page_number": page},
            )
            accounts = data.get("data", {}).get("service_accounts", [])
            all_accounts.extend(accounts)
            if len(accounts) < PAGE_LIMIT:
                break
            page += 1
        logger.info("Fetched %d service accounts (%d pages)", len(all_accounts), page)
        return all_accounts

    # ── Policies ──────────────────────────────────────────────────────────

    def fetch_policies(self) -> list[dict]:
        """Fetch all policies with names, statuses, and hit counts."""
        rules = self._get(
            "/v1/public/getRulesNameAndStatus",
            SF_POLICY_USER_ID, SF_POLICY_USER_SECRET,
        )
        rules_list = rules.get("results", []) if rules else []

        hits = self._get(
            "/v1/public/getRulesHits/all",
            SF_POLICY_USER_ID, SF_POLICY_USER_SECRET,
        )
        hits_map = {}
        if hits:
            for h in hits.get("results", []):
                hits_map[h["id"]] = h.get("hits", 0)

        for rule in rules_list:
            rule["hits"] = hits_map.get(rule["id"], 0)

        logger.info("Fetched %d policies", len(rules_list))
        return rules_list

    # ── Incidents ─────────────────────────────────────────────────────────

    def fetch_incidents(self, from_time: str | None = None) -> list[dict]:
        """Fetch incidents, optionally incremental from a start time."""
        all_incidents: list[dict] = []
        page = 1
        params: dict[str, Any] = {"page_size": PAGE_LIMIT, "page_number": page}
        if from_time:
            params["from_start_time"] = from_time
        while True:
            params["page_number"] = page
            data = self._get(
                "/v2/public/incidents",
                SF_RISK_USER_ID, SF_RISK_USER_SECRET,
                params=params,
            )
            incidents = data.get("data", []) if data else []
            all_incidents.extend(incidents)
            if len(incidents) < PAGE_LIMIT:
                break
            page += 1
        logger.info("Fetched %d incidents (%d pages)", len(all_incidents), page)
        return all_incidents

    # ── Entity Risk (per-server CMDB cross-reference) ────────────────

    def get_entity_risk(self, hostname: str) -> dict | None:
        """GET /v1/public/getEntityRisk for a single server hostname.
        Returns {"risk": "Medium", "reasons": [...]} or None if not found (400).
        Uses short timeout (5s) and no retries — fast lookup, failures = not found.
        """
        try:
            token = self._make_token(SF_RISK_USER_ID, SF_RISK_USER_SECRET)
            # Use a standalone request (not self._session) for thread safety
            resp = requests.get(
                f"{self._base}/v1/public/getEntityRisk",
                headers={"Authorization": f"Bearer {token}"},
                params={"resource_name": hostname},
                timeout=5,
                verify=False,
            )
            if resp.status_code == 200:
                return resp.json()
            return None  # 400 = not found, other errors = treat as not found
        except Exception:
            return None

    # ── Policy Details (v2 individual GET per policy) ────────────

    def fetch_single_policy_detail(self, policy_id: int) -> dict | None:
        """GET /v2/public/policies/:policyID — full policy detail."""
        try:
            data = self._get(
                f"/v2/public/policies/{policy_id}",
                SF_POLICY_USER_ID, SF_POLICY_USER_SECRET,
            )
            if data:
                data["id"] = policy_id  # Ensure ID is present
            return data
        except Exception:
            return None

    def fetch_policy_details(self, policy_ids: list[int] | None = None) -> list[dict]:
        """Fetch full detail for all policies via individual GET /v2/public/policies/:id.
        Falls back to v1 getRulesNameAndStatus to get IDs if none provided.
        """
        if not policy_ids:
            # Get policy IDs from v1 (which works on admin console)
            v1_data = self._get(
                "/v1/public/getRulesNameAndStatus",
                SF_POLICY_USER_ID, SF_POLICY_USER_SECRET,
            )
            rules = (v1_data.get("results", []) if v1_data else [])
            policy_ids = [int(r["id"]) for r in rules]
            logger.info("Got %d policy IDs from v1 API", len(policy_ids))

        if not policy_ids:
            return []

        # Parallel fetch individual policy details (10 workers — policies are few)
        results: list[dict] = []

        def _call(pid: int):
            return self.fetch_single_policy_detail(pid)

        with ThreadPoolExecutor(max_workers=10) as pool:
            futures = {pool.submit(_call, pid): pid for pid in policy_ids}
            for future in as_completed(futures):
                try:
                    detail = future.result()
                    if detail:
                        results.append(detail)
                except Exception:
                    pass

        logger.info("Fetched %d/%d policy details (v2 individual GET)",
                    len(results), len(policy_ids))
        return results

    # ── Per-SA Policy Config (allowed sources/destinations) ──────

    def fetch_sa_policy(self, guid: str) -> dict | None:
        """GET /v2/public/serviceAccounts/:guid/policy — per-SA policy config.
        Response is wrapped: {"data": {"enabled": true, ...}} — unwrap to inner dict.
        """
        try:
            data = self._get(
                f"/v2/public/serviceAccounts/{guid}/policy",
                SF_SA_USER_ID, SF_SA_USER_SECRET,
            )
            if data and isinstance(data, dict):
                return data.get("data", data)  # unwrap {"data": {...}}
            return data
        except Exception:
            return None

    def fetch_sa_policies_batch(self, guids: list[str], max_workers: int = 20) -> dict[str, dict | None]:
        """Parallel per-SA policy fetch. Returns {guid: policy_dict_or_None}."""
        results: dict[str, dict | None] = {}

        def _call(guid: str):
            return guid, self.fetch_sa_policy(guid)

        with ThreadPoolExecutor(max_workers=max_workers) as pool:
            futures = {pool.submit(_call, g): g for g in guids}
            done_count = 0
            for future in as_completed(futures):
                try:
                    guid, policy = future.result()
                    results[guid] = policy
                except Exception:
                    results[futures[future]] = None
                done_count += 1
                if done_count % 100 == 0:
                    logger.info("[Silverfort] SA policy progress: %d/%d", done_count, len(guids))
        logger.info("[Silverfort] Fetched %d SA policies (%d non-null)",
                    len(results), sum(1 for v in results.values() if v))
        return results

    # ── Entity Risk (per-server CMDB cross-reference) ────────────────

    def fetch_entity_risk_batch(self, hostnames: list[str], max_workers: int = 30) -> dict[str, dict | None]:
        """Parallel getEntityRisk for many hostnames. Returns {hostname: risk_dict_or_None}.
        Each thread uses its own requests.get() call (thread-safe, no shared Session).
        """
        results: dict[str, dict | None] = {}

        def _call(hostname: str):
            return hostname, self.get_entity_risk(hostname)

        with ThreadPoolExecutor(max_workers=max_workers) as pool:
            futures = {pool.submit(_call, h): h for h in hostnames}
            done_count = 0
            for future in as_completed(futures):
                try:
                    hostname, risk = future.result()
                    results[hostname] = risk
                except Exception:
                    results[futures[future]] = None
                done_count += 1
                if done_count % 200 == 0:
                    logger.info("[Silverfort] getEntityRisk progress: %d/%d", done_count, len(hostnames))

        return results


# ═══════════════════════════════════════════════════════════════════════════
# Data Mappers
# ═══════════════════════════════════════════════════════════════════════════

_CATEGORY_MAP = {
    "machine to machine": "machine_to_machine",
    "machine_to_machine": "machine_to_machine",
    "hybrid": "hybrid",
    "scanners": "scanners",
    "dormant": "dormant",
}

_RISK_MAP = {
    "low": "low", "medium": "medium", "high": "high", "critical": "critical",
}


def _norm_category(raw: str | None) -> str:
    return _CATEGORY_MAP.get((raw or "").lower().strip(), "unknown")


def _norm_risk(raw: str | None) -> str:
    return _RISK_MAP.get((raw or "").lower().strip(), "unknown")


def _parse_dt(val: str | None) -> Optional[datetime]:
    if not val:
        return None
    for fmt in ("%Y-%m-%dT%H:%M:%S.%fZ", "%Y-%m-%dT%H:%M:%SZ", "%Y-%m-%dT%H:%M:%S"):
        try:
            return datetime.strptime(val, fmt).replace(tzinfo=timezone.utc)
        except ValueError:
            continue
    return None


def map_service_account(sa: dict) -> tuple:
    """Map API service account dict to DB row tuple (28 elements → 28 columns)."""
    owners = sa.get("owners") or []
    owner_guid = sa.get("owner") or (owners[0].get("key") if len(owners) > 0 else None)

    return (
        sa.get("guid", ""),                                # 1  sf_guid
        sa.get("display_name"),                            # 2  display_name
        sa.get("upn"),                                     # 3  upn
        sa.get("dn"),                                      # 4  dn
        sa.get("spn"),                                     # 5  spn
        sa.get("domain"),                                  # 6  domain
        sa.get("type"),                                    # 7  account_type
        _norm_category(sa.get("category")),                # 8  category
        _norm_risk(sa.get("risk_level")),                  # 9  risk_level
        bool(sa.get("protected", False)),                  # 10 is_protected
        bool(sa.get("highly_privileged", False)),          # 11 is_highly_privileged
        bool(sa.get("interactive_login", False)),          # 12 is_interactive_login
        bool(sa.get("suspected_brute_force", False)),      # 13 is_suspected_brute_force
        bool(sa.get("repetitive_behavior", False)),        # 14 is_repetitive_behavior
        bool(sa.get("custom_insight", False)),             # 15 is_custom_insight
        int(sa.get("sources_count", 0) or 0),              # 16 sources_count
        int(sa.get("destinations_count", 0) or 0),         # 17 destinations_count
        int(sa.get("number_of_authentications", 0) or 0),  # 18 auth_count
        _parse_dt(sa.get("creation_date")),                # 19 creation_date
        sa.get("last_seen"),                               # 20 last_seen
        sa.get("last_baseline_change"),                    # 21 last_baseline_change
        int(sa.get("baseline_change", 0) or 0),            # 22 baseline_change_count
        sa.get("comment"),                                 # 23 comment
        sa.get("application"),                             # 24 application
        owner_guid,                                        # 25 owner_guid
        json.dumps(sa),                                    # 26 raw_payload
        datetime.now(timezone.utc),                        # 27 last_synced_at
        True,                                              # 28 is_active
    )


def map_policy(rule: dict) -> tuple:
    """Map API policy dict to DB row tuple (7 elements → 7 columns)."""
    return (
        int(rule["id"]),                                   # 1  policy_id
        rule.get("name", ""),                              # 2  name
        bool(rule.get("state", False)),                    # 3  is_enabled
        int(rule.get("hits", 0)),                          # 4  hit_count
        json.dumps(rule),                                  # 5  raw_payload
        datetime.now(timezone.utc),                        # 6  last_synced_at
        True,                                              # 7  is_active
    )


def map_incident(inc: dict) -> tuple:
    """Map API incident dict to DB row tuple (16 elements → 16 columns)."""
    entities = inc.get("main_entities") or []
    main = entities[0] if len(entities) > 0 else {}
    severity_raw = (inc.get("severity") or "medium").lower()
    if severity_raw not in ("low", "medium", "high", "critical"):
        severity_raw = "medium"
    status_raw = (inc.get("status") or "open").lower()
    if status_raw not in ("open", "closed", "archived"):
        status_raw = "open"

    return (
        inc.get("id", ""),                                 # 1  incident_id
        inc.get("kind", ""),                               # 2  kind
        severity_raw,                                      # 3  severity
        status_raw,                                        # 4  status
        bool(inc.get("is_archived", False)),               # 5  is_archived
        bool(inc.get("is_hidden", False)),                 # 6  is_hidden
        _parse_dt(inc.get("start_time")),                  # 7  start_time
        _parse_dt(inc.get("end_time")),                    # 8  end_time
        _parse_dt(inc.get("last_auth_timestamp")),         # 9  last_auth_timestamp
        int(inc.get("auth_count", 0) or 0),                # 10 auth_count
        main.get("guid"),                                  # 11 main_entity_guid
        main.get("name"),                                  # 12 main_entity_name
        main.get("entityType"),                            # 13 main_entity_type
        inc.get("summary"),                                # 14 summary
        json.dumps(inc),                                   # 15 raw_payload
        datetime.now(timezone.utc),                        # 16 last_synced_at
    )


def _normalize_action(action: str) -> str:
    """Normalize Silverfort policy action to standard enum.
    Silverfort API returns: MFA, NOTIFY, DENY, ALLOW, IDENTITY BRIDGE
    """
    a = (action or "").lower().strip()
    if "deny" in a or "block" in a:
        return "block"
    if "mfa" in a:
        return "mfa"
    if "notify" in a or "alert" in a or "monitor" in a or "log" in a:
        return "mon"
    if "allow" in a or "bridge" in a:
        return "none"
    return "none"


def _classify_asset(name: str) -> str:
    """Heuristic classification of asset type from hostname."""
    n = (name or "").upper()
    if any(x in n for x in ("DC-", "DC0", "DC1", "DOMAIN", "ROOTDC", "AWSROOTDC")):
        return "dc"
    if any(x in n for x in ("DB-", "SQL", "POSTGRES", "MYSQL", "ORACLE", "RDS")):
        return "db"
    if any(x in n for x in ("BKP", "BACKUP", "VEEAM", "COMMVAULT")):
        return "bkp"
    if any(x in n for x in ("FS-", "FILE", "NAS", "SHARE", "DFS")):
        return "fs"
    if any(x in n for x in ("TIER0", "TIER-0", "T0-", "PKI", "ADFS", "CA-")):
        return "t0"
    return "server"


def map_policy_detail(pol: dict, run_id: int = 0) -> tuple:
    """Map Policies v2 Index response to DB row tuple (19 columns)."""
    return (
        run_id,                                             # 1  sync_run_id
        str(pol.get("id", pol.get("policyId", ""))),       # 2  sf_policy_id
        pol.get("policyName", ""),                          # 3  policy_name
        bool(pol.get("enabled", False)),                    # 4  is_enabled
        pol.get("authType"),                                # 5  auth_type
        pol.get("protocols") or [],                         # 6  protocols (TEXT[])
        pol.get("policyType"),                              # 7  policy_type
        _normalize_action(pol.get("action", "")),           # 8  action
        pol.get("MFAPrompt"),                               # 9  mfa_prompt
        pol.get("bridgeType"),                              # 10 bridge_type
        bool(pol.get("allUsersAndGroups", False)),          # 10 all_users_and_groups
        json.dumps(pol.get("usersAndGroups") or []),        # 11 users_and_groups (JSONB)
        bool(pol.get("allDevices", False)),                 # 12 all_devices
        bool(pol.get("allDestinations", False)),            # 13 all_destinations
        json.dumps(pol.get("sources") or []),               # 14 sources (JSONB)
        json.dumps(pol.get("destinations") or []),          # 15 destinations (JSONB)
        json.dumps(pol),                                    # 16 raw_payload
        datetime.now(timezone.utc),                         # 17 last_synced_at
        True,                                               # 18 is_active
    )


def map_sa_policy(guid: str, pol: dict, run_id: int = 0) -> tuple:
    """Map per-SA policy response to DB row tuple (14 columns).
    SA policy API returns: {enabled, block, alert, send_to_siem, protocols,
      allow_all_sources, allow_all_destinations, risk_level,
      allowed_sources[{type,identifier,number_of_authentications,...}],
      allowed_destinations[{type,identifier,number_of_authentications,...}]}
    """
    return (
        run_id,                                             # 1  sync_run_id
        guid,                                               # 2  sa_guid
        bool(pol.get("enabled", False)),                    # 3  is_enabled
        bool(pol.get("block", False)),                      # 4  is_block
        bool(pol.get("alert", False)),                      # 5  is_alert
        bool(pol.get("send_to_siem", False)),               # 6  send_to_siem
        pol.get("risk_level"),                              # 7  risk_level_threshold
        pol.get("protocols") or [],                         # 8  protocols (TEXT[])
        bool(pol.get("allow_all_sources", False)),          # 9  allow_all_sources
        bool(pol.get("allow_all_destinations", False)),     # 10 allow_all_destinations
        json.dumps(pol.get("allowed_sources") or []),       # 11 allowed_sources (JSONB)
        json.dumps(pol.get("allowed_destinations") or []),  # 12 allowed_destinations (JSONB)
        json.dumps(pol),                                    # 13 raw_payload
        datetime.now(timezone.utc),                         # 14 last_synced_at
    )


# ═══════════════════════════════════════════════════════════════════════════
# Schema Bootstrap (auto-create tables on first run)
# ═══════════════════════════════════════════════════════════════════════════

_SCHEMA_DDL = """
CREATE TABLE IF NOT EXISTS silverfort_sync_runs (
    id SERIAL PRIMARY KEY,
    run_mode TEXT NOT NULL DEFAULT 'live',
    status TEXT NOT NULL DEFAULT 'running',
    started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at TIMESTAMPTZ,
    duration_ms INT,
    advisory_lock_acquired BOOLEAN DEFAULT FALSE,
    service_accounts_fetched INT DEFAULT 0,
    service_accounts_upserted INT DEFAULT 0,
    policies_fetched INT DEFAULT 0,
    policies_upserted INT DEFAULT 0,
    incidents_fetched INT DEFAULT 0,
    incidents_upserted INT DEFAULT 0,
    sa_deactivated INT DEFAULT 0,
    trigger_source TEXT DEFAULT 'scheduler',
    error_message TEXT
);

CREATE TABLE IF NOT EXISTS silverfort_service_accounts (
    id SERIAL PRIMARY KEY,
    sf_guid VARCHAR(100) UNIQUE NOT NULL,
    display_name TEXT,
    upn TEXT,
    dn TEXT,
    spn TEXT,
    domain TEXT,
    account_type TEXT,
    category TEXT DEFAULT 'unknown',
    risk_level TEXT DEFAULT 'unknown',
    is_protected BOOLEAN DEFAULT FALSE,
    is_highly_privileged BOOLEAN DEFAULT FALSE,
    is_interactive_login BOOLEAN DEFAULT FALSE,
    is_suspected_brute_force BOOLEAN DEFAULT FALSE,
    is_repetitive_behavior BOOLEAN DEFAULT FALSE,
    is_custom_insight BOOLEAN DEFAULT FALSE,
    sources_count INT DEFAULT 0,
    destinations_count INT DEFAULT 0,
    auth_count BIGINT DEFAULT 0,
    creation_date TIMESTAMPTZ,
    last_seen TEXT,
    last_baseline_change TEXT,
    baseline_change_count INT DEFAULT 0,
    comment TEXT,
    application TEXT,
    owner_guid TEXT,
    raw_payload JSONB,
    last_synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    is_active BOOLEAN DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS silverfort_policies (
    id SERIAL PRIMARY KEY,
    policy_id INT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    is_enabled BOOLEAN DEFAULT FALSE,
    hit_count INT DEFAULT 0,
    raw_payload JSONB,
    last_synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    is_active BOOLEAN DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS silverfort_incidents (
    id SERIAL PRIMARY KEY,
    incident_id TEXT UNIQUE NOT NULL,
    kind TEXT NOT NULL,
    severity TEXT NOT NULL,
    status TEXT DEFAULT 'open',
    is_archived BOOLEAN DEFAULT FALSE,
    is_hidden BOOLEAN DEFAULT FALSE,
    start_time TIMESTAMPTZ,
    end_time TIMESTAMPTZ,
    last_auth_timestamp TIMESTAMPTZ,
    auth_count INT DEFAULT 0,
    main_entity_guid TEXT,
    main_entity_name TEXT,
    main_entity_type TEXT,
    summary TEXT,
    raw_payload JSONB,
    last_synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS silverfort_policy_details (
    id SERIAL PRIMARY KEY,
    sync_run_id INT REFERENCES silverfort_sync_runs(id) ON DELETE CASCADE,
    sf_policy_id TEXT NOT NULL,
    policy_name TEXT,
    is_enabled BOOLEAN DEFAULT FALSE,
    auth_type TEXT,
    protocols TEXT[],
    policy_type TEXT,
    action TEXT,
    mfa_prompt TEXT,
    bridge_type TEXT,
    all_users_and_groups BOOLEAN DEFAULT FALSE,
    users_and_groups JSONB,
    all_devices BOOLEAN DEFAULT FALSE,
    all_destinations BOOLEAN DEFAULT FALSE,
    sources JSONB,
    destinations JSONB,
    raw_payload JSONB,
    last_synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    is_active BOOLEAN DEFAULT TRUE,
    UNIQUE (sf_policy_id)
);

CREATE TABLE IF NOT EXISTS silverfort_sa_policies (
    id SERIAL PRIMARY KEY,
    sync_run_id INT REFERENCES silverfort_sync_runs(id) ON DELETE CASCADE,
    sa_guid TEXT NOT NULL,
    is_enabled BOOLEAN DEFAULT FALSE,
    is_block BOOLEAN DEFAULT FALSE,
    is_alert BOOLEAN DEFAULT FALSE,
    send_to_siem BOOLEAN DEFAULT FALSE,
    risk_level_threshold TEXT,
    protocols TEXT[],
    allow_all_sources BOOLEAN DEFAULT FALSE,
    allow_all_destinations BOOLEAN DEFAULT FALSE,
    allowed_sources JSONB,
    allowed_destinations JSONB,
    raw_payload JSONB,
    last_synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (sa_guid)
);

CREATE TABLE IF NOT EXISTS silverfort_access_paths (
    id SERIAL PRIMARY KEY,
    sync_run_id INT REFERENCES silverfort_sync_runs(id) ON DELETE CASCADE,
    sa_guid TEXT NOT NULL,
    identity_name TEXT NOT NULL,
    identity_type TEXT,
    asset_name TEXT NOT NULL,
    asset_type TEXT,
    asset_source TEXT,
    policy_action TEXT DEFAULT 'none',
    policy_name TEXT,
    policy_id TEXT,
    risk_level TEXT DEFAULT 'unknown',
    incident_count INT DEFAULT 0,
    eff_blast INT DEFAULT 0,
    obs_blast INT DEFAULT 0,
    observed BOOLEAN DEFAULT FALSE,
    status TEXT DEFAULT 'latent_unprotected',
    last_synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS silverfort_summary (
    id SERIAL PRIMARY KEY,
    sync_run_id INT REFERENCES silverfort_sync_runs(id) ON DELETE CASCADE,
    generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    total_service_accounts INT NOT NULL DEFAULT 0,
    protected_count INT NOT NULL DEFAULT 0,
    unprotected_count INT NOT NULL DEFAULT 0,
    risk_low INT NOT NULL DEFAULT 0,
    risk_medium INT NOT NULL DEFAULT 0,
    risk_high INT NOT NULL DEFAULT 0,
    risk_critical INT NOT NULL DEFAULT 0,
    category_m2m INT NOT NULL DEFAULT 0,
    category_hybrid INT NOT NULL DEFAULT 0,
    category_scanners INT NOT NULL DEFAULT 0,
    category_dormant INT NOT NULL DEFAULT 0,
    highly_privileged_count INT NOT NULL DEFAULT 0,
    interactive_login_count INT NOT NULL DEFAULT 0,
    total_policies INT NOT NULL DEFAULT 0,
    policies_enabled INT NOT NULL DEFAULT 0,
    policies_disabled INT NOT NULL DEFAULT 0,
    total_policy_hits INT NOT NULL DEFAULT 0,
    total_open_incidents INT NOT NULL DEFAULT 0,
    incidents_critical INT NOT NULL DEFAULT 0,
    incidents_high INT NOT NULL DEFAULT 0,
    incidents_medium INT NOT NULL DEFAULT 0,
    incidents_low INT NOT NULL DEFAULT 0,
    domain_breakdown JSONB,
    protection_pct NUMERIC GENERATED ALWAYS AS (
        ROUND(protected_count::NUMERIC / NULLIF(total_service_accounts, 0) * 100, 2)
    ) STORED,
    total_cmdb_servers INT NOT NULL DEFAULT 0,
    servers_monitored INT NOT NULL DEFAULT 0,
    servers_not_in_silverfort INT NOT NULL DEFAULT 0,
    server_risk_low INT NOT NULL DEFAULT 0,
    server_risk_medium INT NOT NULL DEFAULT 0,
    server_risk_high INT NOT NULL DEFAULT 0,
    server_risk_critical INT NOT NULL DEFAULT 0,
    total_access_paths INT NOT NULL DEFAULT 0,
    paths_protected INT NOT NULL DEFAULT 0,
    paths_unprotected INT NOT NULL DEFAULT 0,
    paths_active_unprotected INT NOT NULL DEFAULT 0,
    paths_latent_unprotected INT NOT NULL DEFAULT 0,
    paths_weak_active INT NOT NULL DEFAULT 0,
    unique_critical_assets INT NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS silverfort_server_compliance (
    id SERIAL PRIMARY KEY,
    sync_run_id INT REFERENCES silverfort_sync_runs(id) ON DELETE CASCADE,
    evaluated_at TIMESTAMPTZ DEFAULT NOW(),
    cmdb_server_name TEXT NOT NULL,
    cmdb_server_type TEXT,
    cmdb_os TEXT,
    cmdb_ip TEXT,
    cmdb_location TEXT,
    cmdb_install_status TEXT,
    sf_risk_level TEXT,
    sf_risk_reasons TEXT[],
    sf_found BOOLEAN DEFAULT FALSE,
    compliance_status TEXT NOT NULL DEFAULT 'unknown',
    compliance_detail TEXT,
    UNIQUE (cmdb_server_name, sync_run_id)
);
"""

_SCHEMA_INDEXES = """
CREATE INDEX IF NOT EXISTS idx_sf_sync_status ON silverfort_sync_runs(status);
CREATE INDEX IF NOT EXISTS idx_sf_sync_started ON silverfort_sync_runs(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_sf_sa_guid ON silverfort_service_accounts(sf_guid);
CREATE INDEX IF NOT EXISTS idx_sf_sa_domain ON silverfort_service_accounts(domain);
CREATE INDEX IF NOT EXISTS idx_sf_sa_protected ON silverfort_service_accounts(is_protected);
CREATE INDEX IF NOT EXISTS idx_sf_sa_risk ON silverfort_service_accounts(risk_level);
CREATE INDEX IF NOT EXISTS idx_sf_sa_active ON silverfort_service_accounts(is_active);
CREATE INDEX IF NOT EXISTS idx_sf_pol_id ON silverfort_policies(policy_id);
CREATE INDEX IF NOT EXISTS idx_sf_inc_id ON silverfort_incidents(incident_id);
CREATE INDEX IF NOT EXISTS idx_sf_inc_kind ON silverfort_incidents(kind);
CREATE INDEX IF NOT EXISTS idx_sf_inc_severity ON silverfort_incidents(severity);
CREATE INDEX IF NOT EXISTS idx_sf_inc_start ON silverfort_incidents(start_time DESC);
CREATE INDEX IF NOT EXISTS idx_sf_summary_gen ON silverfort_summary(generated_at DESC);
CREATE INDEX IF NOT EXISTS idx_sf_srv_comp_run ON silverfort_server_compliance(sync_run_id);
CREATE INDEX IF NOT EXISTS idx_sf_srv_comp_status ON silverfort_server_compliance(compliance_status);
CREATE INDEX IF NOT EXISTS idx_sf_srv_comp_name ON silverfort_server_compliance(cmdb_server_name);
CREATE INDEX IF NOT EXISTS idx_sf_poldet_id ON silverfort_policy_details(sf_policy_id);
CREATE INDEX IF NOT EXISTS idx_sf_poldet_enabled ON silverfort_policy_details(is_enabled);
CREATE INDEX IF NOT EXISTS idx_sf_poldet_action ON silverfort_policy_details(action);
CREATE INDEX IF NOT EXISTS idx_sf_sapol_guid ON silverfort_sa_policies(sa_guid);
CREATE INDEX IF NOT EXISTS idx_sf_sapol_enabled ON silverfort_sa_policies(is_enabled);
CREATE INDEX IF NOT EXISTS idx_sf_ap_run ON silverfort_access_paths(sync_run_id);
CREATE INDEX IF NOT EXISTS idx_sf_ap_sa ON silverfort_access_paths(sa_guid);
CREATE INDEX IF NOT EXISTS idx_sf_ap_asset ON silverfort_access_paths(asset_name);
CREATE INDEX IF NOT EXISTS idx_sf_ap_status ON silverfort_access_paths(status);
"""

_REFRESH_FUNCTION = """
CREATE OR REPLACE FUNCTION refresh_sf_summary(p_sync_run_id INT)
RETURNS VOID AS $$
BEGIN
    INSERT INTO silverfort_summary (
        sync_run_id,
        total_service_accounts, protected_count, unprotected_count,
        risk_low, risk_medium, risk_high, risk_critical,
        category_m2m, category_hybrid, category_scanners, category_dormant,
        highly_privileged_count, interactive_login_count,
        total_policies, policies_enabled, policies_disabled, total_policy_hits,
        total_open_incidents, incidents_critical, incidents_high, incidents_medium, incidents_low,
        domain_breakdown,
        total_cmdb_servers, servers_monitored, servers_not_in_silverfort,
        server_risk_low, server_risk_medium, server_risk_high, server_risk_critical,
        total_access_paths, paths_protected, paths_unprotected,
        paths_active_unprotected, paths_latent_unprotected, paths_weak_active,
        unique_critical_assets
    )
    SELECT
        p_sync_run_id,
        (SELECT COUNT(*) FROM silverfort_service_accounts WHERE is_active = TRUE),
        (SELECT COUNT(*) FROM silverfort_service_accounts WHERE is_active = TRUE AND is_protected = TRUE),
        (SELECT COUNT(*) FROM silverfort_service_accounts WHERE is_active = TRUE AND is_protected = FALSE),
        (SELECT COUNT(*) FROM silverfort_service_accounts WHERE is_active = TRUE AND risk_level = 'low'),
        (SELECT COUNT(*) FROM silverfort_service_accounts WHERE is_active = TRUE AND risk_level = 'medium'),
        (SELECT COUNT(*) FROM silverfort_service_accounts WHERE is_active = TRUE AND risk_level = 'high'),
        (SELECT COUNT(*) FROM silverfort_service_accounts WHERE is_active = TRUE AND risk_level = 'critical'),
        (SELECT COUNT(*) FROM silverfort_service_accounts WHERE is_active = TRUE AND category = 'machine_to_machine'),
        (SELECT COUNT(*) FROM silverfort_service_accounts WHERE is_active = TRUE AND category = 'hybrid'),
        (SELECT COUNT(*) FROM silverfort_service_accounts WHERE is_active = TRUE AND category = 'scanners'),
        (SELECT COUNT(*) FROM silverfort_service_accounts WHERE is_active = TRUE AND category = 'dormant'),
        (SELECT COUNT(*) FROM silverfort_service_accounts WHERE is_active = TRUE AND is_highly_privileged = TRUE),
        (SELECT COUNT(*) FROM silverfort_service_accounts WHERE is_active = TRUE AND is_interactive_login = TRUE),
        (SELECT COUNT(*) FROM silverfort_policies WHERE is_active = TRUE),
        (SELECT COUNT(*) FROM silverfort_policies WHERE is_active = TRUE AND is_enabled = TRUE),
        (SELECT COUNT(*) FROM silverfort_policies WHERE is_active = TRUE AND is_enabled = FALSE),
        (SELECT COALESCE(SUM(hit_count), 0) FROM silverfort_policies WHERE is_active = TRUE),
        (SELECT COUNT(*) FROM silverfort_incidents WHERE status = 'open'),
        (SELECT COUNT(*) FROM silverfort_incidents WHERE status = 'open' AND severity = 'critical'),
        (SELECT COUNT(*) FROM silverfort_incidents WHERE status = 'open' AND severity = 'high'),
        (SELECT COUNT(*) FROM silverfort_incidents WHERE status = 'open' AND severity = 'medium'),
        (SELECT COUNT(*) FROM silverfort_incidents WHERE status = 'open' AND severity = 'low'),
        (SELECT jsonb_object_agg(domain, cnt) FROM (
            SELECT domain, COUNT(*) as cnt FROM silverfort_service_accounts
            WHERE is_active = TRUE GROUP BY domain ORDER BY cnt DESC
        ) d),
        (SELECT COUNT(*) FROM silverfort_server_compliance WHERE sync_run_id = p_sync_run_id),
        (SELECT COUNT(*) FROM silverfort_server_compliance WHERE sync_run_id = p_sync_run_id AND sf_found = TRUE),
        (SELECT COUNT(*) FROM silverfort_server_compliance WHERE sync_run_id = p_sync_run_id AND sf_found = FALSE),
        (SELECT COUNT(*) FROM silverfort_server_compliance WHERE sync_run_id = p_sync_run_id AND sf_found AND LOWER(sf_risk_level) = 'low'),
        (SELECT COUNT(*) FROM silverfort_server_compliance WHERE sync_run_id = p_sync_run_id AND sf_found AND LOWER(sf_risk_level) = 'medium'),
        (SELECT COUNT(*) FROM silverfort_server_compliance WHERE sync_run_id = p_sync_run_id AND sf_found AND LOWER(sf_risk_level) = 'high'),
        (SELECT COUNT(*) FROM silverfort_server_compliance WHERE sync_run_id = p_sync_run_id AND sf_found AND LOWER(sf_risk_level) = 'critical'),
        (SELECT COUNT(*) FROM silverfort_access_paths WHERE sync_run_id = p_sync_run_id),
        (SELECT COUNT(*) FROM silverfort_access_paths WHERE sync_run_id = p_sync_run_id AND status = 'protected'),
        (SELECT COUNT(*) FROM silverfort_access_paths WHERE sync_run_id = p_sync_run_id AND status IN ('active_unprotected', 'latent_unprotected')),
        (SELECT COUNT(*) FROM silverfort_access_paths WHERE sync_run_id = p_sync_run_id AND status = 'active_unprotected'),
        (SELECT COUNT(*) FROM silverfort_access_paths WHERE sync_run_id = p_sync_run_id AND status = 'latent_unprotected'),
        (SELECT COUNT(*) FROM silverfort_access_paths WHERE sync_run_id = p_sync_run_id AND status = 'weak_active'),
        (SELECT COUNT(DISTINCT asset_name) FROM silverfort_access_paths WHERE sync_run_id = p_sync_run_id AND asset_type IN ('dc', 'db', 'bkp', 'fs', 't0'));
END;
$$ LANGUAGE plpgsql;
"""


def _ensure_schema(cur) -> None:
    """Auto-create tables, indexes, and functions if they don't exist.
    Uses savepoints so permission errors don't abort the whole transaction.

    Order: DDL (tables) → ALTER (add columns to existing) → Function → Indexes
    """
    # 1. Create tables (IF NOT EXISTS — idempotent)
    cur.execute("SAVEPOINT sp_ddl")
    try:
        cur.execute(_SCHEMA_DDL)
        cur.execute("RELEASE SAVEPOINT sp_ddl")
    except Exception as exc:
        logger.info("[Silverfort] Skipping DDL: %s", str(exc)[:100])
        cur.execute("ROLLBACK TO SAVEPOINT sp_ddl")

    # 2. Add server compliance columns to silverfort_summary (for DBs created before this feature)
    cur.execute("SAVEPOINT sp_alter_summary")
    try:
        cur.execute("""
            DO $$ BEGIN
              ALTER TABLE silverfort_summary ADD COLUMN IF NOT EXISTS total_cmdb_servers INT DEFAULT 0;
              ALTER TABLE silverfort_summary ADD COLUMN IF NOT EXISTS servers_monitored INT DEFAULT 0;
              ALTER TABLE silverfort_summary ADD COLUMN IF NOT EXISTS servers_not_in_silverfort INT DEFAULT 0;
              ALTER TABLE silverfort_summary ADD COLUMN IF NOT EXISTS server_risk_low INT DEFAULT 0;
              ALTER TABLE silverfort_summary ADD COLUMN IF NOT EXISTS server_risk_medium INT DEFAULT 0;
              ALTER TABLE silverfort_summary ADD COLUMN IF NOT EXISTS server_risk_high INT DEFAULT 0;
              ALTER TABLE silverfort_summary ADD COLUMN IF NOT EXISTS server_risk_critical INT DEFAULT 0;
              ALTER TABLE silverfort_sa_policies ADD COLUMN IF NOT EXISTS is_alert BOOLEAN DEFAULT FALSE;
              ALTER TABLE silverfort_summary ADD COLUMN IF NOT EXISTS total_access_paths INT DEFAULT 0;
              ALTER TABLE silverfort_summary ADD COLUMN IF NOT EXISTS paths_protected INT DEFAULT 0;
              ALTER TABLE silverfort_summary ADD COLUMN IF NOT EXISTS paths_unprotected INT DEFAULT 0;
              ALTER TABLE silverfort_summary ADD COLUMN IF NOT EXISTS paths_active_unprotected INT DEFAULT 0;
              ALTER TABLE silverfort_summary ADD COLUMN IF NOT EXISTS paths_latent_unprotected INT DEFAULT 0;
              ALTER TABLE silverfort_summary ADD COLUMN IF NOT EXISTS paths_weak_active INT DEFAULT 0;
              ALTER TABLE silverfort_summary ADD COLUMN IF NOT EXISTS unique_critical_assets INT DEFAULT 0;
            EXCEPTION WHEN undefined_table THEN
              NULL;
            END $$;
        """)
        cur.execute("RELEASE SAVEPOINT sp_alter_summary")
    except Exception as exc:
        logger.info("[Silverfort] Skipping ALTER TABLE: %s", str(exc)[:100])
        cur.execute("ROLLBACK TO SAVEPOINT sp_alter_summary")

    # 3. Create/replace refresh function (references server columns — must run after DDL+ALTER)
    cur.execute("SAVEPOINT sp_refresh_fn")
    try:
        cur.execute(_REFRESH_FUNCTION)
        cur.execute("RELEASE SAVEPOINT sp_refresh_fn")
    except Exception as exc:
        logger.info("[Silverfort] Skipping refresh function (owned by another user): %s", str(exc)[:100])
        cur.execute("ROLLBACK TO SAVEPOINT sp_refresh_fn")

    # 4. Create indexes
    cur.execute("SAVEPOINT sp_idx")
    try:
        cur.execute(_SCHEMA_INDEXES)
        cur.execute("RELEASE SAVEPOINT sp_idx")
    except Exception as exc:
        logger.info("[Silverfort] Skipping indexes: %s", str(exc)[:100])
        cur.execute("ROLLBACK TO SAVEPOINT sp_idx")


# ═══════════════════════════════════════════════════════════════════════════
# SQL Templates
# ═══════════════════════════════════════════════════════════════════════════

_SA_UPSERT_SQL = """
INSERT INTO silverfort_service_accounts (
    sf_guid, display_name, upn, dn, spn, domain, account_type,
    category, risk_level, is_protected, is_highly_privileged,
    is_interactive_login, is_suspected_brute_force, is_repetitive_behavior,
    is_custom_insight, sources_count, destinations_count, auth_count,
    creation_date, last_seen, last_baseline_change, baseline_change_count,
    comment, application, owner_guid, raw_payload,
    last_synced_at, is_active
) VALUES %s
ON CONFLICT (sf_guid) DO UPDATE SET
    display_name = EXCLUDED.display_name,
    upn = EXCLUDED.upn,
    dn = EXCLUDED.dn,
    spn = EXCLUDED.spn,
    domain = EXCLUDED.domain,
    account_type = EXCLUDED.account_type,
    category = EXCLUDED.category,
    risk_level = EXCLUDED.risk_level,
    is_protected = EXCLUDED.is_protected,
    is_highly_privileged = EXCLUDED.is_highly_privileged,
    is_interactive_login = EXCLUDED.is_interactive_login,
    is_suspected_brute_force = EXCLUDED.is_suspected_brute_force,
    is_repetitive_behavior = EXCLUDED.is_repetitive_behavior,
    is_custom_insight = EXCLUDED.is_custom_insight,
    sources_count = EXCLUDED.sources_count,
    destinations_count = EXCLUDED.destinations_count,
    auth_count = EXCLUDED.auth_count,
    creation_date = EXCLUDED.creation_date,
    last_seen = EXCLUDED.last_seen,
    last_baseline_change = EXCLUDED.last_baseline_change,
    baseline_change_count = EXCLUDED.baseline_change_count,
    comment = EXCLUDED.comment,
    application = EXCLUDED.application,
    owner_guid = EXCLUDED.owner_guid,
    raw_payload = EXCLUDED.raw_payload,
    last_synced_at = NOW(),
    is_active = TRUE
"""

_POLICY_UPSERT_SQL = """
INSERT INTO silverfort_policies (
    policy_id, name, is_enabled, hit_count, raw_payload,
    last_synced_at, is_active
) VALUES %s
ON CONFLICT (policy_id) DO UPDATE SET
    name = EXCLUDED.name,
    is_enabled = EXCLUDED.is_enabled,
    hit_count = EXCLUDED.hit_count,
    raw_payload = EXCLUDED.raw_payload,
    last_synced_at = NOW(),
    is_active = TRUE
"""

_INCIDENT_UPSERT_SQL = """
INSERT INTO silverfort_incidents (
    incident_id, kind, severity, status, is_archived, is_hidden,
    start_time, end_time, last_auth_timestamp, auth_count,
    main_entity_guid, main_entity_name, main_entity_type,
    summary, raw_payload,
    last_synced_at
) VALUES %s
ON CONFLICT (incident_id) DO UPDATE SET
    kind = EXCLUDED.kind,
    severity = EXCLUDED.severity,
    status = EXCLUDED.status,
    is_archived = EXCLUDED.is_archived,
    is_hidden = EXCLUDED.is_hidden,
    end_time = EXCLUDED.end_time,
    last_auth_timestamp = EXCLUDED.last_auth_timestamp,
    auth_count = EXCLUDED.auth_count,
    main_entity_guid = EXCLUDED.main_entity_guid,
    main_entity_name = EXCLUDED.main_entity_name,
    main_entity_type = EXCLUDED.main_entity_type,
    summary = EXCLUDED.summary,
    raw_payload = EXCLUDED.raw_payload,
    last_synced_at = NOW()
"""

_POLICY_DETAIL_UPSERT_SQL = """
INSERT INTO silverfort_policy_details (
    sync_run_id,
    sf_policy_id, policy_name, is_enabled, auth_type, protocols, policy_type,
    action, mfa_prompt, bridge_type,
    all_users_and_groups, users_and_groups,
    all_devices, all_destinations, sources, destinations,
    raw_payload, last_synced_at, is_active
) VALUES %s
ON CONFLICT (sf_policy_id) DO UPDATE SET
    sync_run_id = EXCLUDED.sync_run_id,
    policy_name = EXCLUDED.policy_name,
    is_enabled = EXCLUDED.is_enabled,
    auth_type = EXCLUDED.auth_type,
    protocols = EXCLUDED.protocols,
    policy_type = EXCLUDED.policy_type,
    action = EXCLUDED.action,
    mfa_prompt = EXCLUDED.mfa_prompt,
    bridge_type = EXCLUDED.bridge_type,
    all_users_and_groups = EXCLUDED.all_users_and_groups,
    users_and_groups = EXCLUDED.users_and_groups,
    all_devices = EXCLUDED.all_devices,
    all_destinations = EXCLUDED.all_destinations,
    sources = EXCLUDED.sources,
    destinations = EXCLUDED.destinations,
    raw_payload = EXCLUDED.raw_payload,
    last_synced_at = NOW(),
    is_active = TRUE
"""

_SA_POLICY_UPSERT_SQL = """
INSERT INTO silverfort_sa_policies (
    sync_run_id,
    sa_guid, is_enabled, is_block, is_alert, send_to_siem, risk_level_threshold,
    protocols, allow_all_sources, allow_all_destinations,
    allowed_sources, allowed_destinations,
    raw_payload, last_synced_at
) VALUES %s
ON CONFLICT (sa_guid) DO UPDATE SET
    sync_run_id = EXCLUDED.sync_run_id,
    is_enabled = EXCLUDED.is_enabled,
    is_block = EXCLUDED.is_block,
    is_alert = EXCLUDED.is_alert,
    send_to_siem = EXCLUDED.send_to_siem,
    risk_level_threshold = EXCLUDED.risk_level_threshold,
    protocols = EXCLUDED.protocols,
    allow_all_sources = EXCLUDED.allow_all_sources,
    allow_all_destinations = EXCLUDED.allow_all_destinations,
    allowed_sources = EXCLUDED.allowed_sources,
    allowed_destinations = EXCLUDED.allowed_destinations,
    raw_payload = EXCLUDED.raw_payload,
    last_synced_at = NOW()
"""

# ═══════════════════════════════════════════════════════════════════════════
# DB Helpers
# ═══════════════════════════════════════════════════════════════════════════

def _get_conn():
    conn = psycopg2.connect(**DB_CONFIG)
    conn.autocommit = False
    return conn


def _acquire_advisory_lock(cur) -> bool:
    cur.execute(
        "SELECT pg_try_advisory_lock(hashtextextended(%s, 0)::BIGINT)",
        (_ADVISORY_LOCK_KEY,),
    )
    return cur.fetchone()[0]


def _release_advisory_lock(cur) -> None:
    cur.execute(
        "SELECT pg_advisory_unlock(hashtextextended(%s, 0)::BIGINT)",
        (_ADVISORY_LOCK_KEY,),
    )


def _create_sync_run(cur, run_mode: str, trigger_source: str = "scheduler") -> int:
    cur.execute(
        """INSERT INTO silverfort_sync_runs (run_mode, trigger_source, status)
           VALUES (%s, %s, 'running') RETURNING id""",
        (run_mode, trigger_source),
    )
    return cur.fetchone()[0]


def _complete_sync_run(cur, run_id: int, status: str, started_at: float, **counters):
    duration_ms = int((time.time() - started_at) * 1000)
    cur.execute(
        """UPDATE silverfort_sync_runs SET
               completed_at = NOW(), status = %s, duration_ms = %s,
               advisory_lock_acquired = TRUE,
               service_accounts_fetched = %s, service_accounts_upserted = %s,
               policies_fetched = %s, policies_upserted = %s,
               incidents_fetched = %s, incidents_upserted = %s,
               sa_deactivated = %s, error_message = %s
           WHERE id = %s""",
        (
            status, duration_ms,
            counters.get("sa_fetched", 0), counters.get("sa_upserted", 0),
            counters.get("pol_fetched", 0), counters.get("pol_upserted", 0),
            counters.get("inc_fetched", 0), counters.get("inc_upserted", 0),
            counters.get("sa_deactivated", 0), counters.get("error_message"),
            run_id,
        ),
    )


def _batch_upsert(cur, sql: str, values: list[tuple]) -> int:
    """Batch upsert using execute_values in UPSERT_BATCH_SIZE chunks."""
    total = 0
    for i in range(0, len(values), UPSERT_BATCH_SIZE):
        batch = values[i : i + UPSERT_BATCH_SIZE]
        psycopg2.extras.execute_values(cur, sql, batch)
        total += len(batch)
    return total


def _get_last_successful_sync_time(cur) -> Optional[str]:
    cur.execute(
        """SELECT started_at FROM silverfort_sync_runs
           WHERE status IN ('success', 'partial_success')
           ORDER BY started_at DESC LIMIT 1""",
    )
    row = cur.fetchone()
    if row and row[0]:
        return row[0].strftime("%Y-%m-%dT%H:%M:%SZ")
    return None


def _deactivate_missing_sa(cur, seen_guids: list[str]) -> int:
    """Mark service accounts not returned by the API as inactive."""
    if not seen_guids:
        return 0
    cur.execute(
        """UPDATE silverfort_service_accounts
           SET is_active = FALSE
           WHERE sf_guid != ALL(%s) AND is_active = TRUE""",
        (seen_guids,),
    )
    return cur.rowcount


def _deactivate_missing_policies(cur, seen_ids: list[int]) -> int:
    if not seen_ids:
        return 0
    cur.execute(
        """UPDATE silverfort_policies
           SET is_active = FALSE
           WHERE policy_id != ALL(%s) AND is_active = TRUE""",
        (seen_ids,),
    )
    return cur.rowcount


# ═══════════════════════════════════════════════════════════════════════════
# CMDB Server Cross-Reference (getEntityRisk)
# ═══════════════════════════════════════════════════════════════════════════

def _compute_server_compliance(cur, client: SilverfortClient, run_id: int) -> tuple[int, int]:
    """Cross-reference cmdb_servers against Silverfort getEntityRisk API.
    Snapshot pattern: keeps only current run_id rows (like Umbrella compliance).
    Returns (servers_fetched, rows_inserted).
    """
    # Gate: skip if cmdb_servers table doesn't exist
    try:
        cur.execute(
            "SELECT 1 FROM information_schema.tables "
            "WHERE table_name = 'cmdb_servers' AND table_schema = 'public'"
        )
        if not cur.fetchone():
            logger.info("[Silverfort] cmdb_servers table not found — skipping server compliance")
            return (0, 0)
    except Exception:
        return (0, 0)

    # Fetch active servers (deduplicated by name, exclude IP-only names)
    cur.execute("""
        SELECT DISTINCT ON (UPPER(name))
               name, type, operating_system, ip_address, location, install_status
        FROM cmdb_servers
        WHERE deleted_at IS NULL
          AND name IS NOT NULL AND name != ''
          AND name NOT LIKE '10.%%'
          AND name NOT LIKE '%%.%%.%%.%%'
        ORDER BY UPPER(name), updated_at DESC NULLS LAST
    """)
    servers = cur.fetchall()
    if not servers:
        logger.info("[Silverfort] No CMDB servers to evaluate")
        return (0, 0)

    logger.info("[Silverfort] Evaluating %d CMDB servers against getEntityRisk API (30 workers)...", len(servers))

    # Build hostname→server_row lookup
    server_map: dict[str, tuple] = {s[0]: s for s in servers}
    hostnames = list(server_map.keys())

    # Parallel batch API calls (30 concurrent workers, 5s timeout per call)
    risk_results = client.fetch_entity_risk_batch(hostnames, max_workers=30)

    # Map results to DB rows
    results: list[tuple] = []
    for hostname, server_row in server_map.items():
        risk = risk_results.get(hostname)
        found = risk is not None
        results.append((
            run_id,                                        # sync_run_id
            hostname,                                      # cmdb_server_name
            server_row[1],                                 # cmdb_server_type
            server_row[2],                                 # cmdb_os
            server_row[3],                                 # cmdb_ip
            server_row[4],                                 # cmdb_location
            server_row[5],                                 # cmdb_install_status
            risk.get("risk") if found else None,           # sf_risk_level
            risk.get("reasons", []) if found else [],      # sf_risk_reasons
            found,                                         # sf_found
            "monitored" if found else "not_in_silverfort", # compliance_status
            ("Risk: " + risk["risk"] + " \u2014 " + ", ".join(risk.get("reasons", [])))
                if found else "Server not found in Silverfort",
        ))

    # Snapshot: delete previous runs' rows (keep only current)
    cur.execute("DELETE FROM silverfort_server_compliance WHERE sync_run_id != %s", (run_id,))

    # Batch INSERT
    if results:
        insert_sql = """
            INSERT INTO silverfort_server_compliance (
                sync_run_id, cmdb_server_name, cmdb_server_type, cmdb_os,
                cmdb_ip, cmdb_location, cmdb_install_status,
                sf_risk_level, sf_risk_reasons, sf_found,
                compliance_status, compliance_detail
            ) VALUES %s
            ON CONFLICT (cmdb_server_name, sync_run_id) DO UPDATE SET
                sf_risk_level = EXCLUDED.sf_risk_level,
                sf_risk_reasons = EXCLUDED.sf_risk_reasons,
                sf_found = EXCLUDED.sf_found,
                compliance_status = EXCLUDED.compliance_status,
                compliance_detail = EXCLUDED.compliance_detail,
                evaluated_at = NOW()
        """
        for i in range(0, len(results), UPSERT_BATCH_SIZE):
            batch = results[i : i + UPSERT_BATCH_SIZE]
            psycopg2.extras.execute_values(cur, insert_sql, batch)

    monitored = sum(1 for r in results if r[9])  # sf_found = True
    logger.info("[Silverfort] Server compliance: %d evaluated, %d monitored, %d not found",
                len(results), monitored, len(results) - monitored)
    return (len(servers), len(results))


# ═══════════════════════════════════════════════════════════════════════════
# Access Path Computation (Critical Asset Protection)
# ═══════════════════════════════════════════════════════════════════════════

def _compute_access_paths(cur, run_id: int) -> int:
    """Build identity→asset path table by cross-referencing SAs, policies, and incidents.

    For each SA, determines:
    - Which policies cover it (via usersAndGroups matching)
    - What destinations those policies target
    - Incident count linked to the SA
    - Effective blast radius (destinations_count)
    - Observed flag (auth_count > 0 heuristic)
    - Status: protected / weak_active / active_unprotected / latent_unprotected

    Snapshot pattern: deletes previous run rows, inserts current.
    """
    # 1. Get all active SAs
    cur.execute("""
        SELECT sf_guid, display_name, account_type, category, risk_level,
               is_protected, sources_count, destinations_count, auth_count
        FROM silverfort_service_accounts WHERE is_active = TRUE
    """)
    sa_rows = cur.fetchall()
    if not sa_rows:
        logger.info("[Silverfort] No active SAs — skipping access path computation")
        return 0

    # 2. Get all enabled policy details with destinations
    cur.execute("""
        SELECT sf_policy_id, policy_name, action, is_enabled,
               all_users_and_groups, users_and_groups,
               all_destinations, destinations
        FROM silverfort_policy_details WHERE is_active = TRUE AND is_enabled = TRUE
    """)
    policies = cur.fetchall()

    # 3. Get incident counts per SA guid
    cur.execute("""
        SELECT main_entity_guid, COUNT(*) as cnt
        FROM silverfort_incidents WHERE status = 'open'
        GROUP BY main_entity_guid
    """)
    incident_map = {row[0]: row[1] for row in cur.fetchall()}

    # 4. Get SA policy configs (allowed destinations per SA)
    cur.execute("""
        SELECT sa_guid, allowed_destinations, allow_all_destinations, is_enabled, is_block, is_alert
        FROM silverfort_sa_policies
    """)
    sa_policy_map = {row[0]: row for row in cur.fetchall()}
    # Build blast radius map from SA policy allowed_destinations count
    sa_blast_map: dict[str, int] = {}
    for sa_guid, dests_json, allow_all, enabled, block, alert in sa_policy_map.values():
        dests = json.loads(dests_json) if isinstance(dests_json, str) else (dests_json or [])
        sa_blast_map[sa_guid] = len(dests)

    # 5. Build SA name→guid lookup for policy matching
    sa_name_lower = {}
    for sa in sa_rows:
        name_l = (sa[1] or "").lower()
        if name_l:
            sa_name_lower[name_l] = sa[0]  # display_name → guid

    # 6. Build paths
    paths: list[tuple] = []
    for sa in sa_rows:
        guid, name, acct_type, category, risk, is_prot, src_cnt, dst_cnt, auth_cnt = sa
        incidents = incident_map.get(guid, 0)
        # Use SA policy allowed_destinations count as blast radius (SA API destinations_count is always 0)
        eff_blast = sa_blast_map.get(guid, int(dst_cnt or 0))
        observed = (int(auth_cnt or 0)) > 0

        # Identity type mapping
        itype = "Service Account"
        cat_l = (category or "").lower()
        type_l = (acct_type or "").lower()
        if "admin" in type_l:
            itype = "Admin Account"
        elif "built" in type_l or "system" in (name or "").lower():
            itype = "Built-in Account"
        elif "user" in type_l and cat_l not in ("machine_to_machine", "scanners"):
            itype = "User Account"

        # Find matching policies for this SA
        # Silverfort policy matching logic:
        #   allUsersAndGroups=True → applies to ALL identities
        #   usersAndGroups entries with excluded=True → EXEMPTED from the policy
        #   usersAndGroups entries with excluded=False/null → COVERED by the policy
        # An SA matches a policy if:
        #   (a) allUsersAndGroups=True AND SA is not excluded, OR
        #   (b) SA's guid or displayName is listed with excluded=False/null
        matched_policies: list[tuple] = []
        for pol in policies:
            pol_id, pol_name, action, enabled, all_users, users_json, all_dest, dest_json = pol

            if all_users:
                # Policy applies to everyone — check if SA is explicitly excluded
                users = json.loads(users_json) if isinstance(users_json, str) else (users_json or [])
                is_excluded = False
                for u in users:
                    if u.get("excluded") is True:
                        u_id = (u.get("identifier") or "").lower()
                        u_name = (u.get("displayName") or "").lower()
                        if u_id == guid.lower() or (u_name and u_name == (name or "").lower()):
                            is_excluded = True
                            break
                if not is_excluded:
                    matched_policies.append(pol)
            elif users_json:
                users = json.loads(users_json) if isinstance(users_json, str) else (users_json or [])
                # Check if SA is explicitly listed as COVERED (not excluded)
                for u in users:
                    if u.get("excluded") is True:
                        continue  # Skip excluded entries
                    u_id = (u.get("identifier") or "").lower()
                    u_name = (u.get("displayName") or "").lower()
                    if u_id == guid.lower() or (u_name and u_name == (name or "").lower()):
                        matched_policies.append(pol)
                        break

        if matched_policies:
            for pol in matched_policies:
                pol_id, pol_name, action, enabled, all_users, users_json, all_dest, dest_json = pol
                status = "protected" if action in ("mfa", "block") else "weak_active"

                if all_dest:
                    paths.append((
                        run_id, guid, name or "", itype,
                        "All Destinations", "all", "policy_all_destinations",
                        action, pol_name, str(pol_id),
                        risk or "unknown", incidents, eff_blast, 0,
                        observed, status,
                    ))
                else:
                    dests = json.loads(dest_json) if isinstance(dest_json, str) else (dest_json or [])
                    if not dests:
                        # Policy has specific users but no specific destinations — treat as all
                        paths.append((
                            run_id, guid, name or "", itype,
                            "All Destinations", "all", "policy_no_dest_listed",
                            action, pol_name, str(pol_id),
                            risk or "unknown", incidents, eff_blast, 0,
                            observed, status,
                        ))
                    else:
                        for dest in dests:
                            dest_name = dest.get("displayName") or dest.get("identifier") or dest.get("name") or dest.get("key") or "unknown"
                            dest_type = _classify_asset(dest_name)
                            paths.append((
                                run_id, guid, name or "", itype,
                                dest_name, dest_type, "policy_destination",
                                action, pol_name, str(pol_id),
                                risk or "unknown", incidents, eff_blast, 0,
                                observed, status,
                            ))
        else:
            # No global policy coverage — check SA-level policy config
            sa_pol = sa_policy_map.get(guid)
            # sa_pol: [0]=sa_guid, [1]=allowed_destinations, [2]=allow_all_dest, [3]=is_enabled, [4]=is_block, [5]=is_alert
            if sa_pol and sa_pol[3]:  # is_enabled
                allowed_dests_json = sa_pol[1]
                allowed_dests = json.loads(allowed_dests_json) if isinstance(allowed_dests_json, str) else (allowed_dests_json or [])
                # Derive action: block → "block", alert-only → "mon", else → "mfa"
                if sa_pol[4]:  # is_block
                    action = "block"
                elif sa_pol[5]:  # is_alert (NOTIFY/monitor)
                    action = "mon"
                else:
                    action = "mfa"
                status = "protected" if action in ("mfa", "block") else "weak_active"
                if sa_pol[2] or not allowed_dests:  # allow_all_destinations or empty list
                    paths.append((
                        run_id, guid, name or "", itype,
                        "All Destinations", "all", "sa_policy_all",
                        action, "SA Policy", guid,
                        risk or "unknown", incidents, eff_blast, 0,
                        observed, status,
                    ))
                else:
                    for dest in allowed_dests:
                        dest_name = dest.get("identifier") or dest.get("key") or "unknown"
                        dest_type = _classify_asset(dest_name)
                        paths.append((
                            run_id, guid, name or "", itype,
                            dest_name, dest_type, "sa_allowed_dest",
                            action, "SA Policy", guid,
                            risk or "unknown", incidents, eff_blast, 0,
                            observed, status,
                        ))
            else:
                # Completely unprotected (SA policy disabled or absent)
                status = "active_unprotected" if observed else "latent_unprotected"
                paths.append((
                    run_id, guid, name or "", itype,
                    "Unprotected", "unknown", "no_policy",
                    "none", None, None,
                    risk or "unknown", incidents, eff_blast, 0,
                    observed, status,
                ))

    # 7. Snapshot: delete previous run rows
    cur.execute("DELETE FROM silverfort_access_paths WHERE sync_run_id != %s", (run_id,))

    # 8. Batch insert
    if paths:
        insert_sql = """
            INSERT INTO silverfort_access_paths (
                sync_run_id, sa_guid, identity_name, identity_type,
                asset_name, asset_type, asset_source,
                policy_action, policy_name, policy_id,
                risk_level, incident_count, eff_blast, obs_blast,
                observed, status
            ) VALUES %s
        """
        for i in range(0, len(paths), UPSERT_BATCH_SIZE):
            batch = paths[i : i + UPSERT_BATCH_SIZE]
            psycopg2.extras.execute_values(cur, insert_sql, batch)

    logger.info("[Silverfort] Access paths: %d paths computed for %d SAs (%d policies matched)",
                len(paths), len(sa_rows), len(policies))
    return len(paths)


# ═══════════════════════════════════════════════════════════════════════════
# Main Sync Functions
# ═══════════════════════════════════════════════════════════════════════════

def run_daily_sync(skip_db_log: bool = False) -> dict:
    """Run a full daily sync: SA + policies + incidents (incremental)."""
    return _run(RunMode.LIVE, skip_db_log=skip_db_log)


def run_backfill(skip_db_log: bool = False) -> dict:
    """Run a backfill: fetches all incidents from 2024-01-01."""
    return _run(RunMode.BACKFILL, skip_db_log=skip_db_log)


def _run(mode: RunMode, skip_db_log: bool = False) -> dict:
    t0 = time.time()
    conn = None
    cur = None
    run_id = None
    lock_held = False

    result: dict[str, Any] = {
        "status": "failed",
        "run_id": None,
        "sa_fetched": 0, "sa_upserted": 0,
        "pol_fetched": 0, "pol_upserted": 0,
        "inc_fetched": 0, "inc_upserted": 0,
        "sa_deactivated": 0,
        "srv_fetched": 0, "srv_upserted": 0,
        "pol_detail_fetched": 0, "pol_detail_upserted": 0,
        "sa_pol_fetched": 0, "sa_pol_upserted": 0,
        "access_paths_computed": 0,
    }

    try:
        conn = _get_conn()
        cur = conn.cursor()

        # 0. Auto-create schema on first run
        _ensure_schema(cur)
        conn.commit()

        # 1. Advisory lock
        lock_held = _acquire_advisory_lock(cur)
        conn.commit()
        if not lock_held:
            logger.warning("Advisory lock held by another process — aborting")
            result["status"] = "aborted_duplicate"
            return result

        # 2. Create sync run
        run_id = _create_sync_run(cur, mode.value, "scheduler")
        conn.commit()
        result["run_id"] = run_id

        client = SilverfortClient()

        # 3. Fetch & upsert service accounts
        logger.info("[Silverfort] Fetching service accounts...")
        sa_raw = client.fetch_service_accounts()
        result["sa_fetched"] = len(sa_raw)

        sa_values = [map_service_account(sa) for sa in sa_raw]
        result["sa_upserted"] = _batch_upsert(cur, _SA_UPSERT_SQL, sa_values)

        # Deactivate SAs not seen in this sync (LIVE mode only)
        # Safety: only deactivate if we got a meaningful response (>10 records)
        if mode == RunMode.LIVE and len(sa_raw) > 10:
            seen_guids = [sa.get("guid", "") for sa in sa_raw if sa.get("guid")]
            result["sa_deactivated"] = _deactivate_missing_sa(cur, seen_guids)

        conn.commit()

        # 4. Fetch & upsert policies
        logger.info("[Silverfort] Fetching policies...")
        pol_raw = client.fetch_policies()
        result["pol_fetched"] = len(pol_raw)

        pol_values = [map_policy(p) for p in pol_raw]
        result["pol_upserted"] = _batch_upsert(cur, _POLICY_UPSERT_SQL, pol_values)

        if mode == RunMode.LIVE and len(pol_raw) > 0:
            seen_ids = [int(p["id"]) for p in pol_raw]
            _deactivate_missing_policies(cur, seen_ids)

        conn.commit()

        # 5. Fetch & upsert incidents
        logger.info("[Silverfort] Fetching incidents...")
        if mode == RunMode.BACKFILL:
            from_time = "2024-01-01T00:00:00Z"
        else:
            from_time = _get_last_successful_sync_time(cur)

        inc_raw = client.fetch_incidents(from_time=from_time)
        result["inc_fetched"] = len(inc_raw)

        inc_values = [map_incident(inc) for inc in inc_raw]
        result["inc_upserted"] = _batch_upsert(cur, _INCIDENT_UPSERT_SQL, inc_values)
        conn.commit()

        # 5.5. CMDB Server cross-reference (getEntityRisk per server)
        # Skip on BACKFILL — only run on LIVE/ONE_TIME (like S1/Umbrella compliance)
        if mode in (RunMode.LIVE, RunMode.ONE_TIME):
            logger.info("[Silverfort] CMDB server cross-reference...")
            srv_fetched, srv_upserted = _compute_server_compliance(cur, client, run_id)
            result["srv_fetched"] = srv_fetched
            result["srv_upserted"] = srv_upserted
            conn.commit()
        else:
            logger.info("[Silverfort] Skipping server compliance (backfill mode)")

        # 5.6 Fetch policy details (v2 Index — users, sources, destinations, action)
        logger.info("[Silverfort] Fetching policy details (v2)...")
        try:
            pol_detail_raw = client.fetch_policy_details()
            result["pol_detail_fetched"] = len(pol_detail_raw)
            if pol_detail_raw:
                pol_detail_values = [map_policy_detail(p, run_id) for p in pol_detail_raw]
                result["pol_detail_upserted"] = _batch_upsert(cur, _POLICY_DETAIL_UPSERT_SQL, pol_detail_values)
            conn.commit()
        except Exception as exc:
            logger.warning("[Silverfort] Policy details fetch failed (non-fatal): %s", str(exc)[:200])
            conn.rollback()

        # 5.7 Fetch per-SA policies (batch, ALL active SAs — rich source/dest data)
        if mode in (RunMode.LIVE, RunMode.ONE_TIME):
            logger.info("[Silverfort] Fetching per-SA policies (all active SAs)...")
            try:
                cur.execute(
                    "SELECT sf_guid FROM silverfort_service_accounts "
                    "WHERE is_active = TRUE"
                )
                all_sa_guids = [row[0] for row in cur.fetchall()]
                if all_sa_guids:
                    sa_pol_results = client.fetch_sa_policies_batch(all_sa_guids, max_workers=20)
                    result["sa_pol_fetched"] = len(all_sa_guids)
                    sa_pol_values = [
                        map_sa_policy(guid, pol, run_id)
                        for guid, pol in sa_pol_results.items()
                        if pol is not None
                    ]
                    if sa_pol_values:
                        result["sa_pol_upserted"] = _batch_upsert(cur, _SA_POLICY_UPSERT_SQL, sa_pol_values)
                conn.commit()
            except Exception as exc:
                logger.warning("[Silverfort] SA policies fetch failed (non-fatal): %s", str(exc)[:200])
                conn.rollback()

        # 5.8 Compute access paths (Critical Asset Protection data)
        if mode in (RunMode.LIVE, RunMode.ONE_TIME):
            logger.info("[Silverfort] Computing access paths (CAP data)...")
            try:
                result["access_paths_computed"] = _compute_access_paths(cur, run_id)
                conn.commit()
            except Exception as exc:
                logger.warning("[Silverfort] Access path computation failed (non-fatal): %s", str(exc)[:200])
                conn.rollback()

        # 6. Compute summary (may fail if new tables don't exist yet — non-fatal)
        logger.info("[Silverfort] Computing summary...")
        try:
            cur.execute("SELECT refresh_sf_summary(%s)", (run_id,))
            conn.commit()
        except Exception as exc:
            logger.warning("[Silverfort] refresh_sf_summary failed (non-fatal, new tables may not exist): %s",
                           str(exc)[:200])
            conn.rollback()

        # 7. Complete
        counters = {k: v for k, v in result.items() if k not in ("status", "run_id", "error_message")}
        _complete_sync_run(cur, run_id, "success", t0, **counters)
        conn.commit()
        result["status"] = "success"

        elapsed = int((time.time() - t0) * 1000)
        logger.info(
            "[Silverfort] Sync complete in %dms — SA: %d, Policies: %d, Incidents: %d, Servers: %d",
            elapsed, result["sa_upserted"], result["pol_upserted"],
            result["inc_upserted"], result["srv_upserted"],
        )

    except Exception as exc:
        logger.exception("[Silverfort] Sync failed: %s", exc)
        result["status"] = "failed"
        result["error_message"] = str(exc)[:500]
        if conn:
            try:
                conn.rollback()
            except Exception:
                pass
        if conn and cur and run_id:
            try:
                err_counters = {k: v for k, v in result.items() if k not in ("status", "run_id", "error_message")}
                _complete_sync_run(cur, run_id, "failed", t0,
                                   error_message=str(exc)[:500], **err_counters)
                conn.commit()
            except Exception:
                pass

    finally:
        # Release advisory lock before closing connection
        if lock_held and cur and conn:
            try:
                _release_advisory_lock(cur)
                conn.commit()
            except Exception:
                logger.warning("[Silverfort] Failed to release advisory lock")
        if cur:
            try:
                cur.close()
            except Exception:
                pass
        if conn:
            try:
                conn.close()
            except Exception:
                pass

    return result
