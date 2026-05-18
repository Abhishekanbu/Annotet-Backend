"""
scheduler/handlers/cmdb_sync.py
ServiceNow CMDB Workstation Ingestion

Fetches workstations (computers, Windows servers, Linux servers) from ServiceNow
CMDB and upserts them into the shared cmdb_workstations table.

Used by both Umbrella and SentinelOne compliance handlers to cross-reference
endpoint coverage against the organization's known asset inventory.

Auth: Basic Auth (EKS_INT_SNOW / password)
Tables: cmdb_ci_computer (filter: install_status=1)
Pagination: sysparm_offset + sysparm_limit=1000
DB: psycopg2 (sync, like Umbrella)
"""

from __future__ import annotations

import json
import logging
import os
import time
from datetime import datetime, timezone

import psycopg2
import psycopg2.extras
from psycopg2.extras import execute_values
import requests

logger = logging.getLogger(__name__)

# ── Module-level config (overridable by thin wrapper) ────────────

SNOW_INSTANCE_URL = os.environ.get("SNOW_INSTANCE_URL", "https://demo.service-now.com")
SNOW_USERNAME = os.environ.get("SNOW_USERNAME", "EKS_INT_SNOW")
SNOW_PASSWORD = os.environ.get("SNOW_PASSWORD", "VMdcfr88")

DB_CONFIG = {
    "host": os.environ.get("DB_HOST", ""),
    "port": int(os.environ.get("DB_PORT", "5432")),
    "dbname": os.environ.get("DB_NAME", "data-ingestion"),
    "user": os.environ.get("DATA_DB_USER", "chandra"),
    "password": os.environ.get("DATA_DB_PASSWORD", ""),
    "sslmode": "require",
    "connect_timeout": 10,
}

PAGE_LIMIT = 1000
MAX_RETRIES = 3
RETRY_BACKOFF_S = 2.0
REQUEST_TIMEOUT_S = 30

# CI classes to fetch — covers workstations and servers
CI_TABLES = [
    "cmdb_ci_computer",
]

# Fields to retrieve from ServiceNow
FIELDS = [
    "sys_id", "name", "fqdn", "serial_number", "os", "os_version",
    "sys_class_name", "install_status", "operational_status",
    "department", "location", "ip_address", "mac_address",
    "assigned_to", "asset_tag",
    "sys_updated_on", "last_discovered",
    "manufacturer",
    "u_os_supported",
    "u_discovered_user",
    "model_id",
    "managed_by",
    "u_email",
    "sys_created_on",
    "sys_created_by",
    "sys_updated_by",
]

# Kiosk hostname prefixes — these devices don't need Umbrella agents
_KIOSK_PREFIXES = ("hrk-", "krk-", "nsok-")

# Install status → (is_active, is_decommissioned) mapping.
# Supports both numeric IDs (sysparm_display_value=false) and display values
# (sysparm_display_value=all). With "all", _dv() returns the display_value string.
_INSTALL_STATUS_MAP = {
    # Numeric IDs (legacy / fallback)
    "1": (True, False),      # In Use / Installed
    "2": (True, False),      # On Order
    "3": (False, False),     # In Stock
    "6": (True, False),      # In Maintenance
    "7": (False, True),      # Retired → decommissioned
    "8": (False, True),      # Stolen → decommissioned
    "100": (False, True),    # Absent → decommissioned
    # Display values (sysparm_display_value=all)
    "Installed": (True, False),
    "In Use": (True, False),
    "On Order": (True, False),
    "In Stock": (False, False),
    "In Maintenance": (True, False),
    "Retired": (False, True),
    "Stolen": (False, True),
    "Absent": (False, True),
    "Missing": (False, True),
}

# Columns added by 007_cmdb_expand_fields_kiosk migration.
# _ensure_columns() auto-creates them if the migration hasn't run yet.
_NEW_COLUMNS = {
    "model_id":        "VARCHAR(255)",
    "managed_by":      "VARCHAR(255)",
    "sys_created_on":  "TIMESTAMPTZ",
    "sys_created_by":  "VARCHAR(100)",
    "sys_updated_by":  "VARCHAR(100)",
    "is_kiosk":        "BOOLEAN NOT NULL DEFAULT FALSE",
}


