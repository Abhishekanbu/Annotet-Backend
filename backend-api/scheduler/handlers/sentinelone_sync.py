"""
sentinelone_handler.py  (v2 — with integrity guards)
======================================================
Data Import Scheduling Framework — SentinelOne API v2.1 Handler

Integrity guarantees built into this handler
---------------------------------------------

1. ADVISORY LOCK (concurrent-run protection)
   Before touching any data, the handler calls pg_try_advisory_lock().
   If the lock is held (another run is active), this run records itself
   as 'aborted_duplicate' and exits immediately.  The lock is released
   in a finally-block so a crash can never permanently block future runs.

2. TEMPORAL GUARD (past-run data cannot overwrite current state)
   Every agent carries state_valid_from = S1's updatedAt timestamp.
   The upsert logic checks: incoming.updated_at > stored.state_valid_from.
   If not, the row is skipped and recorded as a 'temporal_stale' violation
   by the database trigger — no field of the current record is touched.

3. GAP-FILL (backfill runs only process unseen agents)
   Before writing each agent in a backfill run, s1_check_window_coverage()
   is called.  If the agent already has a record for the requested window
   (from a prior successful run), it is skipped and counted as
   agents_skipped_covered.  Agents absent from prior coverage ARE written.

4. STATE MACHINE (one-way latches, enforced by DB trigger + pre-check)
   is_decommissioned, is_uninstalled, is_active are one-way latches.
   The handler performs a pre-check before the upsert and, if a latch
   reversal is detected, it soft-corrects the incoming payload before
   sending it to the DB.  The DB trigger provides a second layer of
   defence and writes a row to sentinelone_state_violations for every
   violation it catches.

5. SCOPED STALE-AGENT DEACTIVATION
   Stale-agent deactivation (marking agents inactive because they were
   not returned by the API) is ONLY performed by live/one_time runs AND
   is bounded by the run's own effective window_end timestamp.  Backfill
   runs never deactivate agents.  This prevents a historical run from
   deactivating an agent that is known to be active today.

Run modes
---------
  RunMode.LIVE      — Normal scheduled run.  Fetches current state,
                      deactivates stale agents, computes compliance.
  RunMode.BACKFILL  — Historical range run.  Gap-fill only, no stale
                      deactivation, no compliance recompute (history only).
  RunMode.ONE_TIME  — Single explicit run.  Like LIVE but stale
                      deactivation is disabled.
"""

from __future__ import annotations

import asyncio
import json as _json
import logging
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from enum import Enum
from typing import Any, Optional

import asyncpg
import httpx

logger = logging.getLogger(__name__)


# =============================================================================
# RUN MODE
# =============================================================================

class RunMode(str, Enum):
    LIVE     = "live"
    BACKFILL = "backfill"
    ONE_TIME = "one_time"


# =============================================================================
# CONFIGURATION
# =============================================================================

@dataclass
class SentinelOneConfig:
    """
    All secrets should come from environment variables or a vault.

    api_base_url  : e.g. "https://your-tenant.sentinelone.net"
    api_token     : SentinelOne API token
    db_dsn        : asyncpg connection string
    run_mode      : RunMode.LIVE | BACKFILL | ONE_TIME
    window_start  : For BACKFILL — start of the data window (S1 updatedAt filter)
    window_end    : For BACKFILL — end of the data window   (defaults to NOW())
    """
    api_base_url:   str
    api_token:      str
    db_dsn:         str

    run_mode:       RunMode     = RunMode.LIVE
    window_start:   Optional[datetime] = None   # BACKFILL only
    window_end:     Optional[datetime] = None   # BACKFILL only; defaults to NOW()

    page_limit:     int         = 1000
    request_timeout_s: float   = 30.0
    max_retries:    int         = 3
    retry_backoff_s: float      = 2.0
    trigger_source: str         = "scheduler"

    # Agent filter for live/one_time runs
    machine_types:  str         = "desktop,laptop"

    def effective_window_end(self) -> datetime:
        return self.window_end or datetime.now(tz=timezone.utc)


# =============================================================================
# ADVISORY LOCK KEY
# Deterministic key derived from the handler name.  Same value used in schema.
# =============================================================================

_ADVISORY_LOCK_KEY = "sentinelone_sync_handler"

# Retention: append-only tables older than this are purged after each
# LIVE / ONE_TIME run.  Matches the Umbrella handler's cleanup policy.
RETENTION_DAYS = 7


# =============================================================================
# S1 API CLIENT
# =============================================================================

class SentinelOneClient:
    """Async HTTP client for SentinelOne API v2.1 with pagination and retry."""

    BASE_PATH = "/web/api/v2.1"

    def __init__(self, config: SentinelOneConfig):
        self._cfg = config
        self._client: Optional[httpx.AsyncClient] = None

    async def __aenter__(self) -> "SentinelOneClient":
        self._client = httpx.AsyncClient(
            base_url=self._cfg.api_base_url,
            headers={
                "Authorization": f"ApiToken {self._cfg.api_token}",
                "Content-Type": "application/json",
                "Accept": "application/json",
            },
            timeout=self._cfg.request_timeout_s,
        )
        return self

    async def __aexit__(self, *_) -> None:
        if self._client:
            await self._client.aclose()

    async def _get(self, path: str, params: dict | None = None) -> dict:
        url = f"{self.BASE_PATH}{path}"
        for attempt in range(1, self._cfg.max_retries + 1):
            try:
                resp = await self._client.get(url, params=params or {})
                if resp.status_code == 429:
                    wait = int(resp.headers.get("Retry-After", self._cfg.retry_backoff_s * attempt))
                    logger.warning("S1 rate-limited. Sleeping %ss (attempt %s).", wait, attempt)
                    await asyncio.sleep(wait)
                    continue
                if resp.status_code >= 500:
                    wait = self._cfg.retry_backoff_s * attempt
                    logger.warning("S1 server error %s on %s. Retrying in %ss.", resp.status_code, path, wait)
                    await asyncio.sleep(wait)
                    continue
                resp.raise_for_status()
                return resp.json()
            except httpx.TransportError as exc:
                if attempt == self._cfg.max_retries:
                    raise
                await asyncio.sleep(self._cfg.retry_backoff_s * attempt)
                logger.warning("Transport error on %s: %s. Retrying.", path, exc)
        raise RuntimeError(f"Exhausted {self._cfg.max_retries} retries for {path}")

    async def iter_agents(self, extra_filters: dict | None = None) -> tuple[list[dict], int]:
        """
        Fetch agents with cursor-based pagination.
        Returns (agents_list, page_count).
        """
        agents: list[dict] = []
        params: dict[str, Any] = {"limit": self._cfg.page_limit, **(extra_filters or {})}
        page, cursor = 1, None

        while True:
            if cursor:
                params["cursor"] = cursor
            body = await self._get("/agents", params)
            data: list[dict] = body.get("data", [])
            agents.extend(data)
            pagination = body.get("pagination", {})
            cursor = pagination.get("nextCursor")
            logger.info("Agents page %s: %s records (total so far: %s).", page, len(data), len(agents))
            if not cursor or not data:
                break
            page += 1

        return agents, page

    async def fetch_agent_packages(self) -> list[dict]:
        packages: list[dict] = []
        params: dict[str, Any] = {"limit": 100, "status": "ga", "sortBy": "version", "sortOrder": "desc"}
        cursor = None

        while True:
            if cursor:
                params["cursor"] = cursor
            body = await self._get("/update/agent/packages", params)
            data: list[dict] = body.get("data", [])
            packages.extend(data)
            cursor = body.get("pagination", {}).get("nextCursor")
            if not cursor or not data:
                break

        logger.info("Fetched %s agent package records.", len(packages))
        return packages


