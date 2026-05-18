"""
scheduler/handlers/servicenow_applications_sync.py
ServiceNow CMDB Application Ingestion → cmdb_applications table

Fetches applications from ServiceNow cmdb_ci_appl table (all statuses except
Retired=7) and upserts them into the public.cmdb_applications table.

First run : creates table if not exists, inserts all records
Daily runs: updates changed records, inserts new ones, soft-deletes removed

Auth  : Basic Auth (EKS_INT_SNOW / password)
Table : cmdb_ci_appl
Filter: install_status != 7  — excludes Retired only
DB    : psycopg2 (sync), owner: svc_annot_dev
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

# Only base Application class, all statuses
SN_STATUS_FILTER = "sys_class_name=cmdb_ci_appl"

# Fields to retrieve from ServiceNow — mapped to cmdb_applications columns
SN_FIELDS = [
    "sys_id",
    "name",
    "short_description",
    "install_status",
    "operational_status",
    "u_business_critcality",       # → business_criticality (note: SN typo)
    "category",
    "subcategory",
    "u_application_category",
    "owned_by",
    "managed_by",
    "u_business_owner",
    "u_owner",
    "u_application_domain",
    "u_data_classification",
    "u_data_hosting",
    "u_lob",                       # → line_of_business
    "u_line_of_business_list",
    "u_discovered_location",
    "u_business_contacts",
    "u_business_service",
    "u_contains_pii",
    "u_is_db_encrypted",
    "u_is_db_server",
    "u_present_in_qualys",
    "u_vulnerability_scan_status",
    "u_cis_benchmark_scan_status",
    "u_cis_hardened",
    "u_certification_status",
    "u_appendix_d",
    "u_corporate_authentication_method_prod",
    "u_corporate_authentication_method_non_prod",
    "u_internal_browser_accessibility_network",
    "u_password_reset",
    "u_shared_credentials",
    "u_sensitive_data_categories",
    "u_sensitive_data_in_non_prod",
    "company",
    "department",
    "location",
    "environment",
    "used_for",
    "is_clustered",
    "sys_class_name",
    "sys_created_on",
    "sys_updated_on",
    "sys_created_by",
    "sys_updated_by",
    # Extra fields for raw_payload
    "u_application",
    "u_application_name",
    "u_application_owner",
    "u_server_environment",
    "u_hosted_at",
    "u_wiz_id",
    "ip_address",
    "u_server_name",
    "u_application_tag",
    "u_program",
    "u_ops_readiness_priority",
    "u_sla_level",
    "u_customer_facing",
    "u_encryption_status",
]


# ── Table DDL ────────────────────────────────────────────────────

_CREATE_TABLE_SQL = """
CREATE TABLE IF NOT EXISTS cmdb_applications (
    id                       SERIAL PRIMARY KEY,
    sn_sys_id                VARCHAR(255) NOT NULL UNIQUE,
    name                     VARCHAR(512),
    short_description        TEXT,
    install_status           VARCHAR(255),
    operational_status       VARCHAR(255),
    business_criticality     VARCHAR(255),
    category                 VARCHAR(255),
    subcategory              VARCHAR(255),
    application_category     VARCHAR(255),
    owned_by                 VARCHAR(512),
    managed_by               VARCHAR(512),
    business_owner           VARCHAR(512),
    asset_owner              VARCHAR(512),
    application_domain       VARCHAR(512),
    data_classification      VARCHAR(255),
    data_hosting_location    VARCHAR(512),
    line_of_business         VARCHAR(512),
    line_of_business_list    TEXT,
    discovered_location      VARCHAR(512),
    business_contacts        TEXT,
    business_service         VARCHAR(512),
    contains_pii             BOOLEAN DEFAULT FALSE,
    is_db_encrypted          BOOLEAN DEFAULT FALSE,
    is_db_server             BOOLEAN DEFAULT FALSE,
    is_present_in_qualys     BOOLEAN DEFAULT FALSE,
    vuln_scan_status         VARCHAR(255),
    cis_benchmark_scan_status VARCHAR(255),
    cis_hardened             BOOLEAN DEFAULT FALSE,
    certification_status     VARCHAR(255),
    appendix_d               BOOLEAN DEFAULT FALSE,
    auth_method_prod         VARCHAR(255),
    auth_method_non_prod     VARCHAR(255),
    browser_accessibility    VARCHAR(255),
    password_reset           BOOLEAN DEFAULT FALSE,
    shared_credentials       VARCHAR(512),
    sensitive_data_categories TEXT,
    sensitive_data_in_non_prod TEXT,
    company                  VARCHAR(512),
    department               VARCHAR(512),
    location                 VARCHAR(1024),
    environment              VARCHAR(255),
    used_for                 VARCHAR(255),
    is_clustered             BOOLEAN DEFAULT FALSE,
    sys_class_name           VARCHAR(255),
    raw_payload              JSONB,
    created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at               TIMESTAMPTZ,
    last_synced_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cmdb_applications_name ON cmdb_applications (name);
CREATE INDEX IF NOT EXISTS idx_cmdb_applications_install_status ON cmdb_applications (install_status);
CREATE INDEX IF NOT EXISTS idx_cmdb_applications_category ON cmdb_applications (category);
CREATE INDEX IF NOT EXISTS idx_cmdb_applications_deleted_at ON cmdb_applications (deleted_at);
CREATE INDEX IF NOT EXISTS idx_cmdb_applications_business_criticality ON cmdb_applications (business_criticality);
"""


# ── DB connection ────────────────────────────────────────────────

def _get_conn():
    conn = psycopg2.connect(**DB_CONFIG)
    conn.autocommit = False
    return conn


def _ensure_table(cur):
    """Create cmdb_applications table if it doesn't exist."""
    cur.execute(_CREATE_TABLE_SQL)
    logger.info("Ensured cmdb_applications table exists.")


# ── ServiceNow API client ───────────────────────────────────────

class ApplicationClient:
    """Sync HTTP client for ServiceNow CMDB Application Table API."""

    def __init__(self):
        self._session = requests.Session()
        self._session.auth = (SNOW_USERNAME, SNOW_PASSWORD)
        self._session.headers.update({
            "Accept": "application/json",
            "Content-Type": "application/json",
        })

    def fetch_applications(self) -> list[dict]:
        """Fetch all applications (excluding Retired) with pagination."""
        records: list[dict] = []
        offset = 0

        while True:
            url = f"{SNOW_INSTANCE_URL}/api/now/table/cmdb_ci_appl"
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
                "cmdb_ci_appl: offset=%s, fetched=%s, total_so_far=%s",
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


def _parse_bool(val) -> bool:
    """Parse ServiceNow boolean string to Python bool."""
    raw = _dv(val) if isinstance(val, dict) else val
    if not raw:
        return False
    return str(raw).lower() in ("true", "1", "yes")


def map_application_record(ci: dict) -> dict:
    """Map a ServiceNow application record to cmdb_applications table columns."""
    sn_sys_id = _dv(ci.get("sys_id")) or ""

    return {
        "sn_sys_id": sn_sys_id,
        "name": _dv(ci.get("name")) or "",
        "short_description": _dv(ci.get("short_description")) or "",
        "install_status": _dv(ci.get("install_status")) or "",
        "operational_status": _dv(ci.get("operational_status")) or "",
        "business_criticality": _dv(ci.get("u_business_critcality")) or "",
        "category": _dv(ci.get("category")) or "",
        "subcategory": _dv(ci.get("subcategory")) or "",
        "application_category": _dv(ci.get("u_application_category")) or "",
        "owned_by": _dv(ci.get("owned_by")) or "",
        "managed_by": _dv(ci.get("managed_by")) or "",
        "business_owner": _dv(ci.get("u_business_owner")) or "",
        "asset_owner": _dv(ci.get("u_owner")) or "",
        "application_domain": _dv(ci.get("u_application_domain")) or "",
        "data_classification": _dv(ci.get("u_data_classification")) or "",
        "data_hosting_location": _dv(ci.get("u_data_hosting")) or "",
        "line_of_business": _dv(ci.get("u_lob")) or "",
        "line_of_business_list": _dv(ci.get("u_line_of_business_list")) or "",
        "discovered_location": _dv(ci.get("u_discovered_location")) or "",
        "business_contacts": _dv(ci.get("u_business_contacts")) or "",
        "business_service": _dv(ci.get("u_business_service")) or "",
        "contains_pii": _parse_bool(ci.get("u_contains_pii")),
        "is_db_encrypted": _parse_bool(ci.get("u_is_db_encrypted")),
        "is_db_server": _parse_bool(ci.get("u_is_db_server")),
        "is_present_in_qualys": _parse_bool(ci.get("u_present_in_qualys")),
        "vuln_scan_status": _dv(ci.get("u_vulnerability_scan_status")) or "",
        "cis_benchmark_scan_status": _dv(ci.get("u_cis_benchmark_scan_status")) or "",
        "cis_hardened": _parse_bool(ci.get("u_cis_hardened")),
        "certification_status": _dv(ci.get("u_certification_status")) or "",
        "appendix_d": _parse_bool(ci.get("u_appendix_d")),
        "auth_method_prod": _dv(ci.get("u_corporate_authentication_method_prod")) or "",
        "auth_method_non_prod": _dv(ci.get("u_corporate_authentication_method_non_prod")) or "",
        "browser_accessibility": _dv(ci.get("u_internal_browser_accessibility_network")) or "",
        "password_reset": _parse_bool(ci.get("u_password_reset")),
        "shared_credentials": _dv(ci.get("u_shared_credentials")) or "",
        "sensitive_data_categories": _dv(ci.get("u_sensitive_data_categories")) or "",
        "sensitive_data_in_non_prod": _dv(ci.get("u_sensitive_data_in_non_prod")) or "",
        "company": _dv(ci.get("company")) or "",
        "department": _dv(ci.get("department")) or "",
        "location": _dv(ci.get("location")) or "",
        "environment": _dv(ci.get("environment")) or "",
        "used_for": _dv(ci.get("used_for")) or "",
        "is_clustered": _parse_bool(ci.get("is_clustered")),
        "sys_class_name": _dv(ci.get("sys_class_name")) or "",
        "raw_payload": ci,
    }


# ── Batch upsert (ON CONFLICT — same pattern as cmdb_servers) ──

_BATCH_UPSERT_SQL = """
    INSERT INTO cmdb_applications (
        sn_sys_id, name, short_description,
        install_status, operational_status, business_criticality,
        category, subcategory, application_category,
        owned_by, managed_by, business_owner, asset_owner,
        application_domain, data_classification, data_hosting_location,
        line_of_business, line_of_business_list,
        discovered_location, business_contacts, business_service,
        contains_pii, is_db_encrypted, is_db_server,
        is_present_in_qualys, vuln_scan_status,
        cis_benchmark_scan_status, cis_hardened,
        certification_status, appendix_d,
        auth_method_prod, auth_method_non_prod,
        browser_accessibility, password_reset,
        shared_credentials, sensitive_data_categories, sensitive_data_in_non_prod,
        company, department, location, environment, used_for,
        is_clustered, sys_class_name,
        raw_payload
    ) VALUES %s
    ON CONFLICT (sn_sys_id) DO UPDATE SET
        name                     = EXCLUDED.name,
        short_description        = EXCLUDED.short_description,
        install_status           = EXCLUDED.install_status,
        operational_status       = EXCLUDED.operational_status,
        business_criticality     = EXCLUDED.business_criticality,
        category                 = EXCLUDED.category,
        subcategory              = EXCLUDED.subcategory,
        application_category     = EXCLUDED.application_category,
        owned_by                 = EXCLUDED.owned_by,
        managed_by               = EXCLUDED.managed_by,
        business_owner           = EXCLUDED.business_owner,
        asset_owner              = EXCLUDED.asset_owner,
        application_domain       = EXCLUDED.application_domain,
        data_classification      = EXCLUDED.data_classification,
        data_hosting_location    = EXCLUDED.data_hosting_location,
        line_of_business         = EXCLUDED.line_of_business,
        line_of_business_list    = EXCLUDED.line_of_business_list,
        discovered_location      = EXCLUDED.discovered_location,
        business_contacts        = EXCLUDED.business_contacts,
        business_service         = EXCLUDED.business_service,
        contains_pii             = EXCLUDED.contains_pii,
        is_db_encrypted          = EXCLUDED.is_db_encrypted,
        is_db_server             = EXCLUDED.is_db_server,
        is_present_in_qualys     = EXCLUDED.is_present_in_qualys,
        vuln_scan_status         = EXCLUDED.vuln_scan_status,
        cis_benchmark_scan_status = EXCLUDED.cis_benchmark_scan_status,
        cis_hardened             = EXCLUDED.cis_hardened,
        certification_status     = EXCLUDED.certification_status,
        appendix_d               = EXCLUDED.appendix_d,
        auth_method_prod         = EXCLUDED.auth_method_prod,
        auth_method_non_prod     = EXCLUDED.auth_method_non_prod,
        browser_accessibility    = EXCLUDED.browser_accessibility,
        password_reset           = EXCLUDED.password_reset,
        shared_credentials       = EXCLUDED.shared_credentials,
        sensitive_data_categories = EXCLUDED.sensitive_data_categories,
        sensitive_data_in_non_prod = EXCLUDED.sensitive_data_in_non_prod,
        company                  = EXCLUDED.company,
        department               = EXCLUDED.department,
        location                 = EXCLUDED.location,
        environment              = EXCLUDED.environment,
        used_for                 = EXCLUDED.used_for,
        is_clustered             = EXCLUDED.is_clustered,
        sys_class_name           = EXCLUDED.sys_class_name,
        raw_payload              = EXCLUDED.raw_payload,
        updated_at               = NOW(),
        deleted_at               = NULL,
        last_synced_at           = NOW()
    WHERE cmdb_applications.raw_payload IS DISTINCT FROM EXCLUDED.raw_payload
       OR cmdb_applications.deleted_at IS NOT NULL
"""

# Lightweight upsert for rows with no data changes — just refresh last_synced_at
_TOUCH_SYNCED_SQL = """
    UPDATE cmdb_applications SET last_synced_at = NOW()
    WHERE sn_sys_id = ANY(%s) AND deleted_at IS NULL
"""


def _row_to_tuple(row: dict) -> tuple:
    return (
        row["sn_sys_id"], row["name"], row["short_description"],
        row["install_status"], row["operational_status"], row["business_criticality"],
        row["category"], row["subcategory"], row["application_category"],
        row["owned_by"], row["managed_by"], row["business_owner"], row["asset_owner"],
        row["application_domain"], row["data_classification"], row["data_hosting_location"],
        row["line_of_business"], row["line_of_business_list"],
        row["discovered_location"], row["business_contacts"], row["business_service"],
        row["contains_pii"], row["is_db_encrypted"], row["is_db_server"],
        row["is_present_in_qualys"], row["vuln_scan_status"],
        row["cis_benchmark_scan_status"], row["cis_hardened"],
        row["certification_status"], row["appendix_d"],
        row["auth_method_prod"], row["auth_method_non_prod"],
        row["browser_accessibility"], row["password_reset"],
        row["shared_credentials"], row["sensitive_data_categories"],
        row["sensitive_data_in_non_prod"],
        row["company"], row["department"], row["location"],
        row["environment"], row["used_for"],
        row["is_clustered"], row["sys_class_name"],
        json.dumps(row["raw_payload"], default=str),
    )


def _upsert_batch(cur, rows: list[dict]) -> tuple[int, int]:
    """Batch upsert using execute_values with ON CONFLICT (sn_sys_id).
    Only updates rows where raw_payload actually changed.
    Returns (inserted, actually_updated) counts."""
    if not rows:
        return 0, 0

    cur.execute("SELECT COUNT(*) FROM cmdb_applications")
    count_before = cur.fetchone()[0]

    # Record time before upsert to identify truly updated rows
    cur.execute("SELECT NOW()")
    sync_start = cur.fetchone()[0]

    values = [_row_to_tuple(r) for r in rows]
    for i in range(0, len(values), UPSERT_BATCH_SIZE):
        batch = values[i:i + UPSERT_BATCH_SIZE]
        execute_values(cur, _BATCH_UPSERT_SQL, batch)
        logger.info("  Batch upsert: %s/%s rows processed.", min(i + UPSERT_BATCH_SIZE, len(values)), len(values))

    cur.execute("SELECT COUNT(*) FROM cmdb_applications")
    count_after = cur.fetchone()[0]

    inserted = count_after - count_before

    # Count rows that were actually updated (updated_at >= sync_start, excluding new inserts)
    cur.execute(
        "SELECT COUNT(*) FROM cmdb_applications WHERE updated_at >= %s AND created_at < %s",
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
    """Soft-delete applications not seen in this sync."""
    if not seen_sys_ids:
        return 0

    placeholders = ",".join(["%s"] * len(seen_sys_ids))
    cur.execute(f"""
        UPDATE cmdb_applications
        SET deleted_at = NOW(), updated_at = NOW()
        WHERE deleted_at IS NULL
          AND sn_sys_id NOT IN ({placeholders})
    """, list(seen_sys_ids))
    count = cur.rowcount

    if count:
        logger.info("  Soft-deleted %s removed applications.", count)
    return count


# ── Main entry point ─────────────────────────────────────────────

def run_sync(skip_db_log: bool = False) -> dict:
    """
    Full ServiceNow application sync → cmdb_applications table.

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
        client = ApplicationClient()
        logger.info("Fetching applications from ServiceNow (all except Retired)...")
        raw_records = client.fetch_applications()
        result["total_fetched"] = len(raw_records)
        logger.info("Fetched %s application records from ServiceNow.", len(raw_records))

        if not raw_records:
            logger.warning("No records fetched from ServiceNow. Aborting to prevent data loss.")
            result["status"] = "failed"
            result["error"] = "No records fetched — aborting as safety measure"
            return result

        # Map to cmdb_applications schema
        mapped_rows = [map_application_record(r) for r in raw_records]
        logger.info("Mapped %s records to cmdb_applications schema.", len(mapped_rows))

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

        # Soft-delete applications not in this sync
        seen_sys_ids = {r["sn_sys_id"] for r in mapped_rows if r["sn_sys_id"]}
        soft_deleted = _soft_delete_missing(cur, seen_sys_ids)
        result["soft_deleted"] = soft_deleted

        conn.commit()
        result["status"] = "success"

        logger.info(
            "Application sync complete: fetched=%s inserted=%s updated=%s soft_deleted=%s",
            result["total_fetched"], result["inserted"],
            result["updated"], result["soft_deleted"],
        )

    except Exception as e:
        logger.exception("Application sync failed: %s", e)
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