# ── DB connection ────────────────────────────────────────────────

def _get_conn():
    conn = psycopg2.connect(**DB_CONFIG)
    conn.autocommit = False
    return conn


# ── ServiceNow API client ───────────────────────────────────────

class CMDBClient:
    """Sync HTTP client for ServiceNow CMDB Table API."""

    def __init__(self):
        self._session = requests.Session()
        self._session.auth = (SNOW_USERNAME, SNOW_PASSWORD)
        self._session.headers.update({
            "Accept": "application/json",
            "Content-Type": "application/json",
        })

    def fetch_table(self, table_name: str) -> list[dict]:
        """Fetch all installed CIs from a CMDB table with pagination."""
        records: list[dict] = []
        offset = 0

        while True:
            url = f"{SNOW_INSTANCE_URL}/api/now/table/{table_name}"
            params = {
                "sysparm_query": "install_status=1^sys_class_name=cmdb_ci_computer",  # Installed computers only (matches ServiceNow UI filter: ~4,809 records)
                "sysparm_fields": ",".join(FIELDS),
                "sysparm_display_value": "all",  # Return display names for reference fields (department, location, assigned_to)
                "sysparm_limit": PAGE_LIMIT,
                "sysparm_offset": offset,
            }

            for attempt in range(1, MAX_RETRIES + 1):
                try:
                    resp = self._session.get(url, params=params, timeout=REQUEST_TIMEOUT_S)
                    if resp.status_code == 429:
                        wait = int(resp.headers.get("Retry-After", RETRY_BACKOFF_S * attempt))
                        logger.warning("CMDB rate-limited. Sleeping %ss.", wait)
                        time.sleep(wait)
                        continue
                    if resp.status_code >= 500:
                        time.sleep(RETRY_BACKOFF_S * attempt)
                        continue
                    resp.raise_for_status()
                    break
                except requests.exceptions.RequestException as exc:
                    if attempt == MAX_RETRIES:
                        raise
                    time.sleep(RETRY_BACKOFF_S * attempt)
                    logger.warning("CMDB transport error: %s. Retrying.", exc)

            data = resp.json().get("result", [])
            records.extend(data)
            logger.info(
                "CMDB %s: offset=%s, fetched=%s, total_so_far=%s",
                table_name, offset, len(data), len(records),
            )

            if len(data) < PAGE_LIMIT:
                break
            offset += PAGE_LIMIT

        return records


# ── Data mapper ──────────────────────────────────────────────────

def _norm_os(raw: str | None) -> str | None:
    if not raw:
        return None
    lower = raw.lower()
    if "windows" in lower:
        return "windows"
    if "mac" in lower or "osx" in lower or "darwin" in lower:
        return "macos"
    if "linux" in lower or "ubuntu" in lower or "centos" in lower or "rhel" in lower:
        return "linux"
    if "aix" in lower:
        return "aix"
    if "esx" in lower or "vmware" in lower:
        return "vmware"
    if "ios" in lower or "iphone" in lower or "ipad" in lower:
        return "ios"
    if "freebsd" in lower:
        return "freebsd"
    return raw[:100]


def _parse_snow_dt(val) -> datetime | None:
    """Parse ServiceNow datetime string to Python datetime."""
    if not val:
        return None
    if isinstance(val, datetime):
        return val if val.tzinfo else val.replace(tzinfo=timezone.utc)
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S%z", "%Y-%m-%dT%H:%M:%SZ"):
        try:
            dt = datetime.strptime(str(val), fmt)
            return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
        except ValueError:
            continue
    return None


def _norm_serial(raw: str | None) -> str | None:
    """Normalise serial number: uppercase, strip junk placeholders."""
    if not raw:
        return None
    val = raw.strip().upper()
    if val in ("", "N/A", "NA", "NONE", "NOT APPLICABLE",
               "TO BE FILLED BY O.E.M.", "DEFAULT STRING",
               "SYSTEM SERIAL NUMBER", "CHASSIS SERIAL NUMBER", "0", "00000000"):
        return None
    return val