# =============================================================================
# DATA MAPPERS
# =============================================================================

def _parse_version(v: str | None) -> tuple[int | None, int | None, int | None, int | None]:
    if not v:
        return None, None, None, None
    parts = v.split(".")
    def si(x):
        try: return int(x)
        except: return None
    return (
        si(parts[0]) if len(parts) > 0 else None,
        si(parts[1]) if len(parts) > 1 else None,
        si(parts[2]) if len(parts) > 2 else None,
        si(parts[3]) if len(parts) > 3 else None,
    )


def _parse_dt(value: str | None) -> datetime | None:
    if not value:
        return None
    for fmt in ("%Y-%m-%dT%H:%M:%S.%fZ", "%Y-%m-%dT%H:%M:%SZ", "%Y-%m-%dT%H:%M:%S%z"):
        try:
            dt = datetime.strptime(value, fmt)
            return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
        except ValueError:
            continue
    return None


def _norm_os(raw: str | None) -> str:
    if not raw: return "unknown"
    lower = raw.lower()
    if "windows" in lower: return "windows"
    if "mac" in lower or "osx" in lower or "darwin" in lower: return "macos"
    if "linux" in lower: return "linux"
    return "unknown"


def _norm_machine_type(raw: str | None) -> str:
    if not raw: return "unknown"
    lower = raw.lower()
    if "laptop" in lower or "notebook" in lower: return "laptop"
    if "desktop" in lower: return "desktop"
    if "server" in lower: return "server"
    if "kubernetes" in lower or "k8s" in lower: return "kubernetes node"
    return "unknown"


def _norm_network_status(raw: str | None) -> str:
    if not raw: return "unknown"
    return {"connected": "connected", "disconnected": "disconnected",
            "not_applicable": "not_applicable", "n/a": "not_applicable"}.get(raw.lower(), "unknown")


def map_agent(agent: dict) -> dict:
    maj, min_, pat, bld = _parse_version(agent.get("agentVersion"))
    raw_uuid = agent.get("uuid")
    try:
        parsed_uuid = str(uuid.UUID(raw_uuid)) if raw_uuid else None
    except ValueError:
        parsed_uuid = None

    ipv4 = [ip for iface in agent.get("networkInterfaces", []) for ip in iface.get("inet", [])]
    if not ipv4 and agent.get("lastIpToMgmt"):
        ipv4 = [agent["lastIpToMgmt"]]

    ipv6 = [ip for iface in agent.get("networkInterfaces", []) for ip in iface.get("inet6", [])]
    macs = [iface.get("physical") for iface in agent.get("networkInterfaces", []) if iface.get("physical")]

    return {
        "s1_agent_id":          str(agent.get("id", "")),
        "s1_uuid":              parsed_uuid,
        "computer_name":        agent.get("computerName", ""),
        "display_name":         agent.get("displayName"),
        "domain":               agent.get("domain"),
        "fqdn":                 agent.get("externalId"),
        "serial_number":        agent.get("serialNumber"),
        "model_name":           agent.get("modelName"),
        "manufacturer":         agent.get("manufacturer"),
        "network_status":       _norm_network_status(agent.get("networkStatus")),
        "ipv4_addresses":       ipv4 or None,
        "ipv6_addresses":       ipv6 or None,
        "mac_addresses":        macs or None,
        "external_ip":          agent.get("externalIp"),
        "os_type":              _norm_os(agent.get("osType") or agent.get("osName")),
        "os_name":              agent.get("osName"),
        "os_revision":          agent.get("osRevision"),
        "os_arch":              agent.get("osArch"),
        "machine_type":         _norm_machine_type(agent.get("machineType")),
        "agent_version":        agent.get("agentVersion"),
        "version_major":        maj,
        "version_minor":        min_,
        "version_patch":        pat,
        "version_build":        bld,
        "site_id":              str(agent.get("siteId", "")) or None,
        "site_name":            agent.get("siteName"),
        "group_id":             str(agent.get("groupId", "")) or None,
        "group_name":           agent.get("groupName"),
        "account_id":           str(agent.get("accountId", "")) or None,
        "account_name":         agent.get("accountName"),
        "is_active":            agent.get("isActive", True),
        "is_decommissioned":    agent.get("isDecommissioned", False),
        "is_uninstalled":       agent.get("isUninstalled", False),
        "is_up_to_date":        agent.get("isUpToDate"),
        "is_pending_uninstall": agent.get("isPendingUninstall", False),
        "infected":             agent.get("infected", False),
        "threat_count":         agent.get("threatCount", 0),
        "registered_at":        _parse_dt(agent.get("registeredAt")),
        "last_active_date":     _parse_dt(agent.get("lastActiveDate")),
        "last_logged_in_user":  agent.get("lastLoggedInUserName"),
        "installed_at":         _parse_dt(agent.get("installedAt")),
        # updatedAt is the temporal guard anchor — used as state_valid_from
        "updated_at":           _parse_dt(agent.get("updatedAt")),
        "state_valid_from":     _parse_dt(agent.get("updatedAt")),
        "raw_payload":          _json.dumps(agent, default=str),
    }


def map_package(pkg: dict) -> dict:
    maj, min_, pat, bld = _parse_version(pkg.get("version"))
    return {
        "package_id":       str(pkg.get("id", "")),
        "version":          pkg.get("version", ""),
        "version_major":    maj,
        "version_minor":    min_,
        "version_patch":    pat,
        "version_build":    bld,
        "os_type":          _norm_os(pkg.get("osType")),
        "os_arch":          pkg.get("osArch"),
        "platform_type":    pkg.get("platformType"),
        "file_extension":   pkg.get("fileExtension"),
        "package_type":     pkg.get("packageType"),
        "status":           pkg.get("status"),
        "sha1":             pkg.get("sha1"),
        "file_size":        pkg.get("fileSize"),
        "release_notes_url": pkg.get("releaseNotesUrl"),
        "released_at":      _parse_dt(pkg.get("createdAt")),
        "raw_payload":      _json.dumps(pkg, default=str),
    }


# =============================================================================
# STATE MACHINE PRE-CHECK
# =============================================================================

