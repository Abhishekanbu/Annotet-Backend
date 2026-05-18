"""
scheduler/handlers/cmdb_assets_sync.py
Assets Table Sync — CMDB Servers + ServiceNow Network Devices

Populates the `cmdb_assets` table (the JOIN target for vulnerability_findings.configuration_item)
from two sources:

  1. cmdb_servers (already in DB, synced daily by ServiceNow Servers handler)
     → servers: Windows, Linux, ESX, AIX, macOS, Citrix, etc.

  2. ServiceNow API (cmdb_ci_ip_firewall / switch / router / netgear)
     → network devices not present in cmdb_servers

No ServiceNow API calls needed for the server portion — reads directly from the
already-synced cmdb_servers table in our DB.

DB: psycopg2 (sync, same pattern as cmdb_sync / umbrella_sync)
"""

from __future__ import annotations

import logging
import os
import time
from datetime import datetime, timezone

import psycopg2
import requests
from psycopg2.extras import execute_values

logger = logging.getLogger(__name__)

# ── Module-level config (overridable by thin wrapper) ────────────────────────

SNOW_INSTANCE_URL = os.environ.get("SNOW_INSTANCE_URL", "https://demo.service-now.com")
SNOW_USERNAME     = os.environ.get("SNOW_USERNAME", "EKS_INT_SNOW")
SNOW_PASSWORD     = os.environ.get("SNOW_PASSWORD", "VMdcfr88")

DB_CONFIG = {
    "host":            os.environ.get("DB_HOST", ""),
    "port":            int(os.environ.get("DB_PORT", "5432")),
    "dbname":          os.environ.get("DB_NAME", "data-ingestion"),
    "user":            os.environ.get("DATA_DB_USER", ""),
    "password":        os.environ.get("DATA_DB_PASSWORD", ""),
    "sslmode":         "require",
    "connect_timeout": 10,
}

NET_CI_CLASSES = [
    "cmdb_ci_ip_firewall",
    "cmdb_ci_ip_switch",
    "cmdb_ci_ip_router",
    "cmdb_ci_netgear",
]

UPSERT_BATCH  = 500
MAX_RETRIES   = 3
REQUEST_TIMEOUT = 60


# ── DB connection ─────────────────────────────────────────────────────────────

def _get_conn():
    conn = psycopg2.connect(**DB_CONFIG)
    conn.autocommit = False
    return conn


# ── Source 1: read servers from cmdb_servers (already in DB) ─────────────────

def _load_server_rows(cur) -> list[tuple]:
    """
    Read cmdb_servers and map to cmdb_assets row tuples.
    No API call needed — cmdb_servers is already synced daily.
    """
    cur.execute("""
        SELECT
            name,
            ip_address,
            operating_system,
            hosted_at,
            location,
            environment,
            install_status,
            type,
            application_name,
            application_owner,
            owner,
            is_exempt_from_patch,
            is_exempt_from_scan,
            is_os_supported,
            is_model_supported,
            os_end_of_support_at,
            model_end_of_support_at,
            sn_sys_id,
            deleted_at
        FROM cmdb_servers
        WHERE name IS NOT NULL AND name != ''
    """)
    rows = []
    for (name, ip, os_, hosted_at, location, env, inst_status, ctype,
         app_name, app_owner, owner, exempt_patch, exempt_scan,
         os_supported, model_supported, os_eol, model_eol,
         sn_sys_id, deleted_at) in cur.fetchall():
        rows.append((
            (name or '').strip(),       # name  (JOIN key)
            ip or None,                 # ip_address
            os_ or None,               # os
            hosted_at or None,         # hosted_at
            None,                      # department
            env or None,               # environment
            inst_status or None,       # install_status
            ctype or None,             # type
            location or None,          # location
            app_name or None,          # application_name
            app_owner or None,         # application_owner
            owner or None,             # owner
            None,                      # asset_owner
            None,                      # data_classification
            None,                      # data_hosting_location
            bool(exempt_patch),        # is_exempt_from_patch
            bool(exempt_scan),         # is_exempt_from_scan
            bool(os_supported),        # is_os_supported
            bool(model_supported),     # is_model_supported
            os_eol,                    # os_end_of_support_at
            model_eol,                 # model_end_of_support_at
            'SERVICENOW',              # source
            sn_sys_id or None,         # sn_sys_id
            deleted_at,                # deleted_at
        ))
    return rows


# ── Source 2: network devices from ServiceNow API ────────────────────────────

