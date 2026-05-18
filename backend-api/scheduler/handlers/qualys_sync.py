"""
scheduler/handlers/qualys_sync.py
Qualys VMDR Detection Ingestion

Fetches all confirmed active detections from the Qualys Detection API (all severities),
fetches vulnerability titles/categories directly from the Qualys Knowledge Base API
(no dependency on the qualys_kb DB table), correlates with CMDB (hostname, server_type,
hosted_at, install_status) and ServiceNow (non-exempt network device IPs), classifies
each detection into a vulnerability_type bucket, and upserts into the
qualys_vulnerability_findings table.

Auth: HTTP Basic (QUALYS_USERNAME / QUALYS_PASSWORD)
DB: psycopg2 (sync, same pattern as cmdb_sync / umbrella_sync)
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import time
import xml.etree.ElementTree as ET
from datetime import datetime, timezone

import psycopg2
import psycopg2.extras
import requests
import urllib3
from psycopg2.extras import execute_values

urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)

logger = logging.getLogger(__name__)

# ── Module-level config (overridable by thin wrapper) ────────────────────────

QUALYS_DET_URL = os.environ.get(
    "QUALYS_DET_URL",
    "https://qualysguard.qg2.apps.qualys.com/api/2.0/fo/asset/host/vm/detection/",
)
QUALYS_KB_URL = os.environ.get(
    "QUALYS_KB_URL",
    "https://qualysguard.qg2.apps.qualys.com/api/2.0/fo/knowledge_base/vuln/",
)
QUALYS_USERNAME = os.environ.get("QUALYS_USERNAME", "schas2sa2")
QUALYS_PASSWORD = os.environ.get("QUALYS_PASSWORD", "eQcq3jJ_fiw1245")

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

TARGET_TABLE   = "qualys_vulnerability_findings"
UPSERT_BATCH   = 500
REQUEST_TIMEOUT = 300  # Qualys API can be slow
MAX_RETRIES    = 2

# ── Classification constants ─────────────────────────────────────────────────

WIN_OS_QIDS = {
    '45003', '70003', '38863', '38695', '377922',
    '90019', '371164', '376232', '378332', '92161',
}
NON_OS_CATS = {
    'Internet Explorer', 'Office Application', 'Database',
    'Web server', 'Local', 'Security Policy',
    'File transfer Protocol',   # with space
    'File transferProtocol',    # original typo variant (no space before Protocol)
}
NET_DEVICE_TAGS = {
    'Domestic-Network Switch(Cisco)',
    'Domestic-Network Cisco ASA Firewall Group',
    'Domestic-Network Router(Cisco)',
    'Domestic-Network Palo-Alto Firewall Group',
}
NET_CI_CLASSES = [
    'cmdb_ci_ip_firewall', 'cmdb_ci_ip_switch',
    'cmdb_ci_ip_router', 'cmdb_ci_netgear',
]
TYPE_TO_CICLASS = {
    'Linux Server':                 'cmdb_ci_linux_server',
    'Windows Server':               'cmdb_ci_windows_server',
    'AIX Server':                   'cmdb_ci_aix_server',
    'ESX Server':                   'cmdb_ci_esx_server',
    'VMware vCenter Server Object': 'cmdb_ci_vcenter_server_obj',
    'OS/X Server':                  'cmdb_ci_osx_server',
    'Citrix Netscaler':             'cmdb_ci_netscalerinstance',
}


# ── Helpers ──────────────────────────────────────────────────────────────────

def _get_conn():
    conn = psycopg2.connect(**DB_CONFIG)
    conn.autocommit = False
    return conn


def _fix_xml(text: str) -> str:
    """Strip XML comments that Qualys sometimes embeds."""
    return re.sub(r'<!--.*?-->', '', text, flags=re.DOTALL).strip()


def _unique_id(ip: str, qid: str) -> str:
    return hashlib.md5(f"{ip}:{qid}".encode()).hexdigest()


# ── Classification logic ──────────────────────────────────────────────────────

def _classify(tags: str, qid: str, title: str, category: str,
              hosted_at: str, ci_class: str, desc: str) -> str | None:
    """Return vulnerability_type string or None (unclassified)."""
    t  = title.lower()
    q  = str(qid)
    wm       = 'windows' in t or 'microsoft' in t
    bad_cat  = category in NON_OS_CATS
    bad_w    = any(x in t for x in ['sql', 'sql server', 'visual', 'studio', 'asp.net', '.net', 'microsoft edge'])
    bad_n    = any(x in t for x in ['sql', 'sql server', 'visual', 'studio', 'asp.net', '.net'])

    if tags and 'Domestic-Windows Servers Group' in tags:
        is_os  = (wm and not bad_cat and not bad_w) or q in WIN_OS_QIDS
        is_nos = ((wm and (bad_cat or bad_n)) or not wm) and q not in WIN_OS_QIDS
        cloud  = hosted_at == 'AWS'
        onprem = not cloud   # everything that isn't AWS is On-Prem
        if is_os:
            if cloud:  return 'Windows Cloud OS'
            if onprem: return 'Windows OnPrem OS'
        if is_nos:
            if cloud:  return 'Windows Cloud NON-OS'
            if onprem: return 'Windows OnPrem NON-OS'
    if (tags and 'Oracle Linux' in tags and 'Hadoop' in tags
            and hosted_at == 'Oracle' and ci_class == 'cmdb_ci_linux_server'):
        return 'Hadoop OS' if 'oracle enterprise linux security update' in t else 'Hadoop NON-OS'
    if (tags and 'Oracle Linux' in tags
            and hosted_at == 'Oracle' and ci_class == 'cmdb_ci_linux_server'):
        return 'Linux Oracle OS' if 'oracle enterprise linux security update' in t else 'Linux Oracle NON-OS'
    if tags and 'Domestic-Linux On Prem Servers Group' in tags:
        os_kw = ['red hat update for', 'ubuntu security notification', 'red hat enterprise linux']
        return 'Linux OnPrem OS' if any(x in t for x in os_kw) else 'Linux OnPrem NON-OS'
    if ci_class == 'cmdb_ci_aix_server' and tags and 'Domestic-Linux AIX Servers Group' in tags:
        return 'AIX OS' if ('ibm aix' in t or 'ibm advanced interactive executive' in t) else 'AIX NON-OS'
    if (ci_class == 'cmdb_ci_linux_server' and hosted_at == 'InVia'
            and tags and 'Invia Infra' in tags):
        return 'inVia OS' if 'ubuntu security notification' in t else 'inVia NON-OS'
    if ci_class == 'cmdb_ci_osx_server' and tags and 'Domestic-MACOS Servers Group' in tags:
        return 'MAC OS'
    if (ci_class == 'cmdb_ci_linux_server' and desc and 'appliance' in desc
            and tags and 'Domestic-Linux Appliance Group' in tags):
        return 'Linux Appliance OS' if 'oracle enterprise linux security update' in t else 'Linux Appliance NON-OS'
    if (ci_class in ('cmdb_ci_esx_server', 'cmdb_ci_vcenter_server_obj')
            and tags and ('Domestic-ESXI Servers Group' in tags or 'Domestic-All vCenters Group' in tags)):
        return 'ESX OS'
    return None


# ── Data loading ──────────────────────────────────────────────────────────────

def _fetch_kb_from_api(qids: set) -> dict:
    """
    Fetch title + category for the given QIDs directly from the Qualys KB API.
    No dependency on the qualys_kb DB table.

    Returns: {qid_str: {'title': str, 'category': str}}
    """
    if not qids:
        return {}

    kb: dict = {}
    session = requests.Session()
    session.auth = (QUALYS_USERNAME, QUALYS_PASSWORD)
    session.headers.update({"X-Requested-With": "Python"})
    session.verify = False

    # Qualys KB API accepts a comma-separated list of QIDs via the `ids` parameter.
    # Chunk into batches of 1000 to stay well within URL/payload limits.
    qid_list = sorted(qids)
    chunk_size = 1000
    for i in range(0, len(qid_list), chunk_size):
        chunk = qid_list[i:i + chunk_size]
        params = {
            "action":  "list",
            "ids":     ",".join(chunk),
            "details": "Basic",   # Basic returns QID, TITLE, CATEGORY — enough for classification
        }
        logger.info(
            "[qualys_kb] Fetching KB for %s QIDs (chunk %s-%s)...",
            len(chunk), i + 1, i + len(chunk),
        )
        for attempt in range(1, MAX_RETRIES + 1):
            try:
                resp = session.post(QUALYS_KB_URL, data=params, timeout=120)
                resp.raise_for_status()
                break
            except Exception as exc:
                if attempt == MAX_RETRIES:
                    logger.error("[qualys_kb] KB fetch failed after %s attempts: %s", MAX_RETRIES, exc)
                    return kb   # return whatever we have so far rather than crashing
                logger.warning("[qualys_kb] Attempt %s failed: %s. Retrying.", attempt, exc)
                time.sleep(3 * attempt)

        root = ET.fromstring(_fix_xml(resp.text))
        for vuln in root.findall('.//VULN'):
            qid_el      = vuln.find('QID')
            title_el    = vuln.find('TITLE')
            category_el = vuln.find('CATEGORY')
            if qid_el is None:
                continue
            kb[qid_el.text.strip()] = {
                'title':    (title_el.text or '') if title_el is not None else '',
                'category': (category_el.text or '') if category_el is not None else '',
            }

    logger.info("[qualys_kb] Fetched %s KB records from API", len(kb))
    return kb


def _load_cmdb(cur) -> dict:
    """Load cmdb_servers: {ip: {hostname, ci_class, server_type, hosted_at, ...}}"""
    cur.execute("""
        SELECT ip_address, name, type, hosted_at, short_description,
               install_status, is_exempt_from_patch, application_name, location
        FROM cmdb_servers
        WHERE deleted_at IS NULL
          AND ip_address IS NOT NULL AND ip_address != ''
    """)
    result = {}
    for ip, hostname, ctype, hosted, desc, inst, exempt, appname, loc in cur.fetchall():
        result[ip.strip()] = {
            'hostname':             hostname or ip.strip(),
            'ci_class':             TYPE_TO_CICLASS.get(ctype or '', ''),
            'server_type':          ctype or '',
            'hosted_at':            hosted or '',
            'desc':                 (desc or '').lower(),
            'install_status':       inst or '',
            'is_exempt_from_patch': bool(exempt) if exempt is not None else False,
            'application_name':     appname or '',
            'location':             loc or '',
        }
    return result


def _load_nonexempt_network_ips(cmdb: dict) -> set:
    """
    Query ServiceNow for non-exempt network device IPs.
    Also adds minimal CMDB entries for network devices not in cmdb_servers.
    """
    net_ips: set = set()
    session = requests.Session()
    session.auth = (SNOW_USERNAME, SNOW_PASSWORD)
    session.headers.update({"Accept": "application/json"})

    for ci_class in NET_CI_CLASSES:
        offset = 0
        while True:
            url = f"{SNOW_INSTANCE_URL}/api/now/table/{ci_class}"
            try:
                resp = session.get(url, params={
                    "sysparm_fields": "ip_address,name,install_status",
                    "sysparm_limit":  1000,
                    "sysparm_offset": offset,
                    "sysparm_query":  "ip_addressISNOTEMPTY^u_exempt_from_patch=false",
                }, timeout=60)
                if resp.status_code != 200:
                    logger.warning("ServiceNow %s returned %s", ci_class, resp.status_code)
                    break
            except Exception as exc:
                logger.warning("ServiceNow request failed for %s: %s", ci_class, exc)
                break

            recs = resp.json().get('result', [])
            for r in recs:
                ip = (r.get('ip_address') or '').strip()
                if not ip:
                    continue
                net_ips.add(ip)
                if ip not in cmdb:
                    cmdb[ip] = {
                        'hostname':             r.get('name') or ip,
                        'ci_class':             ci_class,
                        'server_type':          ci_class.replace('cmdb_ci_', '').replace('_', ' ').title(),
                        'hosted_at':            '',
                        'desc':                 '',
                        'install_status':       'Installed',
                        'is_exempt_from_patch': False,
                        'application_name':     '',
                        'location':             '',
                    }
            if len(recs) < 1000:
                break
            offset += 1000

    return net_ips


def _fetch_qualys_detections() -> dict:
    """
    Fetch sev 4+5 confirmed active detections from Qualys Detection API.
    Returns host_data: {ip: {tags, latest_scan, dets: {qid: {ff, status, severity}}}}
    """
    host_data: dict = {}
    session = requests.Session()
    session.auth = (QUALYS_USERNAME, QUALYS_PASSWORD)
    session.headers.update({"X-Requested-With": "Python"})
    session.verify = False

    logger.info("[qualys] Fetching all severities (1-5) detections...")
    params = {
        "action":             "list",
        "show_tags":          "1",
        "arf_kernel_filter":  "1",
        "severities":         "1,2,3,4,5",
        "status":             "Active,New,Re-Opened",
        "include_vuln_type":  "confirmed",
        "include_ignored":    "0",
        "truncation_limit":   "0",
    }

    for attempt in range(1, MAX_RETRIES + 1):
        try:
            resp = session.post(QUALYS_DET_URL, data=params, timeout=REQUEST_TIMEOUT)
            resp.raise_for_status()
            break
        except Exception as exc:
            if attempt == MAX_RETRIES:
                raise
            logger.warning("[qualys] Attempt %s failed: %s. Retrying.", attempt, exc)
            time.sleep(5 * attempt)

    root  = ET.fromstring(_fix_xml(resp.text))
    hosts = root.findall('.//HOST')
    logger.info("[qualys] All severities: %s host records", len(hosts))

    for host in hosts:
        ip_el = host.find('IP')
        if ip_el is None:
            continue
        ip = (ip_el.text or '').strip()
        if not ip:
            continue

        scan_dt = (
            host.findtext('LAST_VM_SCANNED_DATE')
            or host.findtext('LAST_SCAN_DATETIME')
            or '1970-01-01'
        )
        tags = ','.join(
            t.text.strip() for t in host.findall('.//TAG/NAME') if t.text
        )

        this_dets: dict = {}
        for det in host.findall('.//DETECTION'):
            qid_el = det.find('QID')
            st_el  = det.find('STATUS')
            ff_el  = det.find('FIRST_FOUND_DATETIME')
            sv_el  = det.find('SEVERITY')
            if qid_el is None:
                continue
            st = st_el.text if st_el is not None else ''
            if st not in ('Active', 'New', 'Re-Opened'):
                continue
            qid = qid_el.text.strip()
            ff  = ff_el.text.strip() if ff_el is not None and ff_el.text else ''
            sv  = int(sv_el.text) if sv_el is not None and sv_el.text else 0
            this_dets[qid] = {'ff': ff, 'status': st, 'severity': sv}

        if ip not in host_data:
            host_data[ip] = {'tags': tags, 'latest_scan': scan_dt, 'dets': this_dets}
        elif scan_dt > host_data[ip]['latest_scan']:
            host_data[ip] = {'tags': tags, 'latest_scan': scan_dt, 'dets': this_dets}
        elif scan_dt == host_data[ip]['latest_scan']:
            host_data[ip]['dets'].update(this_dets)

    return host_data


# ── Row builder ───────────────────────────────────────────────────────────────

def _parse_ts(val: str) -> datetime | None:
    if not val or val.startswith('1970'):
        return None
    try:
        return datetime.fromisoformat(val.replace('Z', '+00:00'))
    except ValueError:
        return None


def _build_rows(host_data: dict, cmdb: dict, kb: dict,
                net_nonexempt_ips: set, now: datetime) -> list[tuple]:
    rows: list[tuple] = []

    for ip, h in host_data.items():
        tags    = h['tags']
        tag_set = set(t.strip() for t in tags.split(',') if t.strip())
        c       = cmdb.get(ip, {})

        is_network = ip in net_nonexempt_ips and bool(NET_DEVICE_TAGS.intersection(tag_set))

        if not is_network:
            if c.get('install_status', '') not in ('Installed', 'Stopped'):
                continue

        hostname    = c.get('hostname', ip)
        ci_class    = c.get('ci_class', '')
        server_type = c.get('server_type', '')
        hosted_at   = c.get('hosted_at', '')
        desc        = c.get('desc', '')
        inst_status = c.get('install_status', 'Installed')
        exempt      = c.get('is_exempt_from_patch', False)

        for qid, det in h['dets'].items():
            ff       = det['ff']
            status   = det['status']
            sev_int  = det['severity']

            # Store severity as VARCHAR matching vulnerability_findings format: "5 - Critical"
            _SEV_LABEL = {5: 'Critical', 4: 'High', 3: 'Medium', 2: 'Low', 1: 'None'}
            sev_str  = f"{sev_int} - {_SEV_LABEL.get(sev_int, 'Unknown')}" if sev_int else None

            kb_info  = kb.get(qid, {'title': '', 'category': ''})
            title    = kb_info['title']
            category = kb_info['category']

            if is_network:
                vuln_type = 'Network Devices NON-OS'
            else:
                vuln_type = _classify(tags, qid, title, category, hosted_at, ci_class, desc)

            details = json.dumps({
                "ip_address":             ip,
                "asset_tags":             sorted(tag_set),
                "hosted_at":              hosted_at or None,
                "is_zero_day":            False,
                "is_os_supported":        True,
                "is_model_supported":     True,
                "is_exempt_from_patch":   exempt,
                "is_ignored":             False,
                "is_disabled":            False,
                "is_reopened":            status == 'Re-Opened',
                "closed_at":              None,
                "type":                   "Confirmed",
                "tracking_method":        "IP",
                "vulnerable_asset_summary": None,
                "aws_account_name":       None,
                "last_updated_at":        h['latest_scan'],
            })

            uid = _unique_id(ip, qid)
            rows.append((
                uid,                        # unique_id
                qid,                        # vulnerability_code
                int(qid) if qid.isdigit() else None,  # qid (integer)
                title,                      # title
                title,                      # summary (same as title — matches production column)
                sev_str,                    # severity VARCHAR e.g. "5 - Critical"
                status,                     # status
                server_type,                # server_type
                hostname,                   # hostname
                ip,                         # ip_address
                hostname,                   # configuration_item (JOIN key)
                inst_status,                # install_status
                hosted_at or None,          # hosted_at
                _parse_ts(ff),              # first_found_at
                _parse_ts(h['latest_scan']) or now,  # last_found_at
                vuln_type,                  # vulnerability_type
                details,                    # details JSONB
                'QUALYS_VMDR',              # source
                True,                       # is_active
                now,                        # created_at
                now,                        # updated_at
            ))

    return rows


# ── Upsert ────────────────────────────────────────────────────────────────────

_UPSERT_SQL = f"""
    INSERT INTO {TARGET_TABLE} (
        unique_id, vulnerability_code, qid, title, summary, severity,
        status, server_type, hostname, ip_address, configuration_item,
        install_status, hosted_at, first_found_at, last_found_at,
        vulnerability_type, details, source, is_active, created_at, updated_at
    ) VALUES %s
    ON CONFLICT (unique_id) DO UPDATE SET
        status             = EXCLUDED.status,
        title              = EXCLUDED.title,
        summary            = EXCLUDED.summary,
        last_found_at      = EXCLUDED.last_found_at,
        vulnerability_type = EXCLUDED.vulnerability_type,
        install_status     = EXCLUDED.install_status,
        hostname           = EXCLUDED.hostname,
        configuration_item = EXCLUDED.configuration_item,
        is_active          = EXCLUDED.is_active,
        details            = EXCLUDED.details,
        updated_at         = EXCLUDED.updated_at