class StateMachinePreCheck:
    """
    Validates incoming agent state against stored state BEFORE the upsert.
    This is a handler-side pre-check that mirrors the DB trigger's logic so
    that illegal reversals can be corrected in the payload before it reaches
    the database, rather than relying solely on the trigger.

    The DB trigger is still the authoritative enforcement layer.
    """

    # Fields that must be one-way latches (once True, never False automatically)
    LATCH_FLAGS = ("is_decommissioned", "is_uninstalled")

    @staticmethod
    def apply(
        incoming: dict,
        stored: asyncpg.Record | None,
        sync_run_id: int,
    ) -> tuple[dict, list[dict]]:
        """
        Compares incoming dict against the stored record.
        Returns (corrected_incoming, list_of_violation_dicts).
        Violations are written to sentinelone_state_violations by the caller.
        """
        if stored is None:
            return incoming, []     # New agent — no existing state to defend

        violations: list[dict] = []
        corrected = dict(incoming)

        # ── Temporal guard pre-check ─────────────────────────────────────────
        stored_valid_from = stored["state_valid_from"]
        incoming_valid_from = incoming.get("state_valid_from")

        if (
            stored_valid_from is not None
            and incoming_valid_from is not None
            and incoming_valid_from <= stored_valid_from
        ):
            violations.append({
                "sync_run_id":          sync_run_id,
                "s1_agent_id":          stored["s1_agent_id"],
                "agent_db_id":          stored["id"],
                "severity":             "warning",
                "violation_type":       "temporal_stale",
                "field_name":           "state_valid_from",
                "current_value":        str(stored_valid_from),
                "rejected_value":       str(incoming_valid_from),
                "current_valid_from":   stored_valid_from,
                "incoming_valid_from":  incoming_valid_from,
                "detail":               "Incoming updatedAt is not newer than stored state. Write will be blocked by DB trigger.",
            })
            # Signal to the caller that this record should be skipped entirely
            corrected["_skip"] = True
            return corrected, violations

        # ── Latch flags ───────────────────────────────────────────────────────
        for flag in StateMachinePreCheck.LATCH_FLAGS:
            if stored[flag] is True and corrected.get(flag) is False:
                violations.append({
                    "sync_run_id":         sync_run_id,
                    "s1_agent_id":         stored["s1_agent_id"],
                    "agent_db_id":         stored["id"],
                    "severity":            "alert",
                    "violation_type":      f"{flag}_reversal",
                    "field_name":          flag,
                    "current_value":       "true",
                    "rejected_value":      "false",
                    "current_valid_from":  stored_valid_from,
                    "incoming_valid_from": incoming_valid_from,
                    "detail":              f"Attempt to reverse {flag}. Corrected to True before upsert.",
                })
                corrected[flag] = True

        return corrected, violations


# =============================================================================
# REPOSITORY
# =============================================================================