def _load_network_device_rows() -> list[tuple]:
    """
    Fetch network device CIs from ServiceNow (not in cmdb_servers).
    Returns asset row tuples for firewalls, switches, routers, netgear devices.
    """
    rows = []
    session = requests.Session()
    session.auth = (SNOW_USERNAME, SNOW_PASSWORD)
    session.headers.update({"Accept": "application/json"})

    for ci_class in NET_CI_CLASSES:
        offset = 0
        while True:
            url = f"{SNOW_INSTANCE_URL}/api/now/table/{ci_class}"
            try:
                resp = session.get(url, params={
                    "sysparm_fields": (
                        "sys_id,name,ip_address,install_status,"
                        "location,u_exempt_from_patch,u_exempt_from_scan"
                    ),
                    "sysparm_limit":  1000,
                    "sysparm_offset": offset,
                    "sysparm_query":  "ip_addressISNOTEMPTY",
                }, timeout=REQUEST_TIMEOUT)
                if resp.status_code != 200:
                    logger.warning("[cmdb_assets] ServiceNow %s returned %s", ci_class, resp.status_code)
                    break
            except Exception as exc:
                logger.warning("[cmdb_assets] ServiceNow request failed for %s: %s", ci_class, exc)
                break

            recs = resp.json().get("result", [])
            for r in recs:
                name = (r.get("name") or "").strip()
                ip   = (r.get("ip_address") or "").strip()
                if not name and not ip:
                    continue
                asset_name = name or ip  # fall back to IP if no hostname

                def _dv(val):
                    if isinstance(val, dict):
                        return val.get("display_value") or val.get("value") or ""
                    return str(val) if val else ""

                exempt_patch = _dv(r.get("u_exempt_from_patch", "")).lower() in ("true", "1", "yes")
                exempt_scan  = _dv(r.get("u_exempt_from_scan",  "")).lower() in ("true", "1", "yes")
                inst_status  = _dv(r.get("install_status")) or "Installed"
                location     = _dv(r.get("location"))
                sn_sys_id    = _dv(r.get("sys_id"))
                device_type  = ci_class.replace("cmdb_ci_", "").replace("_", " ").title()

                rows.append((
                    asset_name,         # name
                    ip or None,         # ip_address
                    None,               # os
                    None,               # hosted_at
                    None,               # department
                    None,               # environment
                    inst_status,        # install_status
                    device_type,        # type  e.g. "Ip Firewall", "Ip Switch"
                    location or None,   # location
                    None,               # application_name
                    None,               # application_owner
                    None,               # owner
                    None,               # asset_owner
                    None,               # data_classification
                    None,               # data_hosting_location
                    exempt_patch,       # is_exempt_from_patch
                    exempt_scan,        # is_exempt_from_scan
                    True,               # is_os_supported
                    True,               # is_model_supported
                    None,               # os_end_of_support_at
                    None,               # model_end_of_support_at
                    "SERVICENOW",       # source
                    sn_sys_id or None,  # sn_sys_id
                    None,               # deleted_at
                ))

            logger.info("[cmdb_assets] %s: fetched %s records (offset %s)", ci_class, len(recs), offset)
            if len(recs) < 1000:
                break
            offset += 1000

    return rows


# ── Upsert ────────────────────────────────────────────────────────────────────

_UPSERT_SQL = """
    INSERT INTO cmdb_assets (
        name, ip_address, os, hosted_at, department, environment,
        install_status, type, location,
        application_name, application_owner, owner,
        asset_owner, data_classification, data_hosting_location,
        is_exempt_from_patch, is_exempt_from_scan,
        is_os_supported, is_model_supported,
        os_end_of_support_at, model_end_of_support_at,
        source, sn_sys_id, deleted_at,
        created_at, updated_at, last_synced_at
    ) VALUES %s
    ON CONFLICT (LOWER(name)) WHERE deleted_at IS NULL DO UPDATE SET
        ip_address              = EXCLUDED.ip_address,
        os                      = EXCLUDED.os,
        hosted_at               = EXCLUDED.hosted_at,
        environment             = EXCLUDED.environment,
        install_status          = EXCLUDED.install_status,
        type                    = EXCLUDED.type,
        location                = EXCLUDED.location,
        application_name        = EXCLUDED.application_name,
        application_owner       = EXCLUDED.application_owner,
        owner                   = EXCLUDED.owner,
        is_exempt_from_patch    = EXCLUDED.is_exempt_from_patch,
        is_exempt_from_scan     = EXCLUDED.is_exempt_from_scan,
        is_os_supported         = EXCLUDED.is_os_supported,
        is_model_supported      = EXCLUDED.is_model_supported,
        os_end_of_support_at    = EXCLUDED.os_end_of_support_at,
        model_end_of_support_at = EXCLUDED.model_end_of_support_at,
        deleted_at              = EXCLUDED.deleted_at,
        sn_sys_id               = EXCLUDED.sn_sys_id,
        updated_at              = EXCLUDED.updated_at,
        last_synced_at          = EXCLUDED.last_synced_at
"""