def _dv(val) -> str | None:
    """Extract scalar from a ServiceNow field that may be plain string or
    ``{"value": "...", "display_value": "..."}`` dict (when
    ``sysparm_display_value=all``)."""
    if val is None:
        return None
    if isinstance(val, dict):
        return val.get("display_value") or val.get("value")
    return str(val) if val else None


def map_cmdb_record(ci: dict) -> dict:
    install_status_raw = str(_dv(ci.get("install_status")) or "1")
    is_active, is_decommissioned = _INSTALL_STATUS_MAP.get(install_status_raw, (True, False))

    snow_updated = _parse_snow_dt(_dv(ci.get("sys_updated_on")))
    last_disc = _parse_snow_dt(_dv(ci.get("last_discovered")))
    # Temporal guard anchor: GREATEST(sys_updated_on, last_discovered)
    state_valid = max(filter(None, [snow_updated, last_disc]), default=None) or datetime.now(tz=timezone.utc)

    computer_name = (_dv(ci.get("name")) or "").lower().strip()

    rec = {
        "ci_sys_id": _dv(ci.get("sys_id")) or "",
        "computer_name": computer_name,
        "fqdn": _dv(ci.get("fqdn")) or None,
        "serial_number": _norm_serial(_dv(ci.get("serial_number"))),
        "os_type": _norm_os(_dv(ci.get("os"))),
        "os_version": _dv(ci.get("os_version")) or None,
        "asset_class": _dv(ci.get("sys_class_name")),
        "ci_class": _dv(ci.get("sys_class_name")),
        "department": _get_display_value(ci, "department"),
        "location": _get_display_value(ci, "location"),
        "install_status": _dv(ci.get("install_status")),
        "ip_address": _dv(ci.get("ip_address")) or None,
        "mac_address": _dv(ci.get("mac_address")) or None,
        "assigned_user": _get_display_value(ci, "assigned_to"),
        "asset_tag": _dv(ci.get("asset_tag")) or None,
        "is_active": is_active,
        "is_decommissioned": is_decommissioned,
        "state_valid_from": state_valid,
        "snow_updated_on": snow_updated,
        "last_discovered": last_disc,
        "manufacturer": _dv(ci.get("manufacturer")) or None,
        "os_supported": (_dv(ci.get("u_os_supported")) or "").lower() == "true",
        "discovered_user": _get_display_value(ci, "u_discovered_user"),
        "model_id": _dv(ci.get("model_id")) or None,
        "managed_by": _get_display_value(ci, "managed_by"),
        "user_email": _dv(ci.get("u_email")) or None,
        "sys_created_on": _parse_snow_dt(_dv(ci.get("sys_created_on"))),
        "sys_created_by": _dv(ci.get("sys_created_by")) or None,
        "sys_updated_by": _dv(ci.get("sys_updated_by")) or None,
        "is_kiosk": any(computer_name.startswith(p) for p in _KIOSK_PREFIXES),
        "raw_payload": ci,
    }

    # Defensive truncation: prevent "value too long for type character varying" crashes.
    _COL_MAX = {
        "ci_sys_id": 100, "ip_address": 500, "mac_address": 100, "asset_tag": 100,
        "os_type": 100, "asset_class": 100, "ci_class": 100,
        "sys_created_by": 100, "sys_updated_by": 100, "install_status": 50,
        "computer_name": 255, "serial_number": 255, "department": 255,
        "location": 255, "assigned_user": 255, "manufacturer": 255,
        "model_id": 255, "managed_by": 255, "user_email": 255,
        "os_version": 255, "discovered_user": 255, "fqdn": 500,
    }
    for col, mx in _COL_MAX.items():
        v = rec.get(col)
        if isinstance(v, str) and len(v) > mx:
            rec[col] = v[:mx]

    return rec


def _get_display_value(ci: dict, field: str) -> str | None:
    """ServiceNow returns reference fields as {'value': 'sys_id', 'link': '...'} or plain string."""
    val = ci.get(field)
    if val is None:
        return None
    if isinstance(val, dict):
        return val.get("display_value") or val.get("value")
    return str(val) if val else None