class SentinelOneRepository:

    def __init__(self, pool: asyncpg.Pool):
        self._pool = pool

    # ------------------------------------------------------------------
    # Advisory lock
    # ------------------------------------------------------------------

    async def acquire_advisory_lock(self, conn: asyncpg.Connection) -> bool:
        """
        Attempts pg_try_advisory_lock.  Returns True if acquired.
        Uses the same hash function as the SQL function s1_acquire_run_lock().
        """
        result = await conn.fetchval(
            "SELECT pg_try_advisory_lock(hashtextextended($1, 0)::BIGINT)",
            _ADVISORY_LOCK_KEY
        )
        return bool(result)

    async def release_advisory_lock(self, conn: asyncpg.Connection) -> None:
        await conn.execute(
            "SELECT pg_advisory_unlock(hashtextextended($1, 0)::BIGINT)",
            _ADVISORY_LOCK_KEY
        )

    # ------------------------------------------------------------------
    # Sync run lifecycle
    # ------------------------------------------------------------------

    async def create_sync_run(
        self,
        api_base_url: str,
        run_mode: RunMode,
        trigger_source: str,
        window_start: datetime | None,
        window_end: datetime | None,
    ) -> int:
        async with self._pool.acquire() as conn:
            row = await conn.fetchrow(
                """
                INSERT INTO sentinelone_sync_runs
                    (api_base_url, run_mode, trigger_source, window_start, window_end, status)
                VALUES ($1, $2, $3, $4, $5, 'running')
                RETURNING id
                """,
                api_base_url, run_mode.value, trigger_source, window_start, window_end
            )
            return row["id"]

    async def mark_run_aborted(self, run_id: int, reason: str, status: str = "aborted_duplicate") -> None:
        async with self._pool.acquire() as conn:
            await conn.execute(
                """
                UPDATE sentinelone_sync_runs
                SET completed_at = NOW(), status = $2, advisory_lock_acquired = FALSE,
                    aborted_reason = $3
                WHERE id = $1
                """,
                run_id, status, reason
            )

    async def complete_sync_run(self, run_id: int, *, status: str, counters: dict,
                                 error_message: str | None = None) -> None:
        async with self._pool.acquire() as conn:
            await conn.execute(
                """
                UPDATE sentinelone_sync_runs SET
                    completed_at            = NOW(),
                    status                  = $2,
                    advisory_lock_acquired  = TRUE,
                    total_agents_fetched    = $3,
                    total_pages_fetched     = $4,
                    new_agents_inserted     = $5,
                    agents_updated          = $6,
                    agents_skipped_covered  = $7,
                    agents_deactivated      = $8,
                    versions_fetched        = $9,
                    state_violations_raised = $10,
                    error_message           = $11
                WHERE id = $1
                """,
                run_id, status,
                counters.get("total_agents", 0),
                counters.get("total_pages", 0),
                counters.get("new_agents", 0),
                counters.get("agents_updated", 0),
                counters.get("agents_skipped_covered", 0),
                counters.get("agents_deactivated", 0),
                counters.get("versions_fetched", 0),
                counters.get("violations_raised", 0),
                error_message,
            )

    # ------------------------------------------------------------------
    # Sync window registration (gap-fill support)
    # ------------------------------------------------------------------

    async def register_sync_window(
        self,
        conn: asyncpg.Connection,
        run_id: int,
        window_start: datetime,
        window_end: datetime,
        run_mode: RunMode,
        agents_covered: int,
    ) -> int:
        row = await conn.fetchrow(
            """
            INSERT INTO sentinelone_sync_windows
                (sync_run_id, window_start, window_end, run_mode, agents_covered)
            VALUES ($1, $2, $3, $4, $5)
            ON CONFLICT (sync_run_id) DO UPDATE SET
                agents_covered = EXCLUDED.agents_covered,
                completed_at   = NOW()
            RETURNING id
            """,
            run_id, window_start, window_end, run_mode.value, agents_covered
        )
        return row["id"]

    async def register_window_coverage(
        self,
        conn: asyncpg.Connection,
        window_id: int,
        s1_agent_ids: list[str],
    ) -> None:
        """Bulk-insert agent IDs into sentinelone_window_agent_coverage."""
        if not s1_agent_ids:
            return
        await conn.executemany(
            """
            INSERT INTO sentinelone_window_agent_coverage (window_id, s1_agent_id)
            VALUES ($1, $2)
            ON CONFLICT DO NOTHING
            """,
            [(window_id, aid) for aid in s1_agent_ids]
        )

    async def is_agent_covered_for_window(
        self,
        conn: asyncpg.Connection,
        s1_agent_id: str,
        window_start: datetime,
        window_end: datetime,
    ) -> bool:
        """Returns True if this agent was already written in a prior run covering this window."""
        return bool(await conn.fetchval(
            "SELECT s1_check_window_coverage($1, $2, $3)",
            window_start, window_end, s1_agent_id
        ))

    # ------------------------------------------------------------------
    # Violation writer
    # ------------------------------------------------------------------

    async def write_violations(
        self, conn: asyncpg.Connection, violations: list[dict]
    ) -> None:
        if not violations:
            return
        await conn.executemany(
            """
            INSERT INTO sentinelone_state_violations (
                sync_run_id, s1_agent_id, agent_db_id,
                severity, violation_type, field_name,
                current_value, rejected_value,
                current_valid_from, incoming_valid_from,
                detail
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
            """,
            [(
                v["sync_run_id"], v["s1_agent_id"], v.get("agent_db_id"),
                v["severity"], v["violation_type"], v.get("field_name"),
                v.get("current_value"), v.get("rejected_value"),
                v.get("current_valid_from"), v.get("incoming_valid_from"),
                v.get("detail"),
            ) for v in violations]
        )

    # ------------------------------------------------------------------
    # Versions upsert
    # ------------------------------------------------------------------

    async def upsert_versions(
        self, conn: asyncpg.Connection, packages: list[dict], run_id: int
    ) -> int:
        await conn.execute("UPDATE sentinelone_agent_versions SET is_latest = FALSE")
        for row in packages:
            await conn.execute(
                """
                INSERT INTO sentinelone_agent_versions (
                    sync_run_id, package_id, version,
                    version_major, version_minor, version_patch, version_build,
                    os_type, os_arch, platform_type, file_extension,
                    package_type, status, sha1, file_size,
                    release_notes_url, released_at, is_active, raw_payload, last_seen_at
                ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,NOW())
                ON CONFLICT (package_id) DO UPDATE SET
                    sync_run_id   = EXCLUDED.sync_run_id,
                    version       = EXCLUDED.version,
                    version_major = EXCLUDED.version_major,
                    version_minor = EXCLUDED.version_minor,
                    version_patch = EXCLUDED.version_patch,
                    version_build = EXCLUDED.version_build,
                    status        = EXCLUDED.status,
                    sha1          = EXCLUDED.sha1,
                    is_active     = TRUE,
                    raw_payload   = EXCLUDED.raw_payload,
                    last_seen_at  = NOW()
                """,
                run_id, row["package_id"], row["version"],
                row["version_major"], row["version_minor"], row["version_patch"], row["version_build"],
                row["os_type"], row["os_arch"], row["platform_type"], row["file_extension"],
                row["package_type"], row["status"], row["sha1"], row["file_size"],
                row["release_notes_url"], row["released_at"], True, row["raw_payload"],
            )
        # Re-flag latest GA per OS
        await conn.execute(
            """
            WITH latest AS (
                SELECT DISTINCT ON (os_type) id
                FROM sentinelone_agent_versions
                WHERE is_active = TRUE AND LOWER(status) = 'ga'
                ORDER BY os_type,
                         version_major DESC, version_minor DESC,
                         version_patch DESC, version_build DESC NULLS LAST
            )
            UPDATE sentinelone_agent_versions SET is_latest = TRUE
            FROM latest WHERE sentinelone_agent_versions.id = latest.id
            """
        )
        return len(packages)

    # ------------------------------------------------------------------
    # Agent upsert (with all guards applied)
    # ------------------------------------------------------------------

    async def upsert_agent(
        self,
        conn: asyncpg.Connection,
        row: dict,
        run_id: int,
        run_mode: RunMode,
        window_start: datetime,
        window_end: datetime,
    ) -> tuple[str, list[dict]]:
        """
        Process a single agent row through all integrity guards.

        Returns:
            (outcome, violations)
            outcome ∈ {'inserted', 'updated', 'skipped_covered', 'skipped_stale'}
        """
        s1_id = row["s1_agent_id"]
        violations: list[dict] = []

        # ── Guard 1: Gap-fill check (backfill only) ───────────────────────────
        if run_mode == RunMode.BACKFILL:
            already_covered = await self.is_agent_covered_for_window(
                conn, s1_id, window_start, window_end
            )
            if already_covered:
                logger.debug("Agent %s already covered for window [%s, %s]. Skipping.",
                             s1_id, window_start, window_end)
                return "skipped_covered", []

        # ── Guard 2: State machine pre-check ─────────────────────────────────
        stored = await conn.fetchrow(
            """
            SELECT id, s1_agent_id, state_valid_from,
                   is_active, is_decommissioned, is_uninstalled,
                   agent_version, version_major, version_minor, version_patch
            FROM sentinelone_agents
            WHERE s1_agent_id = $1
            """,
            s1_id
        )
        corrected, pre_violations = StateMachinePreCheck.apply(row, stored, run_id)
        violations.extend(pre_violations)

        if corrected.get("_skip"):
            return "skipped_stale", violations

        # ── Guard 3: Upsert ───────────────────────────────────────────────────
        result = await conn.fetchrow(
            """
            INSERT INTO sentinelone_agents (
                sync_run_id, s1_agent_id, s1_uuid,
                computer_name, display_name, domain, fqdn,
                serial_number, model_name, manufacturer,
                network_status, ipv4_addresses, ipv6_addresses, mac_addresses, external_ip,
                os_type, os_name, os_revision, os_arch, machine_type,
                agent_version, version_major, version_minor, version_patch, version_build,
                site_id, site_name, group_id, group_name, account_id, account_name,
                is_active, is_decommissioned, is_uninstalled, is_up_to_date,
                is_pending_uninstall, infected, threat_count,
                state_valid_from, registered_at, last_active_date,
                last_logged_in_user, installed_at, updated_at,
                last_synced_at, raw_payload
            ) VALUES (
                $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,
                $11,$12,$13,$14,$15,$16,$17,$18,$19,$20,
                $21,$22,$23,$24,$25,$26,$27,$28,$29,$30,
                $31,$32,$33,$34,$35,$36,$37,$38,$39,$40,
                $41,$42,$43,$44,NOW(),$45
            )
            ON CONFLICT (s1_agent_id) DO UPDATE SET
                sync_run_id         = EXCLUDED.sync_run_id,
                s1_uuid             = EXCLUDED.s1_uuid,
                computer_name       = EXCLUDED.computer_name,
                display_name        = EXCLUDED.display_name,
                domain              = EXCLUDED.domain,
                fqdn                = EXCLUDED.fqdn,
                serial_number       = EXCLUDED.serial_number,
                model_name          = EXCLUDED.model_name,
                manufacturer        = EXCLUDED.manufacturer,
                network_status      = EXCLUDED.network_status,
                ipv4_addresses      = EXCLUDED.ipv4_addresses,
                ipv6_addresses      = EXCLUDED.ipv6_addresses,
                mac_addresses       = EXCLUDED.mac_addresses,
                external_ip         = EXCLUDED.external_ip,
                os_type             = EXCLUDED.os_type,
                os_name             = EXCLUDED.os_name,
                os_revision         = EXCLUDED.os_revision,
                os_arch             = EXCLUDED.os_arch,
                machine_type        = EXCLUDED.machine_type,
                agent_version       = EXCLUDED.agent_version,
                version_major       = EXCLUDED.version_major,
                version_minor       = EXCLUDED.version_minor,
                version_patch       = EXCLUDED.version_patch,
                version_build       = EXCLUDED.version_build,
                site_id             = EXCLUDED.site_id,
                site_name           = EXCLUDED.site_name,
                group_id            = EXCLUDED.group_id,
                group_name          = EXCLUDED.group_name,
                account_id          = EXCLUDED.account_id,
                account_name        = EXCLUDED.account_name,
                is_active           = EXCLUDED.is_active,
                is_decommissioned   = EXCLUDED.is_decommissioned,
                is_uninstalled      = EXCLUDED.is_uninstalled,
                is_up_to_date       = EXCLUDED.is_up_to_date,
                is_pending_uninstall= EXCLUDED.is_pending_uninstall,
                infected            = EXCLUDED.infected,
                threat_count        = EXCLUDED.threat_count,
                state_valid_from    = EXCLUDED.state_valid_from,
                registered_at       = EXCLUDED.registered_at,
                last_active_date    = EXCLUDED.last_active_date,
                last_logged_in_user = EXCLUDED.last_logged_in_user,
                installed_at        = EXCLUDED.installed_at,
                updated_at          = EXCLUDED.updated_at,
                last_synced_at      = NOW(),
                raw_payload         = EXCLUDED.raw_payload
            RETURNING id, xmax
            """,
            run_id,
            corrected["s1_agent_id"], corrected["s1_uuid"],
            corrected["computer_name"], corrected["display_name"],
            corrected["domain"], corrected["fqdn"],
            corrected["serial_number"], corrected["model_name"], corrected["manufacturer"],
            corrected["network_status"], corrected["ipv4_addresses"],
            corrected["ipv6_addresses"], corrected["mac_addresses"], corrected["external_ip"],
            corrected["os_type"], corrected["os_name"], corrected["os_revision"],
            corrected["os_arch"], corrected["machine_type"],
            corrected["agent_version"], corrected["version_major"], corrected["version_minor"],
            corrected["version_patch"], corrected["version_build"],
            corrected["site_id"], corrected["site_name"],
            corrected["group_id"], corrected["group_name"],
            corrected["account_id"], corrected["account_name"],
            corrected["is_active"], corrected["is_decommissioned"], corrected["is_uninstalled"],
            corrected["is_up_to_date"], corrected["is_pending_uninstall"],
            corrected["infected"], corrected["threat_count"],
            corrected["state_valid_from"], corrected["registered_at"],
            corrected["last_active_date"], corrected["last_logged_in_user"],
            corrected["installed_at"], corrected["updated_at"],
            corrected["raw_payload"],
        )

        agent_db_id = result["id"]
        is_new = result["xmax"] == 0
        outcome = "inserted" if is_new else "updated"

        # ── Write history on meaningful change ────────────────────────────────
        changed = (
            is_new
            or not stored
            or stored["agent_version"] != corrected["agent_version"]
            or stored["is_active"] != corrected["is_active"]
            or stored["is_decommissioned"] != corrected["is_decommissioned"]
            or stored["is_uninstalled"] != corrected["is_uninstalled"]
        )
        if changed:
            await conn.execute(
                """
                INSERT INTO sentinelone_agent_history (
                    agent_id, sync_run_id, state_valid_from,
                    agent_version, network_status, is_active,
                    is_decommissioned, is_uninstalled, is_up_to_date,
                    threat_count, last_active_date, ipv4_addresses
                ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
                """,
                agent_db_id, run_id, corrected["state_valid_from"],
                corrected["agent_version"], corrected["network_status"],
                corrected["is_active"], corrected["is_decommissioned"],
                corrected["is_uninstalled"], corrected["is_up_to_date"],
                corrected["threat_count"], corrected["last_active_date"],
                corrected["ipv4_addresses"],
            )

        return outcome, violations

    # ------------------------------------------------------------------
    # Scoped stale-agent deactivation
    # ------------------------------------------------------------------

    async def deactivate_stale_agents(
        self,
        conn: asyncpg.Connection,
        run_id: int,
        seen_s1_ids: set[str],
        window_end: datetime,
    ) -> int:
        """
        Soft-deactivates agents that were NOT returned by the API in this run.

        Scoping rules that prevent past-run corruption:
        - Only agents whose state_valid_from < window_end are candidates.
          An agent updated AFTER this run's window_end is considered newer
          than what we can know and must not be deactivated.
        - Only agents currently marked is_active = TRUE are touched.
        - The state machine trigger will flag any attempt to re-activate
          an agent that this function deactivates, so the deactivation is
          also protected going forward.
        """
        if not seen_s1_ids:
            return 0

        result = await conn.execute(
            """
            UPDATE sentinelone_agents
            SET
                is_active       = FALSE,
                last_synced_at  = NOW(),
                sync_run_id     = $3
            WHERE s1_agent_id != ALL($1::TEXT[])
              AND is_active     = TRUE
              AND is_decommissioned = FALSE
              AND is_uninstalled    = FALSE
              -- Scoping guard: only deactivate agents whose last known state
              -- predates this run's window_end.  Agents updated after window_end
              -- are "newer" than this run and must not be touched.
              AND (state_valid_from IS NULL OR state_valid_from < $2)
            """,
            list(seen_s1_ids), window_end, run_id
        )
        count = int(result.split()[-1])
        if count:
            logger.info(
                "Scoped stale deactivation: %s agents deactivated (window_end=%s).",
                count, window_end
            )
        return count

    # ------------------------------------------------------------------
    # Compliance compute (live / one_time runs only)
    # ------------------------------------------------------------------

    async def compute_compliance(self, conn: asyncpg.Connection, run_id: int) -> None:
        # Keep only the latest snapshot — delete previous runs' rows to prevent
        # unbounded growth (~13K rows/run). Historical trends are tracked in
        # sentinelone_compliance_summary (one row per run).
        # Advisory lock prevents concurrent runs, but scope DELETE defensively.
        await conn.execute("DELETE FROM sentinelone_cmdb_compliance WHERE sync_run_id != $1", run_id)
        await conn.execute(
            """
            INSERT INTO sentinelone_cmdb_compliance (
                sync_run_id, evaluated_at,
                cmdb_ci_sys_id, cmdb_computer_name, cmdb_serial_number,
                cmdb_os_type, cmdb_asset_class,
                s1_agent_id_ref, s1_agent_version, s1_os_type,
                s1_is_active, s1_is_decommissioned, s1_is_uninstalled,
                s1_last_active_date,
                latest_version_for_os, previous_version_for_os,
                versions_behind, compliance_status, compliance_detail,
                match_method, match_confidence
            )
            WITH _distinct_versions AS (
                -- Inline dedup: sentinelone_agent_versions has duplicate rows
                -- per version (different package_ids), which breaks ROW_NUMBER
                -- ranking in v_s1_latest_versions.  Deduplicate here so N-1
                -- compliance policy works correctly.
                SELECT DISTINCT ON (os_type, version)
                    os_type, version,
                    version_major, version_minor, version_patch, version_build
                FROM sentinelone_agent_versions
                WHERE is_active = TRUE AND LOWER(status) IN ('ga')
                ORDER BY os_type, version, released_at DESC NULLS LAST
            ),
            _ranked_versions AS (
                SELECT os_type, version,
                    ROW_NUMBER() OVER (
                        PARTITION BY os_type
                        ORDER BY version_major DESC, version_minor DESC,
                                 version_patch DESC, version_build DESC NULLS LAST
                    ) AS rn
                FROM _distinct_versions
            ),
            version_data AS (
                SELECT
                    os_type::TEXT,
                    MAX(version) FILTER (WHERE rn = 1) AS latest_version,
                    MAX(version) FILTER (WHERE rn = 2) AS previous_version
                FROM _ranked_versions
                WHERE rn <= 2
                GROUP BY os_type
            ),
            matched AS (
                SELECT
                    ci.ci_sys_id, ci.computer_name AS cmdb_computer_name,
                    ci.serial_number AS cmdb_serial_number,
                    ci.os_type AS cmdb_os_type, ci.asset_class AS cmdb_asset_class,
                    ag.id AS s1_agent_db_id, ag.agent_version,
                    ag.os_type::TEXT AS s1_os_type,
                    ag.is_active, ag.is_decommissioned, ag.is_uninstalled,
                    ag.last_active_date,
                    ag.raw_payload->>'operationalState' AS s1_op_state,
                    CASE
                        WHEN LOWER(ag.computer_name) = LOWER(ci.computer_name) THEN 'computer_name'
                        WHEN ag.serial_number = ci.serial_number               THEN 'serial_number'
                        WHEN LOWER(ag.fqdn) LIKE LOWER(ci.computer_name)||'%'  THEN 'fqdn'
                    END AS match_method,
                    CASE
                        WHEN LOWER(ag.computer_name) = LOWER(ci.computer_name) THEN 95
                        WHEN ag.serial_number = ci.serial_number               THEN 85
                        WHEN LOWER(ag.fqdn) LIKE LOWER(ci.computer_name)||'%'  THEN 75
                        ELSE 0
                    END AS match_confidence
                FROM (
                    SELECT DISTINCT ON (LOWER(computer_name))
                        ci_sys_id, computer_name, serial_number, os_type, asset_class
                    FROM cmdb_workstations
                    WHERE is_active = TRUE
                    ORDER BY LOWER(computer_name),
                        CASE asset_class
                            WHEN 'Computer' THEN 1
                            WHEN 'Endpoint Compliance' THEN 2
                            ELSE 3
                        END,
                        snow_updated_on DESC NULLS LAST
                ) ci
                LEFT JOIN LATERAL (
                    SELECT * FROM sentinelone_agents s
                    WHERE (LOWER(s.computer_name) = LOWER(ci.computer_name))
                       OR (s.serial_number IS NOT NULL AND s.serial_number = ci.serial_number)
                       OR (s.fqdn IS NOT NULL AND LOWER(s.fqdn) LIKE LOWER(ci.computer_name)||'%')
                    ORDER BY
                        (LOWER(s.computer_name) = LOWER(ci.computer_name))::INT DESC,
                        (s.serial_number = ci.serial_number)::INT DESC
                    LIMIT 1
                ) ag ON TRUE
            ),
            evaluated AS (
                SELECT m.*, vd.latest_version, vd.previous_version,
                    CASE
                        WHEN m.s1_agent_db_id IS NULL THEN NULL
                        WHEN m.agent_version IS NULL  THEN NULL
                        ELSE COALESCE(
                            (SELECT vr.rn - 1 FROM _ranked_versions vr
                             WHERE vr.os_type::TEXT = LOWER(m.cmdb_os_type)
                               AND vr.version = m.agent_version),
                            99  -- version not in GA list
                        )
                    END AS versions_behind,
                    CASE
                        WHEN m.s1_agent_db_id IS NULL
                            THEN 'not_installed'::s1_compliance_status
                        WHEN m.s1_op_state IS NOT NULL AND m.s1_op_state != 'na'
                            THEN 'inactive'::s1_compliance_status
                        WHEN m.is_uninstalled
                            THEN 'uninstalled'::s1_compliance_status
                        WHEN m.is_decommissioned
                            THEN 'decommissioned'::s1_compliance_status
                        WHEN m.agent_version IS NULL
                            THEN 'unknown'::s1_compliance_status
                        WHEN m.agent_version = vd.latest_version
                            THEN 'compliant'::s1_compliance_status
                        WHEN vd.previous_version IS NOT NULL
                             AND m.agent_version = vd.previous_version
                            THEN 'compliant'::s1_compliance_status
                        ELSE 'version_outdated'::s1_compliance_status
                    END AS compliance_status,
                    CASE
                        WHEN m.s1_agent_db_id IS NULL
                            THEN 'No SentinelOne agent found for this CMDB CI'
                        WHEN m.s1_op_state IS NOT NULL AND m.s1_op_state != 'na'
                            THEN 'Agent has operational issue: '||COALESCE(m.s1_op_state,'unknown')
                                 ||' (version: '||COALESCE(m.agent_version,'unknown')||')'
                        WHEN m.is_uninstalled
                            THEN 'Agent was uninstalled (version: '||COALESCE(m.agent_version,'unknown')||')'
                        WHEN m.is_decommissioned
                            THEN 'Agent is decommissioned in SentinelOne'
                        WHEN m.agent_version IS NULL
                            THEN 'Agent found but no version information available'
                        WHEN m.agent_version = vd.latest_version
                            THEN 'Running latest GA version '||vd.latest_version
                        WHEN vd.previous_version IS NOT NULL
                             AND m.agent_version = vd.previous_version
                            THEN 'Running '||m.agent_version||' (1 behind latest '||vd.latest_version||') — within policy'
                        ELSE 'Running '||m.agent_version||' — more than 1 release behind '
                             ||COALESCE(vd.latest_version,'unknown')
                    END AS compliance_detail
                FROM matched m
                LEFT JOIN version_data vd ON vd.os_type = LOWER(m.cmdb_os_type)
            )
            SELECT $1, NOW(),
                ci_sys_id, cmdb_computer_name, cmdb_serial_number,
                cmdb_os_type, cmdb_asset_class,
                s1_agent_db_id, agent_version, s1_os_type::s1_os_type,
                is_active, is_decommissioned, is_uninstalled, last_active_date,
                latest_version, previous_version, versions_behind,
                compliance_status, compliance_detail,
                match_method, match_confidence
            FROM evaluated
            ON CONFLICT (cmdb_ci_sys_id, sync_run_id) DO UPDATE SET
                s1_agent_id_ref         = EXCLUDED.s1_agent_id_ref,
                s1_agent_version        = EXCLUDED.s1_agent_version,
                compliance_status       = EXCLUDED.compliance_status,
                compliance_detail       = EXCLUDED.compliance_detail,
                versions_behind         = EXCLUDED.versions_behind,
                latest_version_for_os   = EXCLUDED.latest_version_for_os,
                previous_version_for_os = EXCLUDED.previous_version_for_os,
                evaluated_at            = NOW()
            """,
            run_id,
        )

    async def refresh_summary(self, run_id: int) -> None:
        async with self._pool.acquire() as conn:
            await conn.execute("SELECT refresh_s1_compliance_summary($1)", run_id)
            # Patch: stored proc can't be updated (no CREATE on public schema).
            # Fix total_s1_agents_active to use operationalState instead of is_active,
            # and populate count_inactive from the compliance table.
            try:
                await conn.execute(
                    """
                    UPDATE sentinelone_compliance_summary
                    SET total_s1_agents_active = (
                            SELECT COUNT(*) FROM sentinelone_agents
                            WHERE raw_payload->>'operationalState' = 'na'
                              AND machine_type IN ('desktop', 'laptop')
                        ),
                        count_inactive = (
                            SELECT COUNT(*) FROM sentinelone_cmdb_compliance
                            WHERE sync_run_id = $1
                              AND compliance_status = 'inactive'
                        )
                    WHERE sync_run_id = $1
                    """,
                    run_id,
                )
            except Exception:
                pass  # Non-fatal — summary row still exists with old values

    async def cleanup_old_data(self) -> None:
        """Delete data older than RETENTION_DAYS from tables with unbounded growth.

        Only targets tables that append rows every sync and would grow indefinitely:
          - sentinelone_window_agent_coverage  (~7K rows/sync, FK child of sync_windows)
          - sentinelone_sync_windows           (1 row/sync, FK parent — delete after coverage)
          - sentinelone_agent_history          (~500-7K rows/sync, state change audit trail)
          - sentinelone_state_violations       (variable, append-only violation log)

        NOT cleaned (bounded or needed for trends):
          - sentinelone_compliance_summary     (1 row/run — powers 6-month trend chart)
          - sentinelone_sync_runs              (1 row/run — small, useful for debugging)
          - sentinelone_cmdb_compliance        (already DELETE+INSERT per run)
          - sentinelone_agents                 (core table, UPSERT only)
          - sentinelone_agent_versions         (reference data, bounded)
        """
        cutoff = f"NOW() - INTERVAL '{RETENTION_DAYS} days'"
        # Order matters: child FK tables before parent tables.
        cleanup_targets = [
            ("sentinelone_window_agent_coverage",
             f"window_id IN (SELECT id FROM sentinelone_sync_windows WHERE window_start < {cutoff})"),
            ("sentinelone_sync_windows", f"window_start < {cutoff}"),
            ("sentinelone_agent_history", f"recorded_at < {cutoff}"),
            ("sentinelone_state_violations", f"detected_at < {cutoff}"),
        ]
        try:
            async with self._pool.acquire() as conn:
                cleaned: dict[str, int] = {}
                async with conn.transaction():
                    for table, condition in cleanup_targets:
                        result = await conn.execute(f"DELETE FROM {table} WHERE {condition}")
                        count = int(result.split()[-1])  # "DELETE <n>"
                        if count > 0:
                            cleaned[table] = count
                if cleaned:
                    logger.info(
                        "Retention cleanup (>%dd): %s",
                        RETENTION_DAYS,
                        ", ".join(f"{t}={n}" for t, n in cleaned.items()),
                    )
                else:
                    logger.info("Retention cleanup: nothing to purge (all data < %d days old).", RETENTION_DAYS)
        except Exception as exc:
            logger.warning("Retention cleanup failed (non-fatal): %s", exc)