"""


def _upsert_rows(cur, rows: list[tuple]) -> tuple[int, int]:
    if not rows:
        return 0, 0
    cur.execute(f"SELECT COUNT(*) FROM {TARGET_TABLE}")
    before = cur.fetchone()[0]
    for i in range(0, len(rows), UPSERT_BATCH):
        batch = rows[i:i + UPSERT_BATCH]
        execute_values(cur, _UPSERT_SQL, batch)
        logger.info("[qualys] Upserted %s/%s rows", min(i + UPSERT_BATCH, len(rows)), len(rows))
    cur.execute(f"SELECT COUNT(*) FROM {TARGET_TABLE}")
    after = cur.fetchone()[0]
    inserted = after - before
    updated  = len(rows) - inserted
    return inserted, updated


def _mark_gone_inactive(cur, now: datetime) -> int:
    """Soft-delete rows for detections no longer seen in Qualys (not updated this run)."""
    cur.execute(
        f"""
        UPDATE {TARGET_TABLE}
        SET is_active = FALSE, deleted_at = %s
        WHERE source = 'QUALYS_VMDR'
          AND is_active = TRUE
          AND deleted_at IS NULL
          AND updated_at < %s - INTERVAL '2 hours'
        """,
        (now, now),
    )
    return cur.rowcount


# ── Entry point ───────────────────────────────────────────────────────────────

def run_sync(skip_db_log: bool = False) -> dict:
    """
    Full Qualys detection sync.

    Returns:
        {
            "status": "success" | "failed",
            "total_detections": int,
            "inserted": int,
            "updated": int,
            "deactivated": int,
            "unique_ips": int,
        }
    """
    result = {
        "status":            "failed",
        "total_detections":  0,
        "inserted":          0,
        "updated":           0,
        "deactivated":       0,
        "unique_ips":        0,
    }
    conn = None
    cur  = None

    try:
        now = datetime.now(timezone.utc)

        # 1. Load CMDB from DB
        logger.info("[qualys] Loading CMDB...")
        conn = _get_conn()
        cur  = conn.cursor()
        cmdb = _load_cmdb(cur)
        logger.info("[qualys] %s CMDB IPs", len(cmdb))

        # 2. Load non-exempt network IPs from ServiceNow
        logger.info("[qualys] Loading non-exempt network IPs from ServiceNow...")
        net_nonexempt_ips = _load_nonexempt_network_ips(cmdb)
        logger.info("[qualys] %s non-exempt network IPs", len(net_nonexempt_ips))

        # 3. Fetch Qualys detections
        host_data = _fetch_qualys_detections()
        result["unique_ips"] = len(host_data)
        logger.info("[qualys] %s unique IPs in Qualys", len(host_data))

        # 4. Fetch KB titles/categories from Qualys API for only the QIDs we detected
        all_qids = {qid for h in host_data.values() for qid in h['dets']}
        logger.info("[qualys] Fetching KB for %s unique QIDs from Qualys API...", len(all_qids))
        kb = _fetch_kb_from_api(all_qids)

        # 5. Build rows
        rows = _build_rows(host_data, cmdb, kb, net_nonexempt_ips, now)
        result["total_detections"] = len(rows)
        logger.info("[qualys] %s detection rows to upsert", len(rows))

        # 5. Upsert
        inserted, updated = _upsert_rows(cur, rows)
        result["inserted"] = inserted
        result["updated"]  = updated

        # 6. Soft-delete detections no longer active in Qualys
        deactivated = _mark_gone_inactive(cur, now)
        result["deactivated"] = deactivated

        conn.commit()
        result["status"] = "success"
        logger.info(
            "[qualys] Sync complete: detections=%s inserted=%s updated=%s deactivated=%s",
            len(rows), inserted, updated, deactivated,
        )

    except Exception as exc:
        logger.exception("[qualys] Sync failed: %s", exc)
        result["status"] = "failed"
        result["error"]  = str(exc)
        if conn:
            try:
                conn.rollback()
            except Exception:
                pass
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
