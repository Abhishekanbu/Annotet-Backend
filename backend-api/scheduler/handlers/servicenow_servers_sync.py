"""
scheduler/handlers/servicenow_servers_sync.py
ServiceNow CMDB Server Ingestion → cmdb_servers table

Fetches servers from ServiceNow cmdb_ci_server table (all statuses except
Retired=7) and upserts them into the public.cmdb_servers table.

First run : creates table if not exists, inserts all records
Daily runs: updates changed records, inserts new ones, soft-deletes removed

Auth  : Basic Auth (EKS_INT_SNOW / password)
Table : cmdb_ci_server
Filter: install_status NOT IN (7)  — excludes Retired only
DB    : psycopg2 (sync), owner: chandra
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

SNOW_INSTANCE_URL = os.environ.get("SNOW_INSTANCE_URL", "")
SNOW_USERNAME = os.environ.get("SNOW_USERNAME", "")
SNOW_PASSWORD = os.environ.get("SNOW_PASSWORD", "")

DB_CONFIG = {
    "host": os.environ.get("DB_HOST", ""),
    "port": int(os.environ.get("DB_PORT", "5432")),
    "dbname": os.environ.get("DB_NAME", "data-ingestion"),
    "user": os.environ.get("DATA_DB_USER", ""),
    "password": os.environ.get("DATA_DB_PASSWORD", ""),
    "sslmode": "require",
    "connect_timeout": 10,
}

PAGE_LIMIT = 500
MAX_RETRIES = 3
RETRY_BACKOFF_S = 2.0
REQUEST_TIMEOUT_S = 60
UPSERT_BATCH_SIZE = 500

# ServiceNow install_status codes to EXCLUDE (only Retired=7)
# Fetches: 1=Installed, 4=Pending Install, 12=Disposed, 14=Testing, 16=Stopped, etc.
SN_STATUS_FILTER = "install_status!=7"

# Fields to retrieve from ServiceNow
SN_FIELDS = [
    "sys_id",
    "name",
    "sys_class_name",
    "short_description",
    "ip_address",
    "install_status",
    "location",
    "u_application",
    "u_application_name",
    "u_application_owner",
    "u_applications",
    "os",
    "u_model_supported",
    "u_model_end_of_support",
    "u_os_supported",
    "u_os_end_of_support",
    "u_owner",
    "u_last_vulnerability_scan_date",
    "u_vulnerability_scan_status",
    "u_exempt_from_scan",
    "u_exempt_from_patch",
    "u_secondary_ip",
    "mac_address",
    "u_server_last_patched_date",
    "u_present_in_qualys",
    "u_hosted_at",
    "u_wiz_id",
    "u_discovered_location",
    "assignment_group",
    "support_group",
    "environment",
    "internet_facing",
    "model_id",
    "u_contains_pii",
    "u_harddisk_encrypted",
    "u_hardware_support",
    "u_is_db_server",
    "u_is_db_encrypted",
    # Extra fields stored in raw_payload JSONB
    "u_server_environment",
    "u_server_id",
    "u_sentinelone_lastactive_date",
    "u_cis_benchmark_scan_status",
    "u_cis_hardened",
    "u_patch_status",
    "u_encryption_status",
    "u_backup_details",
    "operational_status",
    "virtual",
    "u_vcenter",
    "u_vm_host",
    "u_aws_account_name",
    "u_vpc_id",
    "sys_created_on",
    "sys_updated_on",
]


# ── Table DDL ────────────────────────────────────────────────────

_CREATE_TABLE_SQL = """
CREATE TABLE IF NOT EXISTS cmdb_servers (
    id                       SERIAL PRIMARY KEY,
    sn_sys_id                VARCHAR(255) NOT NULL UNIQUE,
    name                     VARCHAR(512),
    type                     VARCHAR(255),
    short_description        TEXT,
    ip_address               VARCHAR(255),
    install_status           VARCHAR(255),
    location                 VARCHAR(1024),
    application              VARCHAR(512),
    application_name         VARCHAR(512),
    application_owner        VARCHAR(512),
    applications             TEXT,
    operating_system         VARCHAR(512),
    is_model_supported       BOOLEAN DEFAULT FALSE,
    model_end_of_support_at  TIMESTAMPTZ,
    is_os_supported          BOOLEAN DEFAULT FALSE,
    os_end_of_support_at     TIMESTAMPTZ,
    owner                    VARCHAR(512),
    vulnerability_scan_at    TIMESTAMPTZ,
    vulnerability_scan_status VARCHAR(255),
    is_exempt_from_scan      BOOLEAN DEFAULT FALSE,
    is_exempt_from_patch     BOOLEAN DEFAULT FALSE,
    secondary_ip_address     VARCHAR(255),
    mac_address              VARCHAR(255),
    last_patched_at          TIMESTAMPTZ,
    is_present_in_qualys_wiz BOOLEAN DEFAULT FALSE,
    hosted_at                VARCHAR(512),
    unique_id                VARCHAR(512),
    discovered_location      VARCHAR(512),
    assignment_group         VARCHAR(512),
    support_group            VARCHAR(512),
    environment              VARCHAR(255),
    is_internet_facing       BOOLEAN DEFAULT FALSE,
    manufacturer_model       VARCHAR(512),
    contains_pii             BOOLEAN DEFAULT FALSE,
    is_harddisk_encrypted    BOOLEAN DEFAULT FALSE,
    is_hardware_support      BOOLEAN DEFAULT FALSE,
    is_db_server             BOOLEAN DEFAULT FALSE,
    is_db_encrypted          BOOLEAN DEFAULT FALSE,
    server_environment       VARCHAR(255),
    server_id                VARCHAR(255),
    operational_status       VARCHAR(255),
    virtual                  VARCHAR(64),
    raw_payload              JSONB,
    created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at               TIMESTAMPTZ,
    last_synced_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cmdb_servers_name ON cmdb_servers (name);
CREATE INDEX IF NOT EXISTS idx_cmdb_servers_install_status ON cmdb_servers (install_status);
CREATE INDEX IF NOT EXISTS idx_cmdb_servers_hosted_at ON cmdb_servers (hosted_at);
CREATE INDEX IF NOT EXISTS idx_cmdb_servers_application ON cmdb_servers (application);
CREATE INDEX IF NOT EXISTS idx_cmdb_servers_deleted_at ON cmdb_servers (deleted_at);
"""


# ── DB connection ────────────────────────────────────────────────

def _get_conn():
    conn = psycopg2.connect(**DB_CONFIG)
    conn.autocommit = False
    return conn


def _ensure_table(cur):
    """Create cmdb_servers table if it doesn't exist."""
    cur.execute(_CREATE_TABLE_SQL)
    logger.info("Ensured cmdb_servers table exists.")


# ── ServiceNow API client ───────────────────────────────────────

class ServerClient:
    """Sync HTTP client for ServiceNow CMDB Server Table API."""

    def __init__(self):
        self._session = requests.Session()
        self._session.auth = (SNOW_USERNAME, SNOW_PASSWORD)
        self._session.headers.update({
            "Accept": "application/json",
            "Content-Type": "application/json",
        })

    def fetch_servers(self) -> list[dict]:
        """Fetch all servers (excluding Retired) with pagination."""
        records: list[dict] = []
        offset = 0

        while True:
            url = f"{SNOW_INSTANCE_URL}/api/now/table/cmdb_ci_server"
            params = {
                "sysparm_query": SN_STATUS_FILTER,
                "sysparm_fields": ",".join(SN_FIELDS),
                "sysparm_display_value": "true",
                "sysparm_limit": PAGE_LIMIT,
                "sysparm_offset": offset,
            }

            for attempt in range(1, MAX_RETRIES + 1):
                try:
                    resp = self._session.get(url, params=params, timeout=REQUEST_TIMEOUT_S)
                    if resp.status_code == 429:
                        wait = int(resp.headers.get("Retry-After", RETRY_BACKOFF_S * attempt))
                        logger.warning("Rate-limited. Sleeping %ss.", wait)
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
                    logger.warning("Transport error: %s. Retrying.", exc)

            data = resp.json().get("result", [])
            records.extend(data)
            logger.info(
                "cmdb_ci_server: offset=%s, fetched=%s, total_so_far=%s",
                offset, len(data), len(records),
            )

            if len(data) < PAGE_LIMIT:
                break
            offset += PAGE_LIMIT

        return records


# ── Data mapper ──────────────────────────────────────────────────

def _dv(val) -> str | None:
    """Extract display value from a ServiceNow field (plain string or dict)."""
    if val is None:
        return None
    if isinstance(val, dict):
        return val.get("display_value") or val.get("value")
    return str(val) if val else None


def _parse_snow_dt(val) -> datetime | None:
    """Parse ServiceNow datetime string."""
    raw = _dv(val) if isinstance(val, dict) else val
    if not raw:
        return None
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S%z", "%Y-%m-%dT%H:%M:%SZ", "%Y-%m-%d"):
        try:
            dt = datetime.strptime(str(raw), fmt)
            return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
        except ValueError:
            continue
    return None


def _parse_bool(val) -> bool:
    """Parse ServiceNow boolean string to Python bool."""
    raw = _dv(val) if isinstance(val, dict) else val
    if not raw:
        return False
    return str(raw).lower() in ("true", "1", "yes")


def map_server_record(ci: dict) -> dict:
    """Map a ServiceNow server record to cmdb_servers table columns."""
    sn_sys_id = _dv(ci.get("sys_id")) or ""
    wiz_id = _dv(ci.get("u_wiz_id")) or ""

    return {
        "sn_sys_id": sn_sys_id,
        "name": _dv(ci.get("name")) or "",
        "type": _dv(ci.get("sys_class_name")) or "Server",
        "short_description": _dv(ci.get("short_description")) or "",
        "ip_address": _dv(ci.get("ip_address")) or "",
        "install_status": _dv(ci.get("install_status")) or "",
        "location": _dv(ci.get("location")) or "",
        "application": _dv(ci.get("u_application")) or "",
        "application_name": _dv(ci.get("u_application_name")) or "",
        "application_owner": _dv(ci.get("u_application_owner")) or "",
        "applications": _dv(ci.get("u_applications")) or "",
        "operating_system": _dv(ci.get("os")) or "",
        "is_model_supported": _parse_bool(ci.get("u_model_supported")),
        "model_end_of_support_at": _parse_snow_dt(ci.get("u_model_end_of_support")),
        "is_os_supported": _parse_bool(ci.get("u_os_supported")),
        "os_end_of_support_at": _parse_snow_dt(ci.get("u_os_end_of_support")),
        "owner": _dv(ci.get("u_owner")) or "",
        "vulnerability_scan_at": _parse_snow_dt(ci.get("u_last_vulnerability_scan_date")),
        "vulnerability_scan_status": _dv(ci.get("u_vulnerability_scan_status")) or "",
        "is_exempt_from_scan": _parse_bool(ci.get("u_exempt_from_scan")),
        "is_exempt_from_patch": _parse_bool(ci.get("u_exempt_from_patch")),
        "secondary_ip_address": _dv(ci.get("u_secondary_ip")) or "",
        "mac_address": _dv(ci.get("mac_address")) or "",
        "last_patched_at": _parse_snow_dt(ci.get("u_server_last_patched_date")),
        "is_present_in_qualys_wiz": _parse_bool(ci.get("u_present_in_qualys")),
        "hosted_at": _dv(ci.get("u_hosted_at")) or "",
        "unique_id": wiz_id or sn_sys_id,
        "discovered_location": _dv(ci.get("u_discovered_location")) or "",
        "assignment_group": _dv(ci.get("assignment_group")) or "",
        "support_group": _dv(ci.get("support_group")) or "",
        "environment": _dv(ci.get("environment")) or "",
        "is_internet_facing": _parse_bool(ci.get("internet_facing")),
        "manufacturer_model": _dv(ci.get("model_id")) or "",
        "contains_pii": _parse_bool(ci.get("u_contains_pii")),
        "is_harddisk_encrypted": _parse_bool(ci.get("u_harddisk_encrypted")),
        "is_hardware_support": _parse_bool(ci.get("u_hardware_support")),
        "is_db_server": _parse_bool(ci.get("u_is_db_server")),
        "is_db_encrypted": _parse_bool(ci.get("u_is_db_encrypted")),
        "server_environment": _dv(ci.get("u_server_environment")) or "",
        "server_id": _dv(ci.get("u_server_id")) or "",
        "operational_status": _dv(ci.get("operational_status")) or "",
        "virtual": _dv(ci.get("virtual")) or "",
        "raw_payload": ci,
    }


# ── Batch upsert (ON CONFLICT — same pattern as cmdb_workstations) ──

_BATCH_UPSERT_SQL = """
    INSERT INTO cmdb_servers (
        sn_sys_id, name, type, short_description,
        ip_address, install_status, location,
        application, application_name, application_owner, applications,
        operating_system,
        is_model_supported, model_end_of_support_at,
        is_os_supported, os_end_of_support_at,
        owner, vulnerability_scan_at, vulnerability_scan_status,
        is_exempt_from_scan, is_exempt_from_patch,
        secondary_ip_address, mac_address, last_patched_at,
        is_present_in_qualys_wiz, hosted_at, unique_id,
        discovered_location,
        assignment_group, support_group, environment, is_internet_facing,
        manufacturer_model, contains_pii, is_harddisk_encrypted,
        is_hardware_support, is_db_server, is_db_encrypted,
        server_environment, server_id, operational_status, virtual,
        raw_payload
    ) VALUES %s
    ON CONFLICT (sn_sys_id) DO UPDATE SET
        name                     = EXCLUDED.name,
        type                     = EXCLUDED.type,
        short_description        = EXCLUDED.short_description,
        ip_address               = EXCLUDED.ip_address,
        install_status           = EXCLUDED.install_status,
        location                 = EXCLUDED.location,
        application              = EXCLUDED.application,
        application_name         = EXCLUDED.application_name,
        application_owner        = EXCLUDED.application_owner,
        applications             = EXCLUDED.applications,
        operating_system         = EXCLUDED.operating_system,
        is_model_supported       = EXCLUDED.is_model_supported,
        model_end_of_support_at  = EXCLUDED.model_end_of_support_at,
        is_os_supported          = EXCLUDED.is_os_supported,
        os_end_of_support_at     = EXCLUDED.os_end_of_support_at,
        owner                    = EXCLUDED.owner,
        vulnerability_scan_at    = EXCLUDED.vulnerability_scan_at,
        vulnerability_scan_status = EXCLUDED.vulnerability_scan_status,
        is_exempt_from_scan      = EXCLUDED.is_exempt_from_scan,
        is_exempt_from_patch     = EXCLUDED.is_exempt_from_patch,
        secondary_ip_address     = EXCLUDED.secondary_ip_address,
        mac_address              = EXCLUDED.mac_address,
        last_patched_at          = EXCLUDED.last_patched_at,
        is_present_in_qualys_wiz = EXCLUDED.is_present_in_qualys_wiz,
        hosted_at                = EXCLUDED.hosted_at,
        unique_id                = EXCLUDED.unique_id,
        discovered_location      = EXCLUDED.discovered_location,
        assignment_group         = EXCLUDED.assignment_group,
        support_group            = EXCLUDED.support_group,
        environment              = EXCLUDED.environment,
        is_internet_facing       = EXCLUDED.is_internet_facing,
        manufacturer_model       = EXCLUDED.manufacturer_model,
        contains_pii             = EXCLUDED.contains_pii,
        is_harddisk_encrypted    = EXCLUDED.is_harddisk_encrypted,
        is_hardware_support      = EXCLUDED.is_hardware_support,
        is_db_server             = EXCLUDED.is_db_server,
        is_db_encrypted          = EXCLUDED.is_db_encrypted,
        server_environment       = EXCLUDED.server_environment,
        server_id                = EXCLUDED.server_id,
        operational_status       = EXCLUDED.operational_status,
        virtual                  = EXCLUDED.virtual,
        raw_payload              = EXCLUDED.raw_payload,
        updated_at               = NOW(),
        deleted_at               = NULL,
        last_synced_at           = NOW()
    WHERE cmdb_servers.raw_payload IS DISTINCT FROM EXCLUDED.raw_payload
       OR cmdb_servers.deleted_at IS NOT NULL
"""

# Lightweight upsert for rows with no data changes — just refresh last_synced_at
_TOUCH_SYNCED_SQL = """
    UPDATE cmdb_servers SET last_synced_at = NOW()
    WHERE sn_sys_id = ANY(%s) AND deleted_at IS NULL
"""


def _row_to_tuple(row: dict) -> tuple:
    return (
        row["sn_sys_id"], row["name"], row["type"], row["short_description"],
        row["ip_address"], row["install_status"], row["location"],
        row["application"], row["application_name"], row["application_owner"], row["applications"],
        row["operating_system"],
        row["is_model_supported"], row["model_end_of_support_at"],
        row["is_os_supported"], row["os_end_of_support_at"],
        row["owner"], row["vulnerability_scan_at"], row["vulnerability_scan_status"],
        row["is_exempt_from_scan"], row["is_exempt_from_patch"],
        row["secondary_ip_address"], row["mac_address"], row["last_patched_at"],
        row["is_present_in_qualys_wiz"], row["hosted_at"], row["unique_id"],
        row["discovered_location"],
        row["assignment_group"], row["support_group"], row["environment"], row["is_internet_facing"],
        row["manufacturer_model"], row["contains_pii"], row["is_harddisk_encrypted"],
        row["is_hardware_support"], row["is_db_server"], row["is_db_encrypted"],
        row["server_environment"], row["server_id"], row["operational_status"],
        row["virtual"],
        json.dumps(row["raw_payload"], default=str),
    )


def _upsert_batch(cur, rows: list[dict]) -> tuple[int, int]:
    """Batch upsert using execute_values with ON CONFLICT (sn_sys_id).
    Only updates rows where raw_payload actually changed.
    Returns (inserted, actually_updated) counts."""
    if not rows:
        return 0, 0

    cur.execute("SELECT COUNT(*) FROM cmdb_servers")
    count_before = cur.fetchone()[0]

    # Record time before upsert to identify truly updated rows
    cur.execute("SELECT NOW()")
    sync_start = cur.fetchone()[0]

    values = [_row_to_tuple(r) for r in rows]
    for i in range(0, len(values), UPSERT_BATCH_SIZE):
        batch = values[i:i + UPSERT_BATCH_SIZE]
        execute_values(cur, _BATCH_UPSERT_SQL, batch)
        logger.info("  Batch upsert: %s/%s rows processed.", min(i + UPSERT_BATCH_SIZE, len(values)), len(values))

    cur.execute("SELECT COUNT(*) FROM cmdb_servers")
    count_after = cur.fetchone()[0]

    inserted = count_after - count_before

    # Count rows that were actually updated (updated_at >= sync_start, excluding new inserts)
    cur.execute(
        "SELECT COUNT(*) FROM cmdb_servers WHERE updated_at >= %s AND created_at < %s",
        (sync_start, sync_start),
    )
    actually_updated = cur.fetchone()[0]

    # Touch last_synced_at for unchanged rows so soft-delete logic works correctly
    all_sys_ids = [r["sn_sys_id"] for r in rows if r["sn_sys_id"]]
    cur.execute(_TOUCH_SYNCED_SQL, (all_sys_ids,))

    skipped = len(rows) - inserted - actually_updated
    logger.info("  Upsert summary: %s inserted, %s updated, %s unchanged.", inserted, actually_updated, skipped)

    return inserted, actually_updated


# ── Soft-delete logic ────────────────────────────────────────────

def _soft_delete_missing(cur, seen_sys_ids: set[str]) -> int:
    """Soft-delete servers not seen in this sync (removed/retired in ServiceNow)."""
    if not seen_sys_ids:
        return 0

    placeholders = ",".join(["%s"] * len(seen_sys_ids))
    cur.execute(f"""
        UPDATE cmdb_servers
        SET deleted_at = NOW(), updated_at = NOW()
        WHERE deleted_at IS NULL
          AND sn_sys_id NOT IN ({placeholders})
    """, list(seen_sys_ids))
    count = cur.rowcount

    if count:
        logger.info("  Soft-deleted %s removed servers.", count)
    return count


# ── Main entry point ─────────────────────────────────────────────

def run_sync(skip_db_log: bool = False) -> dict:
    """
    Full ServiceNow server sync → cmdb_servers table.

    Returns:
        {
            "status": "success" | "failed",
            "total_fetched": int,
            "inserted": int,
            "updated": int,
            "soft_deleted": int,
        }
    """
    result = {
        "status": "failed",
        "total_fetched": 0,
        "inserted": 0,
        "updated": 0,
        "soft_deleted": 0,
    }

    conn = None
    cur = None

    try:
        # Fetch from ServiceNow
        client = ServerClient()
        logger.info("Fetching servers from ServiceNow (all except Retired)...")
        raw_records = client.fetch_servers()
        result["total_fetched"] = len(raw_records)
        logger.info("Fetched %s server records from ServiceNow.", len(raw_records))

        if not raw_records:
            logger.warning("No records fetched from ServiceNow. Aborting to prevent data loss.")
            result["status"] = "failed"
            result["error"] = "No records fetched — aborting as safety measure"
            return result

        # Map to cmdb_servers schema
        mapped_rows = [map_server_record(r) for r in raw_records]
        logger.info("Mapped %s records to cmdb_servers schema.", len(mapped_rows))

        # Upsert to DB
        conn = _get_conn()
        cur = conn.cursor()

        # Ensure table exists (idempotent)
        _ensure_table(cur)
        conn.commit()

        # Batch upsert
        inserted, updated = _upsert_batch(cur, mapped_rows)
        result["inserted"] = inserted
        result["updated"] = updated

        # Soft-delete servers not in this sync
        seen_sys_ids = {r["sn_sys_id"] for r in mapped_rows if r["sn_sys_id"]}
        soft_deleted = _soft_delete_missing(cur, seen_sys_ids)
        result["soft_deleted"] = soft_deleted

        conn.commit()
        result["status"] = "success"

        logger.info(
            "Server sync complete: fetched=%s inserted=%s updated=%s soft_deleted=%s",
            result["total_fetched"], result["inserted"],
            result["updated"], result["soft_deleted"],
        )

    except Exception as e:
        logger.exception("Server sync failed: %s", e)
        result["status"] = "failed"
        result["error"] = str(e)
        if conn:
            try:
                conn.rollback()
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