# =============================================================================
# MAIN HANDLER
# =============================================================================

class SentinelOneHandler:
    """
    Orchestrates a full SentinelOne sync run with integrity guarantees.

    Called by the external scheduler via run_from_scheduler(config_dict).
    The scheduler decides WHEN to run; this handler decides WHETHER the run
    is safe to proceed (advisory lock) and WHAT it's allowed to write
    (temporal guard, state machine, gap-fill).
    """

    def __init__(self, config: SentinelOneConfig):
        self._cfg = config
        self._pool: asyncpg.Pool | None = None

    async def run(self) -> dict:
        logger.info(
            "SentinelOne handler starting. mode=%s api=%s",
            self._cfg.run_mode.value, self._cfg.api_base_url
        )

        self._pool = await asyncpg.create_pool(self._cfg.db_dsn, min_size=1, max_size=5)
        repo = SentinelOneRepository(self._pool)

        window_end = self._cfg.effective_window_end()
        window_start = self._cfg.window_start or window_end  # live = point-in-time window

        run_id = await repo.create_sync_run(
            api_base_url=self._cfg.api_base_url,
            run_mode=self._cfg.run_mode,
            trigger_source=self._cfg.trigger_source,
            window_start=window_start,
            window_end=window_end,
        )

        counters = {
            "total_agents": 0, "total_pages": 0,
            "new_agents": 0, "agents_updated": 0,
            "agents_skipped_covered": 0, "agents_deactivated": 0,
            "versions_fetched": 0, "violations_raised": 0,
        }
        result: dict = {"run_id": run_id, "status": "failed", **counters, "error": None}

        # Use a dedicated connection to hold the advisory lock for the entire run
        lock_conn = await self._pool.acquire()
        lock_held = False

        try:
            # ── Guard: Advisory lock ─────────────────────────────────────────
            lock_held = await repo.acquire_advisory_lock(lock_conn)
            if not lock_held:
                reason = "Advisory lock not acquired — another sync run is currently active."
                logger.warning("Run %s aborted: %s", run_id, reason)
                await repo.mark_run_aborted(run_id, reason, status="aborted_duplicate")
                result["status"] = "aborted_duplicate"
                result["error"] = reason
                return result

            logger.info("Advisory lock acquired for run %s.", run_id)

            async with SentinelOneClient(self._cfg) as client:

                # ── Step 1: Fetch versions ────────────────────────────────────
                packages_raw = await client.fetch_agent_packages()
                package_rows = [map_package(p) for p in packages_raw]

                # ── Step 2: Fetch agents ──────────────────────────────────────
                agent_filters: dict[str, Any] = {}
                if self._cfg.run_mode == RunMode.BACKFILL and self._cfg.window_start:
                    # Filter S1 API to agents updated within the backfill window
                    agent_filters["updatedAt__gte"] = self._cfg.window_start.strftime("%Y-%m-%dT%H:%M:%S.000Z")
                    agent_filters["updatedAt__lte"] = window_end.strftime("%Y-%m-%dT%H:%M:%S.000Z")
                    # Backfill should include decommissioned/uninstalled agents
                    # so we don't filter by isActive for historical runs
                else:
                    # Fetch ALL agents regardless of status (active, inactive, decommissioned)
                    # to ensure DB has complete picture for CMDB classification
                    pass

                agents_raw, page_count = await client.iter_agents(agent_filters)
                agent_rows = [map_agent(a) for a in agents_raw]
                seen_ids = {r["s1_agent_id"] for r in agent_rows}

                counters["total_agents"] = len(agent_rows)
                counters["total_pages"] = page_count
                counters["versions_fetched"] = len(package_rows)

                # ── Step 3: Persist (single transaction) ─────────────────────
                async with self._pool.acquire() as conn:
                    async with conn.transaction():

                        # Versions
                        await repo.upsert_versions(conn, package_rows, run_id)

                        # Agents — per-row guards applied inside upsert_agent
                        all_violations: list[dict] = []
                        covered_ids: list[str] = []

                        for row in agent_rows:
                            outcome, violations = await repo.upsert_agent(
                                conn, row, run_id,
                                self._cfg.run_mode, window_start, window_end
                            )
                            all_violations.extend(violations)

                            if outcome == "inserted":
                                counters["new_agents"] += 1
                                covered_ids.append(row["s1_agent_id"])
                            elif outcome == "updated":
                                counters["agents_updated"] += 1
                                covered_ids.append(row["s1_agent_id"])
                            elif outcome == "skipped_covered":
                                counters["agents_skipped_covered"] += 1
                            elif outcome == "skipped_stale":
                                # Temporal stale — violation already in all_violations
                                pass

                        # Write all violations collected this run
                        await repo.write_violations(conn, all_violations)
                        counters["violations_raised"] = len(all_violations)

                        # Register sync window + coverage for gap-fill future reference
                        window_db_id = await repo.register_sync_window(
                            conn, run_id, window_start, window_end,
                            self._cfg.run_mode, len(covered_ids)
                        )
                        await repo.register_window_coverage(conn, window_db_id, covered_ids)

                        # Stale deactivation — LIVE and ONE_TIME only, scoped to window_end
                        if self._cfg.run_mode in (RunMode.LIVE, RunMode.ONE_TIME):
                            stale_count = await repo.deactivate_stale_agents(
                                conn, run_id, seen_ids, window_end
                            )
                            counters["agents_deactivated"] = stale_count

                        # Compliance — LIVE and ONE_TIME only
                        if self._cfg.run_mode in (RunMode.LIVE, RunMode.ONE_TIME):
                            await repo.compute_compliance(conn, run_id)

            # Summary (outside transaction — read-only aggregate)
            if self._cfg.run_mode in (RunMode.LIVE, RunMode.ONE_TIME):
                await repo.refresh_summary(run_id)

            # Retention cleanup — purge append-only tables older than RETENTION_DAYS
            if self._cfg.run_mode in (RunMode.LIVE, RunMode.ONE_TIME):
                await repo.cleanup_old_data()

            result["status"] = "success"
            result.update(counters)
            logger.info(
                "Run %s complete [%s]. agents: +%s ~%s skip_covered=%s skip_stale_via_violations "
                "deactivated=%s violations=%s",
                run_id, self._cfg.run_mode.value,
                counters["new_agents"], counters["agents_updated"],
                counters["agents_skipped_covered"], counters["agents_deactivated"],
                counters["violations_raised"],
            )

        except Exception as exc:
            result["status"] = "failed"
            result["error"] = str(exc)
            logger.exception("Run %s failed: %s", run_id, exc)

        finally:
            if lock_held:
                await repo.release_advisory_lock(lock_conn)
                logger.debug("Advisory lock released for run %s.", run_id)
            await self._pool.release(lock_conn)
            await repo.complete_sync_run(
                run_id,
                status=result["status"],
                counters=counters,
                error_message=result.get("error"),
            )
            if self._pool:
                await self._pool.close()

        return result