def _upsert_rows(cur, rows: list[tuple], now: datetime) -> tuple[int, int]:
    if not rows:
        return 0, 0

    # Deduplicate by LOWER(name) — keep last occurrence (network devices override servers on collision)
    seen: dict = {}
    for r in rows:
        key = (r[0] or '').strip().lower()  # name is first element
        if key:
            seen[key] = r
    deduped = list(seen.values())
    if len(deduped) < len(rows):
        logger.info("[cmdb_assets] Deduped %s → %s rows", len(rows), len(deduped))

    # Append timestamps to each row
    stamped = [r + (now, now, now) for r in deduped]

    cur.execute("SELECT COUNT(*) FROM cmdb_assets")
    before = cur.fetchone()[0]

    for i in range(0, len(stamped), UPSERT_BATCH):
        batch = stamped[i:i + UPSERT_BATCH]
        execute_values(cur, _UPSERT_SQL, batch)
        logger.info("[cmdb_assets] Upserted %s/%s rows", min(i + UPSERT_BATCH, len(stamped)), len(stamped))

    cur.execute("SELECT COUNT(*) FROM cmdb_assets")
    after = cur.fetchone()[0]

    inserted = after - before
    updated  = len(rows) - inserted
    return inserted, updated


def _mark_gone_deleted(cur, now: datetime) -> int:
    """Soft-delete cmdb_assets not seen in this sync run (no longer in CMDB)."""
    cur.execute(
        """
        UPDATE cmdb_assets
        SET deleted_at = %s, updated_at = %s
        WHERE deleted_at IS NULL
          AND last_synced_at < %s - INTERVAL '2 hours'
        """,
        (now, now, now),
    )
    return cur.rowcount


# ── Entry point ───────────────────────────────────────────────────────────────

def run_sync(skip_db_log: bool = False) -> dict:
    """
    Full cmdb_assets table sync.

    Returns:
        {
            "status": "success" | "failed",
            "total_rows": int,
            "inserted": int,
            "updated": int,
            "deactivated": int,
            "server_rows": int,
            "network_rows": int,
        }
    """
    result = {
        "status":       "failed",
        "total_rows":   0,
        "inserted":     0,
        "updated":      0,
        "deactivated":  0,
        "server_rows":  0,
        "network_rows": 0,
    }
    conn = None
    cur  = None

    try:
        now = datetime.now(timezone.utc)
        conn = _get_conn()
        cur  = conn.cursor()

        # 1. Load servers from cmdb_servers (DB read — no API call)
        logger.info("[cmdb_assets] Loading servers from cmdb_servers...")
        server_rows = _load_server_rows(cur)
        result["server_rows"] = len(server_rows)
        logger.info("[cmdb_assets] %s server rows", len(server_rows))

        # 2. Load network devices from ServiceNow API
        logger.info("[cmdb_assets] Loading network devices from ServiceNow...")
        net_rows = _load_network_device_rows()
        result["network_rows"] = len(net_rows)
        logger.info("[cmdb_assets] %s network device rows", len(net_rows))

        # 3. Combine and upsert
        all_rows = server_rows + net_rows
        result["total_rows"] = len(all_rows)
        logger.info("[cmdb_assets] Upserting %s total asset rows...", len(all_rows))

        inserted, updated = _upsert_rows(cur, all_rows, now)
        result["inserted"] = inserted
        result["updated"]  = updated

        # 4. Soft-delete cmdb_assets no longer seen in CMDB
        deactivated = _mark_gone_deleted(cur, now)
        result["deactivated"] = deactivated

        conn.commit()
        result["status"] = "success"
        logger.info(
            "[cmdb_assets] Sync complete: total=%s inserted=%s updated=%s deactivated=%s",
            len(all_rows), inserted, updated, deactivated,
        )

    except Exception as exc:
        logger.exception("[cmdb_assets] Sync failed: %s", exc)
        result["status"] = "failed"
        result["error"]  = str(exc)
        if conn:
            try: conn.rollback()
            except Exception: pass
    finally:
        if cur:
            try: cur.close()
            except Exception: pass
        if conn:
            try: conn.close()
            except Exception: pass

    return result


# ── CLI ───────────────────────────────────────────────────────────────────────

if __name__ == "__main__":
    import json as _json
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s [%(levelname)s] %(name)s - %(message)s",
    )
    summary = run_sync()
    print(_json.dumps(summary, indent=2, default=str))