# ── Batch upsert (execute_values — same pattern as umbrella_sync) ──

UPSERT_BATCH_SIZE = 500

_BATCH_UPSERT_SQL = """
    INSERT INTO cmdb_workstations (
        ci_sys_id, computer_name, fqdn, serial_number,
        os_type, os_version, asset_class, ci_class,
        department, location, install_status,
        ip_address, mac_address,
        assigned_user, asset_tag,
        is_active, is_decommissioned,
        state_valid_from, snow_updated_on, last_discovered,
        manufacturer, os_supported, discovered_user,
        model_id, managed_by, user_email,
        sys_created_on, sys_created_by, sys_updated_by,
        is_kiosk,
        raw_payload
    ) VALUES %s
    ON CONFLICT (ci_sys_id) DO UPDATE SET
        computer_name      = EXCLUDED.computer_name,
        fqdn               = EXCLUDED.fqdn,
        serial_number      = EXCLUDED.serial_number,
        os_type            = EXCLUDED.os_type,
        os_version         = EXCLUDED.os_version,
        asset_class        = EXCLUDED.asset_class,
        ci_class           = EXCLUDED.ci_class,
        department         = EXCLUDED.department,
        location           = EXCLUDED.location,
        install_status     = EXCLUDED.install_status,
        ip_address         = EXCLUDED.ip_address,
        mac_address        = EXCLUDED.mac_address,
        assigned_user      = EXCLUDED.assigned_user,
        asset_tag          = EXCLUDED.asset_tag,
        is_active          = EXCLUDED.is_active,
        is_decommissioned  = CASE
            WHEN cmdb_workstations.is_decommissioned = TRUE THEN TRUE
            ELSE EXCLUDED.is_decommissioned
        END,
        state_valid_from   = EXCLUDED.state_valid_from,
        snow_updated_on    = EXCLUDED.snow_updated_on,
        last_discovered    = EXCLUDED.last_discovered,
        manufacturer       = EXCLUDED.manufacturer,
        os_supported       = EXCLUDED.os_supported,
        discovered_user    = EXCLUDED.discovered_user,
        model_id           = EXCLUDED.model_id,
        managed_by         = EXCLUDED.managed_by,
        user_email         = EXCLUDED.user_email,
        sys_created_on     = EXCLUDED.sys_created_on,
        sys_created_by     = EXCLUDED.sys_created_by,
        sys_updated_by     = EXCLUDED.sys_updated_by,
        is_kiosk           = EXCLUDED.is_kiosk,
        last_synced_at     = NOW(),
        raw_payload        = EXCLUDED.raw_payload
"""


def _row_to_tuple(row: dict) -> tuple:
    return (
        row["ci_sys_id"], row["computer_name"], row["fqdn"], row["serial_number"],
        row["os_type"], row["os_version"], row["asset_class"], row["ci_class"],
        row["department"], row["location"], row["install_status"],
        row["ip_address"], row["mac_address"],
        row["assigned_user"], row["asset_tag"],
        row["is_active"], row["is_decommissioned"],
        row["state_valid_from"], row["snow_updated_on"], row["last_discovered"],
        row["manufacturer"], row["os_supported"], row["discovered_user"],
        row["model_id"], row["managed_by"], row["user_email"],
        row["sys_created_on"], row["sys_created_by"], row["sys_updated_by"],
        row["is_kiosk"],
        json.dumps(row["raw_payload"], default=str),
    )


def _upsert_batch(cur, rows: list[dict]) -> tuple[int, int]:
    """Batch upsert using execute_values (500 rows per round-trip, like umbrella)."""
    if not rows:
        return 0, 0

    # Get count before to calculate inserted vs updated
    cur.execute("SELECT COUNT(*) FROM cmdb_workstations")
    count_before = cur.fetchone()[0]

    values = [_row_to_tuple(r) for r in rows]
    for i in range(0, len(values), UPSERT_BATCH_SIZE):
        batch = values[i:i + UPSERT_BATCH_SIZE]
        execute_values(cur, _BATCH_UPSERT_SQL, batch)
        logger.info("  Batch upsert: %s/%s rows written.", min(i + UPSERT_BATCH_SIZE, len(values)), len(values))

    cur.execute("SELECT COUNT(*) FROM cmdb_workstations")
    count_after = cur.fetchone()[0]

    inserted = count_after - count_before
    updated = len(rows) - inserted
    return inserted, updated