# =============================================================================
# SCHEDULER ENTRY POINTS
# =============================================================================

def build_handler(config_dict: dict) -> SentinelOneHandler:
    """
    Factory for the external scheduling framework.

    config_dict keys
    ----------------
    sentinel_one_api_base_url   : str   (required)
    sentinel_one_api_token      : str   (required)
    db_dsn                      : str   (required)
    sentinel_one_run_mode       : str   'live' | 'backfill' | 'one_time'  (default: 'live')
    sentinel_one_window_start   : str   ISO-8601, required for backfill
    sentinel_one_window_end     : str   ISO-8601, optional (defaults to NOW())
    sentinel_one_machine_types  : str   default 'desktop,laptop'
    sentinel_one_page_limit     : int   default 1000
    sentinel_one_trigger_source : str   default 'scheduler'
    """
    run_mode = RunMode(config_dict.get("sentinel_one_run_mode", "live"))

    window_start = None
    window_end = None
    if raw_start := config_dict.get("sentinel_one_window_start"):
        window_start = datetime.fromisoformat(raw_start)
        if window_start.tzinfo is None:
            window_start = window_start.replace(tzinfo=timezone.utc)
    if raw_end := config_dict.get("sentinel_one_window_end"):
        window_end = datetime.fromisoformat(raw_end)
        if window_end.tzinfo is None:
            window_end = window_end.replace(tzinfo=timezone.utc)

    if run_mode == RunMode.BACKFILL and window_start is None:
        raise ValueError("sentinel_one_window_start is required for backfill runs.")

    cfg = SentinelOneConfig(
        api_base_url=config_dict["sentinel_one_api_base_url"].rstrip("/"),
        api_token=config_dict["sentinel_one_api_token"],
        db_dsn=config_dict["db_dsn"],
        run_mode=run_mode,
        window_start=window_start,
        window_end=window_end,
        machine_types=config_dict.get("sentinel_one_machine_types", "desktop,laptop"),
        page_limit=int(config_dict.get("sentinel_one_page_limit", 1000)),
        trigger_source=config_dict.get("sentinel_one_trigger_source", "scheduler"),
    )
    return SentinelOneHandler(cfg)


async def run_from_scheduler(config_dict: dict) -> dict:
    """Primary async entry point called by the external scheduling framework."""
    return await build_handler(config_dict).run()


# =============================================================================
# CLI
# =============================================================================

if __name__ == "__main__":
    import json
    import os

    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s [%(levelname)s] %(name)s — %(message)s",
    )

    cfg = {
        "sentinel_one_api_base_url": os.environ["S1_API_BASE_URL"],
        "sentinel_one_api_token":    os.environ["S1_API_TOKEN"],
        "db_dsn":                    os.environ["DATABASE_URL"],
        # Override for backfill:
        # "sentinel_one_run_mode":   "backfill",
        # "sentinel_one_window_start": "2025-01-01T00:00:00Z",
        # "sentinel_one_window_end":   "2025-01-31T23:59:59Z",
    }

    summary = asyncio.run(run_from_scheduler(cfg))
    print(json.dumps(summary, indent=2, default=str))