# ── Main entry points ────────────────────────────────────────────

def _create_cmdb_sync_run(cur, run_mode: str = "live") -> int | None:
    """Create a cmdb_sync_runs record. Returns run_id or None if table missing."""
    try:
        cur.execute(
            "SELECT 1 FROM information_schema.tables "
            "WHERE table_name = 'cmdb_sync_runs' AND table_schema = 'public'"
        )
        if not cur.fetchone():
            return None
        cur.execute(
            "INSERT INTO cmdb_sync_runs (run_mode, status, trigger_source) "
            "VALUES (%s, 'running', 'scheduler') RETURNING id",
            (run_mode,),
        )
        return cur.fetchone()[0]
    except Exception:
        return None


def _complete_cmdb_sync_run(cur, run_id: int | None, status: str,
                            rows_fetched: int = 0, rows_upserted: int = 0,
                            rows_deactivated: int = 0, error_message: str | None = None):
    """Update the cmdb_sync_runs record."""
    if run_id is None:
        return
    try:
        cur.execute(
            "UPDATE cmdb_sync_runs SET completed_at = NOW(), status = %s, "
            "rows_fetched = %s, rows_upserted = %s, rows_deactivated = %s, "
            "error_message = %s WHERE id = %s",
            (status, rows_fetched, rows_upserted, rows_deactivated, error_message, run_id),
        )
    except Exception as exc:
        logger.warning("Could not update cmdb_sync_runs: %s", exc)


def _refresh_cmdb_summary(cur, run_id: int | None):
    """Refresh cmdb_summary after sync."""
    try:
        cur.execute("SELECT refresh_cmdb_summary(%s)", (run_id,))
    except Exception as exc:
        logger.warning("Could not refresh cmdb_summary: %s", exc)


def _ensure_columns(cur):
    """Idempotently add new columns if the migration hasn't been applied yet."""
    for col, col_type in _NEW_COLUMNS.items():
        try:
            cur.execute(
                "SELECT 1 FROM information_schema.columns "
                "WHERE table_name = 'cmdb_workstations' AND column_name = %s",
                (col,),
            )
            if not cur.fetchone():
                cur.execute(f"ALTER TABLE cmdb_workstations ADD COLUMN {col} {col_type}")
                logger.info("Added column cmdb_workstations.%s (%s)", col, col_type)
        except Exception as exc:
            logger.warning("Could not add column %s: %s", col, exc)


def _backfill_kiosk_flag(cur) -> int:
    """One-time backfill: set is_kiosk=TRUE for kiosk hostname prefixes.

    Must bump state_valid_from to bypass the temporal guard trigger
    (fn_cmdb_ws_state_machine rejects updates where NEW <= OLD).
    """
    cur.execute(
        """
        UPDATE cmdb_workstations
        SET is_kiosk = TRUE,
            state_valid_from = state_valid_from + INTERVAL '1 second'
        WHERE is_kiosk = FALSE
          AND (computer_name LIKE 'hrk-%%'
            OR computer_name LIKE 'krk-%%'
            OR computer_name LIKE 'nsok-%%')
        """
    )
    count = cur.rowcount
    if count:
        logger.info("Backfilled is_kiosk=TRUE on %s kiosk devices.", count)
    return count


def _purge_non_computers(cur) -> int:
    """Delete CIs that are not Computer class.

    We now only fetch sys_class_name=cmdb_ci_computer from ServiceNow.
    Purge any legacy rows from other classes (Endpoint Compliance, servers, etc.).
    """
    cur.execute(
        "DELETE FROM cmdb_workstations WHERE asset_class != 'Computer'"
    )
    count = cur.rowcount
    if count:
        logger.info("Purged %s non-Computer class CIs (legacy data).", count)
    return count


def _purge_old_inactive(cur) -> int:
    """Hard-delete CIs that have been inactive AND decommissioned for 90+ days.

    Keeps only current-state data.  Historical audit is in cmdb_sync_runs.
    """
    cur.execute(
        """
        DELETE FROM cmdb_workstations
        WHERE is_active = FALSE
          AND is_decommissioned = TRUE
          AND last_synced_at < NOW() - INTERVAL '90 days'
        """
    )
    count = cur.rowcount
    if count:
        logger.info("Purged %s old decommissioned CIs (>90 days inactive).", count)
    return count


def run_sync(skip_db_log: bool = False) -> dict:
    """
    Full CMDB workstation sync.

    Returns:
        {
            "status": "success" | "failed",
            "total_fetched": int,
            "inserted": int,
            "updated": int,
            "tables_synced": ["cmdb_ci_computer"],
        }
    """
    result = {
        "status": "failed",
        "total_fetched": 0,
        "inserted": 0,
        "updated": 0,
        "deactivated": 0,
        "tables_synced": [],
    }

    conn = None
    cur = None
    run_id = None

    try:
        client = CMDBClient()
        conn = _get_conn()
        cur = conn.cursor()

        # Ensure new columns exist (idempotent — safe to call every run)
        _ensure_columns(cur)
        conn.commit()

        # Purge non-Computer class CIs (legacy data from before filter fix)
        _purge_non_computers(cur)
        conn.commit()

        # One-time backfill of is_kiosk flag for existing rows
        _backfill_kiosk_flag(cur)
        conn.commit()

        # Purge old decommissioned CIs (keep only current-state data)
        purged = _purge_old_inactive(cur)
        if purged:
            conn.commit()

        # Create sync run record (if table exists)
        run_id = _create_cmdb_sync_run(cur, "live")
        conn.commit()

        all_rows: list[dict] = []

        for table_name in CI_TABLES:
            logger.info("Fetching CMDB table: %s", table_name)
            raw_records = client.fetch_table(table_name)
            rows = [map_cmdb_record(r) for r in raw_records]
            all_rows.extend(rows)
            result["tables_synced"].append(table_name)
            logger.info("Fetched %s records from %s", len(rows), table_name)

        result["total_fetched"] = len(all_rows)

        if all_rows:
            inserted, updated = _upsert_batch(cur, all_rows)
            result["inserted"] = inserted
            result["updated"] = updated

        # Mark CIs not seen in this sync as inactive (scoped deactivation)
        cur.execute(
            """
            UPDATE cmdb_workstations
            SET is_active = FALSE
            WHERE last_synced_at < NOW() - INTERVAL '2 hours'
              AND is_active = TRUE
              AND is_decommissioned = FALSE
            """
        )
        result["deactivated"] = cur.rowcount

        conn.commit()

        # Refresh summary + complete run record
        _refresh_cmdb_summary(cur, run_id)
        _complete_cmdb_sync_run(
            cur, run_id, "success",
            rows_fetched=result["total_fetched"],
            rows_upserted=result["inserted"] + result["updated"],
            rows_deactivated=result["deactivated"],
        )
        conn.commit()

        result["status"] = "success"
        logger.info(
            "CMDB sync complete: fetched=%s inserted=%s updated=%s deactivated=%s",
            result["total_fetched"], result["inserted"], result["updated"], result["deactivated"],
        )

    except Exception as e:
        logger.exception("CMDB sync failed: %s", e)
        result["status"] = "failed"
        result["error"] = str(e)
        try:
            if conn:
                conn.rollback()
            if cur and run_id:
                _complete_cmdb_sync_run(cur, run_id, "failed", error_message=str(e))
                conn.commit()
        except Exception:
            pass
    finally:
        try:
            if cur:
                cur.close()
            if conn:
                conn.close()
        except Exception:
            pass

    return result


# ── CLI ──────────────────────────────────────────────────────────

if __name__ == "__main__":
    import json as json_mod

    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s [%(levelname)s] %(name)s - %(message)s",
    )
    summary = run_sync()
    print(json_mod.dumps(summary, indent=2, default=str))
