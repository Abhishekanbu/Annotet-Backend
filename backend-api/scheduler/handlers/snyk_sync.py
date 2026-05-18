#!/usr/bin/env python3
"""
Snyk Daily Sync Job
- Backfill mode (--backfill): Delete existing SNYK rows, insert all open+resolved issues
- Daily sync mode (default): Detect new/resolved/reopened issues and update DB

One row per vulnerability per project. Status tracked as OPEN/CLOSED.
"""

import os
import requests
import json
import uuid
import psycopg2
import urllib.parse
import time
import sys
import argparse
import logging
from datetime import datetime, date
from psycopg2.extras import execute_values
from concurrent.futures import ThreadPoolExecutor, as_completed
import threading

# === Configuration ===
SNYK_TOKEN = os.environ.get("SNYK_TOKEN", "")
SNYK_API_VERSION = "2024-10-15"

DB_CONFIG = {
    "host": os.environ.get("DB_HOST", ""),
    "port": int(os.environ.get("DB_PORT", 5432)),
    "dbname": os.environ.get("DB_NAME", ""),
    "user": os.environ.get("DATA_DB_USER", ""),
    "password": os.environ.get("DATA_DB_PASSWORD", ""),
    "sslmode": "prefer" if os.environ.get("DB_SSL", "true").lower() == "false" else "require",
}

HEADERS = {
    "Authorization": f"token {SNYK_TOKEN}",
    "Accept": "application/vnd.api+json"
}
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
MAPPING_FILE = os.path.join(SCRIPT_DIR, "projectMapping.json")

# Default cutoff: only include issues discovered on or after this date
# Can be overridden via --start-date CLI argument
CUTOFF_DATE = date(2025, 10, 1)

# Parallel API fetch settings
PARALLEL_WORKERS = 10

# Global: DB-provided projects override (set by load_config_from_db if available)
_DB_PROJECTS = None

# Global cache for fix versions (shared across threads and projects)
_fix_version_cache = {}
_fix_cache_lock = threading.Lock()

# === Logging ===
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S"
)
log = logging.getLogger("snyk_sync")


# === Scheduler DB Config ===
def load_config_from_db(tool_key):
    """Load job configuration from import_job_configs table.
    Returns dict with config values, or None if table/config doesn't exist.
    Falls back gracefully — does not break if scheduler tables aren't set up yet.
    """
    try:
        conn = psycopg2.connect(**DB_CONFIG)
        cur = conn.cursor()
        cur.execute("""
            SELECT enabled, historical, date_start, date_end, projects
            FROM import_job_configs
            WHERE tool_key = %s
        """, (tool_key,))
        row = cur.fetchone()
        cur.close()
        conn.close()

        if row:
            return {
                'enabled': row[0],
                'historical': row[1],
                'date_start': row[2],
                'date_end': row[3],
                'projects': row[4],
            }
        return None
    except Exception as e:
        log.info(f"  DB config not available: {e}")
        return None


def load_config_from_json(tool_key):
    """Load job configuration from scheduler_config.json file.
    Fallback when import_job_configs table is not available (e.g., fresh environment).
    Returns dict with config values, or None if file/config doesn't exist.
    """
    config_file = os.path.join(SCRIPT_DIR, "scheduler_config.json")
    try:
        with open(config_file, "r") as f:
            config = json.load(f)

        tool_config = config.get("import_job_configs", {}).get(tool_key)
        if not tool_config:
            return None

        date_start = None
        if tool_config.get("date_start"):
            date_start = date.fromisoformat(tool_config["date_start"])

        date_end = None
        if tool_config.get("date_end"):
            date_end = date.fromisoformat(tool_config["date_end"])

        return {
            'enabled': tool_config.get('enabled', True),
            'historical': tool_config.get('historical', False),
            'date_start': date_start,
            'date_end': date_end,
            'projects': tool_config.get('projects') or None,
        }
    except Exception as e:
        log.info(f"  JSON config not available: {e}")
        return None


def parse_db_projects(projects_array):
    """Parse projects from import_job_configs.projects TEXT[].
    Expected format: ["orgId:projectId", ...]
    Returns list of (project_name, org_id, project_id) tuples.
    """
    projects = []
    seen = set()
    for entry in projects_array:
        entry = entry.strip()
        if ':' not in entry:
            log.warning(f"  Skipping invalid DB project entry (expected orgId:projectId): {entry}")
            continue
        parts = entry.split(':', 1)
        org_id = parts[0].strip()
        pid = parts[1].strip()
        if org_id and pid and (org_id, pid) not in seen:
            seen.add((org_id, pid))
            projects.append((f"project-{len(projects)+1}", org_id, pid))
    return projects


# === Project Loading ===
def load_all_projects():
    """Load all org+project pairs from DB config or projectMapping.json."""
    if _DB_PROJECTS is not None:
        log.info(f"  Using {len(_DB_PROJECTS)} projects from scheduler DB config")
        return _DB_PROJECTS

    with open(MAPPING_FILE, "r") as f:
        mapping = json.load(f)

    projects = []
    seen = set()

    for project_name, config in mapping.items():
        snyk_entries = config.get("snyk")
        if not snyk_entries or not isinstance(snyk_entries, list):
            continue

        for entry in snyk_entries:
            org_id = entry.get("orgID", "")
            project_ids_str = entry.get("projectID", "")

            if not org_id or not project_ids_str or project_ids_str == "schl-pmdm":
                continue

            for pid in project_ids_str.split(","):
                pid = pid.strip()
                if pid and (org_id, pid) not in seen:
                    seen.add((org_id, pid))
                    projects.append((project_name, org_id, pid))

    return projects


# === Snyk API Functions ===
def fetch_issues(org_id, project_id, status):
    """Fetch all issues with given status for a project (paginated)."""
    all_issues = []
    base_url = f"https://api.snyk.io/rest/orgs/{org_id}/issues"
    params = {
        "version": SNYK_API_VERSION,
        "scan_item.id": project_id,
        "scan_item.type": "project",
        "status": status,
        "limit": 100
    }

    url = base_url
    page = 1
    retries = 0

    while True:
        try:
            resp = requests.get(url, headers=HEADERS, params=params if page == 1 else None, timeout=30)
        except (requests.exceptions.Timeout, requests.exceptions.ConnectionError, requests.exceptions.RequestException) as e:
            retries += 1
            if retries > 3:
                log.warning(f"Request failed after 3 retries for {project_id[:12]}: {e}")
                break
            log.info(f"Request error (retry {retries}/3): {e}")
            time.sleep(2 * retries)
            continue

        if resp.status_code == 429:
            retry_after = int(resp.headers.get("Retry-After", 5))
            log.info(f"Rate limited, waiting {retry_after}s...")
            time.sleep(retry_after)
            continue

        if resp.status_code != 200:
            if resp.status_code != 404:
                log.warning(f"API error {resp.status_code} for {project_id[:12]}: {resp.text[:200]}")
            break

        data = resp.json()
        issues = data.get("data", [])
        all_issues.extend(issues)

        next_link = data.get("links", {}).get("next")
        if next_link:
            url = f"https://api.snyk.io{next_link}" if next_link.startswith("/") else next_link
            params = None
            page += 1
        else:
            break

    return all_issues


def get_fix_versions_from_package_api(org_id, package_name, package_version):
    """Get fix versions from the package endpoint (with global cache)."""
    if not package_name or not package_version:
        return []

    cache_key = (package_name, package_version)
    with _fix_cache_lock:
        if cache_key in _fix_version_cache:
            return _fix_version_cache[cache_key]

    result = _fetch_fix_versions_uncached(org_id, package_name, package_version)

    with _fix_cache_lock:
        _fix_version_cache[cache_key] = result

    return result


def _fetch_fix_versions_uncached(org_id, package_name, package_version):
    """Fetch fix versions from Snyk package API (no caching)."""
    parts = package_name.split(":")
    if len(parts) == 2:
        purl = f"pkg:maven/{parts[0]}/{parts[1]}@{package_version}"
    elif "/" in package_name:
        purl = f"pkg:npm/{package_name}@{package_version}"
    else:
        purl = f"pkg:npm/{package_name}@{package_version}"

    encoded = urllib.parse.quote(purl, safe='')

    for attempt in range(3):
        try:
            resp = requests.get(
                f"https://api.snyk.io/rest/orgs/{org_id}/packages/{encoded}/issues",
                headers=HEADERS,
                params={"version": SNYK_API_VERSION},
                timeout=15
            )
        except (requests.exceptions.Timeout, requests.exceptions.ConnectionError, requests.exceptions.RequestException):
            return []

        if resp.status_code == 429:
            time.sleep(int(resp.headers.get("Retry-After", 3)))
            continue

        if resp.status_code != 200:
            return []

        data = resp.json()
        for pkg_issue in data.get("data", []):
            attrs = pkg_issue.get("attributes", {})
            for coord in attrs.get("coordinates", []):
                for remedy in coord.get("remedies", []):
                    details = remedy.get("details", {})
                    upgrade = details.get("upgrade_package", "")
                    if upgrade:
                        return [v.strip() for v in upgrade.split(",") if v.strip()]
        return []

    return []


# === Issue Parsing ===
def parse_issue(issue):
    """Parse a Snyk API issue into a dict with all DB fields."""
    attrs = issue.get("attributes", {})
    issue_id = issue.get("id", "")

    title = attrs.get("title", "")
    severity = (attrs.get("effective_severity_level") or "").upper()
    created_at_str = attrs.get("created_at", "")
    updated_at_str = ""

    coordinates = attrs.get("coordinates", [])
    package_name = ""
    package_version = ""
    is_fixable = False
    is_patchable = False

    for coord in coordinates:
        for rep in coord.get("representations", []):
            dep = rep.get("dependency", {})
            if dep.get("package_name"):
                package_name = dep["package_name"]
            if dep.get("package_version"):
                package_version = dep["package_version"]

        if coord.get("is_fixable_manually") or coord.get("is_fixable_snyk") or coord.get("is_fixable_upstream"):
            is_fixable = True
        if coord.get("is_patchable"):
            is_patchable = True

        coord_updated = coord.get("updated_at", "")
        if coord_updated:
            updated_at_str = coord_updated

    # CVE IDs from problems
    problems = attrs.get("problems", [])
    cve_ids = [p["id"] for p in problems if p.get("id", "").startswith("CVE-")]

    # CWE IDs from classes (NOT problems)
    classes = attrs.get("classes", [])
    cwe_ids = [c["id"] for c in classes if c.get("type") == "weakness" and c.get("id", "").startswith("CWE-")]

    # CVSS Score - Snyk CVSSv4 preferred
    cvss_score = None
    for sev in attrs.get("severities", []):
        if sev.get("source") == "Snyk" and sev.get("version") == "4.0":
            try:
                cvss_score = float(sev.get("score", 0))
            except (ValueError, TypeError):
                pass
            break
    if cvss_score is None:
        for sev in attrs.get("severities", []):
            if sev.get("source") == "Snyk":
                try:
                    cvss_score = float(sev.get("score", 0))
                except (ValueError, TypeError):
                    pass
                break

    # Exploit maturity
    exploit_maturity = "no-known-exploit"
    if attrs.get("exploit"):
        exploit_maturity = attrs.get("exploit", "no-known-exploit")

    # Parse dates
    first_discovered_at = None
    if created_at_str:
        try:
            first_discovered_at = datetime.fromisoformat(created_at_str.replace("Z", "+00:00"))
        except (ValueError, TypeError):
            pass

    last_seen_at = None
    if updated_at_str:
        try:
            last_seen_at = datetime.fromisoformat(updated_at_str.replace("Z", "+00:00"))
        except (ValueError, TypeError):
            pass

    status = attrs.get("status", "open").upper()

    return {
        "issue_id": issue_id,
        "title": title,
        "severity": severity,
        "exploit_maturity": exploit_maturity,
        "cvss_score": cvss_score,
        "cve_ids": cve_ids,
        "cwe_ids": cwe_ids,
        "package_name": package_name,
        "package_version": package_version,
        "is_fixable": is_fixable,
        "is_patchable": is_patchable,
        "fixed_in_versions": [],
        "first_discovered_at": first_discovered_at,
        "last_seen_at": last_seen_at,
        "status": status,
    }


def should_include_issue(parsed_issue):
    """Check if issue should be included based on cutoff date."""
    if not parsed_issue["first_discovered_at"]:
        return True  # Include if no date (safer)

    discovered_date = parsed_issue["first_discovered_at"].date()

    # Include if discovered on or after cutoff
    if discovered_date >= CUTOFF_DATE:
        return True

    # Include if discovered before cutoff but still OPEN (was open on cutoff date)
    if parsed_issue["status"] == "OPEN":
        return True

    # Include resolved issues if they were resolved after cutoff (were open on cutoff)
    if parsed_issue["last_seen_at"]:
        resolved_date = parsed_issue["last_seen_at"].date()
        if resolved_date >= CUTOFF_DATE:
            return True

    return False


# === Backfill Mode ===
def run_backfill(skip_db_log=False):
    """Delete existing data, create index, and insert all issues."""
    log.info("=" * 70)
    log.info("SNYK BACKFILL MODE - Starting fresh")
    log.info("=" * 70)

    projects = load_all_projects()
    log.info(f"Loaded {len(projects)} project IDs")

    conn = psycopg2.connect(**DB_CONFIG)
    cur = conn.cursor()

    # Step 1: Delete existing SNYK rows
    log.info("Step 1: Deleting existing SNYK rows...")
    cur.execute("SELECT COUNT(*) FROM code_vulnerabilities WHERE source = 'SNYK'")
    existing_count = cur.fetchone()[0]
    log.info(f"  Existing SNYK rows: {existing_count}")

    cur.execute("DELETE FROM code_vulnerabilities WHERE source = 'SNYK'")
    conn.commit()
    log.info(f"  Deleted {existing_count} rows")
    cur.close()

    # Step 2: Fetch all API data in parallel
    log.info(f"Step 2: Fetching API data for {len(projects)} projects ({PARALLEL_WORKERS} parallel workers)...")
    start_time = time.time()
    api_data = {}
    failed = []

    def _fetch_backfill_data(org_id, pid):
        open_issues = fetch_issues(org_id, pid, "open")
        resolved_issues = fetch_issues(org_id, pid, "resolved")
        return open_issues, resolved_issues

    with ThreadPoolExecutor(max_workers=PARALLEL_WORKERS) as executor:
        future_to_project = {}
        for pname, org_id, pid in projects:
            f = executor.submit(_fetch_backfill_data, org_id, pid)
            future_to_project[f] = (pname, org_id, pid)

        done = 0
        for future in as_completed(future_to_project):
            pname, org_id, pid = future_to_project[future]
            done += 1
            try:
                open_issues, resolved_issues = future.result()
                api_data[(org_id, pid)] = (open_issues, resolved_issues)
                if done % 50 == 0 or done == len(projects):
                    elapsed = time.time() - start_time
                    rate = done / elapsed * 60 if elapsed > 0 else 0
                    log.info(f"  Fetched {done}/{len(projects)} projects @ {rate:.1f}/min")
            except Exception as e:
                log.error(f"  Fetch failed for {pname} ({pid[:12]}): {e}")
                failed.append((pname, org_id, pid, str(e)))

    fetch_elapsed = time.time() - start_time
    log.info(f"  API fetch complete in {fetch_elapsed:.1f}s: {len(api_data)} succeeded, {len(failed)} failed")

    # Step 3: Process and insert into DB (sequential)
    log.info(f"Step 3: Processing and inserting into DB...")
    total_inserted = 0
    total_issues = 0

    for idx, (pname, org_id, pid) in enumerate(projects):
        if (org_id, pid) not in api_data:
            continue

        open_issues, resolved_issues = api_data[(org_id, pid)]
        project_num = idx + 1

        try:
            inserted, issues_count = backfill_project(org_id, pid, conn, open_issues, resolved_issues)
            total_inserted += inserted
            total_issues += issues_count
            if inserted > 0:
                log.info(f"  [{project_num}/{len(projects)}] {pname}: {issues_count} issues, {inserted} rows inserted")
        except Exception as e:
            log.error(f"  [{project_num}/{len(projects)}] {pname}: FAILED - {e}")
            failed.append((pname, org_id, pid, str(e)))
            try:
                conn.close()
            except Exception:
                pass
            conn = psycopg2.connect(**DB_CONFIG)

    elapsed = time.time() - start_time
    log.info("=" * 70)
    log.info("BACKFILL COMPLETE")
    log.info(f"  Time: {elapsed / 60:.1f} minutes")
    log.info(f"  Projects: {len(projects)}, Failed: {len(failed)}")
    log.info(f"  Total issues: {total_issues}, Rows inserted: {total_inserted}")
    log.info("=" * 70)

    if failed:
        log.warning("Failed projects:")
        for pname, org_id, pid, err in failed:
            log.warning(f"  {pname} ({pid[:12]}): {err}")

    # Verification
    verify_db(conn)

    # Log run to scheduler (skip when called from executor — it logs its own)
    if not skip_db_log:
        log_job_run('snyk', 'success', start_time,
                    records_imported=total_inserted,
                    records_errored=len(failed),
                    run_metadata={'mode': 'backfill', 'total_issues': total_issues},
                    conn=conn)

    conn.close()

    return {
        'records_imported': total_inserted,
        'records_errored': len(failed),
        'metadata': {'mode': 'backfill', 'total_issues': total_issues},
    }


def backfill_project(org_id, project_id, conn, open_issues=None, resolved_issues=None):
    """Backfill a single project: fetch all issues, insert into DB."""
    app_identifier = f"organization:{org_id}:project:{project_id}"
    now = datetime.now(tz=None)

    # Fetch open + resolved issues (if not pre-fetched)
    if open_issues is None:
        open_issues = fetch_issues(org_id, project_id, "open")
    if resolved_issues is None:
        resolved_issues = fetch_issues(org_id, project_id, "resolved")

    all_raw = open_issues + resolved_issues
    if not all_raw:
        return 0, 0

    # Parse, filter, and deduplicate by issue_id
    all_parsed = []
    seen_ids = set()
    for issue in all_raw:
        parsed = parse_issue(issue)
        if parsed["issue_id"] in seen_ids:
            continue
        seen_ids.add(parsed["issue_id"])
        if should_include_issue(parsed):
            all_parsed.append(parsed)

    if not all_parsed:
        return 0, len(all_raw)

    # Get fix versions (deduplicated by package, parallel fetch with global cache)
    unique_pkgs = {}
    for issue in all_parsed:
        pkg_key = (issue["package_name"], issue["package_version"])
        if pkg_key not in unique_pkgs and issue["package_name"]:
            unique_pkgs[pkg_key] = True

    package_fixes = {}
    with ThreadPoolExecutor(max_workers=PARALLEL_WORKERS) as fix_executor:
        future_to_pkg = {
            fix_executor.submit(get_fix_versions_from_package_api, org_id, pkg[0], pkg[1]): pkg
            for pkg in unique_pkgs
        }
        for future in as_completed(future_to_pkg):
            pkg_key = future_to_pkg[future]
            try:
                package_fixes[pkg_key] = future.result()
            except Exception:
                package_fixes[pkg_key] = []

    for issue in all_parsed:
        pkg_key = (issue["package_name"], issue["package_version"])
        issue["fixed_in_versions"] = package_fixes.get(pkg_key, [])
        # If fix versions exist, mark as fixable (even if Snyk can't auto-remediate)
        if issue["fixed_in_versions"] and not issue["is_fixable"]:
            issue["is_fixable"] = True

    # Check existing rows for this project to prevent duplicates on re-run
    cur = conn.cursor()
    cur.execute("""
        SELECT source_identifier
        FROM code_vulnerabilities
        WHERE source = 'SNYK' AND app_identifier = %s AND deleted_at IS NULL
    """, (app_identifier,))
    existing_src_ids = {row[0] for row in cur.fetchall()}
    cur.close()

    # Build rows (skip any that already exist in DB)
    rows = []
    skipped = 0
    for issue in all_parsed:
        source_identifier = f"organization:{org_id}:issue:{issue['issue_id']}"

        # Skip if already exists in DB (prevents duplicates on re-run)
        if source_identifier in existing_src_ids:
            skipped += 1
            continue

        # For OPEN issues: status=OPEN
        # For RESOLVED issues: status=CLOSED, updated_at=resolution date
        status = "OPEN" if issue["status"] == "OPEN" else "CLOSED"
        updated_at = issue["last_seen_at"] if status == "CLOSED" and issue["last_seen_at"] else now

        rows.append((
            str(uuid.uuid4()),          # id
            now,                         # created_at
            updated_at,                  # updated_at
            None,                        # deleted_at
            None,                        # archived_at
            'SNYK',                      # source
            source_identifier,           # source_identifier
            app_identifier,              # app_identifier
            issue['title'],              # title
            None,                        # description
            issue['severity'],           # severity
            issue['exploit_maturity'],   # exploit_maturity
            issue['cvss_score'],         # cvss_score
            issue['cve_ids'],            # cve_ids
            issue['cwe_ids'],            # cwe_ids
            issue['package_name'],       # package_name
            issue['package_version'],    # package_version
            None,                        # file_path
            None,                        # line_number
            status,                      # status
            issue['is_patchable'],       # is_patchable
            issue['is_fixable'],         # is_fixable
            issue['fixed_in_versions'],  # fixed_in_versions
            issue['first_discovered_at'],# first_discovered_at
            issue['last_seen_at'],       # last_seen_at
            json.dumps({}),              # metadata
        ))

    if skipped > 0:
        log.info(f"    Skipped {skipped} existing rows (dedup)")

    if not rows:
        return 0, len(all_raw)

    INSERT_SQL = """
        INSERT INTO code_vulnerabilities (
            id, created_at, updated_at, deleted_at, archived_at,
            source, source_identifier, app_identifier,
            title, description, severity, exploit_maturity, cvss_score,
            cve_ids, cwe_ids, package_name, package_version,
            file_path, line_number, status, is_patchable, is_fixable,
            fixed_in_versions, first_discovered_at, last_seen_at, metadata
        ) VALUES %s
        -- dedup handled in code (no DB index)
    """

    cur = conn.cursor()
    BATCH_SIZE = 500
    total_inserted = 0

    for i in range(0, len(rows), BATCH_SIZE):
        batch = rows[i:i + BATCH_SIZE]
        try:
            execute_values(cur, INSERT_SQL, batch, template="""(
                %s::uuid, %s, %s, %s, %s,
                %s, %s, %s,
                %s, %s, %s, %s, %s,
                %s, %s, %s, %s,
                %s, %s, %s, %s, %s,
                %s, %s, %s, %s::jsonb
            )""")
            total_inserted += len(batch)
        except Exception as e:
            log.error(f"Batch insert error: {e}")
            conn.rollback()
            cur.close()
            return 0, len(all_raw)

    conn.commit()
    cur.close()
    return total_inserted, len(all_raw)


# === Daily Sync Mode ===
def run_daily_sync(skip_db_log=False):
    """Daily sync: detect new/resolved/reopened issues and update DB."""
    log.info("=" * 70)
    log.info("SNYK DAILY SYNC - %s", date.today().isoformat())
    log.info("=" * 70)

    projects = load_all_projects()
    log.info(f"Loaded {len(projects)} project IDs")

    conn = psycopg2.connect(**DB_CONFIG)
    start_time = time.time()

    # Cleanup: close orphaned rows for project IDs no longer in projectMapping.json
    valid_app_ids = set()
    for pname, org_id, pid in projects:
        valid_app_ids.add(f"organization:{org_id}:project:{pid}")

    cur = conn.cursor()
    cur.execute("""
        SELECT DISTINCT app_identifier
        FROM code_vulnerabilities
        WHERE source = 'SNYK' AND status = 'OPEN' AND deleted_at IS NULL
    """)
    db_app_ids = {row[0] for row in cur.fetchall()}
    orphaned = db_app_ids - valid_app_ids

    if orphaned:
        log.info(f"Closing {len(orphaned)} orphaned project(s) not in projectMapping.json...")
        for orphan_app_id in orphaned:
            cur.execute("""
                UPDATE code_vulnerabilities
                SET status = 'CLOSED', updated_at = %s
                WHERE source = 'SNYK' AND app_identifier = %s AND status = 'OPEN' AND deleted_at IS NULL
            """, (datetime.now(tz=None), orphan_app_id))
            log.info(f"  Closed orphaned rows for: {orphan_app_id}")
        conn.commit()
    cur.close()

    # Phase 1: Fetch all API data in parallel
    log.info(f"Fetching API data for {len(projects)} projects ({PARALLEL_WORKERS} parallel workers)...")
    api_data = {}
    failed = []

    with ThreadPoolExecutor(max_workers=PARALLEL_WORKERS) as executor:
        future_to_project = {}
        for pname, org_id, pid in projects:
            f = executor.submit(fetch_issues, org_id, pid, "open")
            future_to_project[f] = (pname, org_id, pid)

        done = 0
        for future in as_completed(future_to_project):
            pname, org_id, pid = future_to_project[future]
            done += 1
            try:
                raw_issues = future.result()
                api_data[(org_id, pid)] = raw_issues
                if done % 50 == 0 or done == len(projects):
                    elapsed = time.time() - start_time
                    rate = done / elapsed * 60 if elapsed > 0 else 0
                    log.info(f"  Fetched {done}/{len(projects)} projects @ {rate:.1f}/min")
            except Exception as e:
                log.error(f"  Fetch failed for {pname} ({pid[:12]}): {e}")
                failed.append((pname, org_id, pid, str(e)))

    fetch_elapsed = time.time() - start_time
    log.info(f"  API fetch complete in {fetch_elapsed:.1f}s: {len(api_data)} succeeded, {len(failed)} failed")

    # Phase 2: Process DB updates sequentially
    total_new = 0
    total_closed = 0
    total_reopened = 0
    total_updated = 0

    for idx, (pname, org_id, pid) in enumerate(projects):
        if (org_id, pid) not in api_data:
            continue

        project_num = idx + 1

        try:
            new, closed, reopened, updated = sync_project(org_id, pid, conn, api_open_raw=api_data[(org_id, pid)])
            total_new += new
            total_closed += closed
            total_reopened += reopened
            total_updated += updated

            if new or closed or reopened or updated:
                elapsed = time.time() - start_time
                rate = project_num / elapsed * 60 if elapsed > 0 else 0
                log.info(f"  [{project_num}/{len(projects)}] {pname}: +{new} new, -{closed} closed, ~{reopened} reopened, {updated} updated @ {rate:.1f}/min")
        except Exception as e:
            log.error(f"  [{project_num}/{len(projects)}] {pname}: FAILED - {e}")
            failed.append((pname, org_id, pid, str(e)))
            try:
                conn.close()
            except Exception:
                pass
            conn = psycopg2.connect(**DB_CONFIG)

    elapsed = time.time() - start_time
    log.info("=" * 70)
    log.info("DAILY SYNC COMPLETE")
    log.info(f"  Time: {elapsed / 60:.1f} minutes")
    log.info(f"  New: {total_new}, Closed: {total_closed}, Reopened: {total_reopened}, Updated: {total_updated}")
    log.info(f"  Failed: {len(failed)}")
    log.info("=" * 70)

    if failed:
        log.warning("Failed projects:")
        for pname, org_id, pid, err in failed:
            log.warning(f"  {pname} ({pid[:12]}): {err}")

    verify_db(conn)

    # Partial failures (<5% of projects) count as success
    fail_pct = (len(failed) / len(projects) * 100) if projects else 0
    if len(failed) == 0:
        run_status = 'success'
    elif fail_pct < 5:
        run_status = 'success'
        log.info(f"  Partial failure ({len(failed)}/{len(projects)} = {fail_pct:.1f}%) — marking as success")
    else:
        run_status = 'failed'
    if not skip_db_log:
        log_job_run('snyk', run_status, start_time,
                    records_imported=total_new,
                    records_updated=total_closed + total_reopened + total_updated,
                    records_errored=len(failed),
                    run_metadata={'mode': 'daily_sync', 'closed': total_closed,
                                  'reopened': total_reopened, 'field_updates': total_updated},
                    conn=conn)

    conn.close()

    return {
        'status': run_status,
        'records_imported': total_new,
        'records_updated': total_closed + total_reopened + total_updated,
        'records_errored': len(failed),
        'metadata': {'mode': 'daily_sync', 'closed': total_closed,
                     'reopened': total_reopened, 'field_updates': total_updated},
    }


def sync_project(org_id, project_id, conn, api_open_raw=None):
    """Sync a single project: compare API state vs DB and update."""
    app_identifier = f"organization:{org_id}:project:{project_id}"
    now = datetime.now(tz=None)

    # 1. Fetch current OPEN issues from API (if not pre-fetched)
    if api_open_raw is None:
        api_open_raw = fetch_issues(org_id, project_id, "open")
    api_open = {}
    for issue in api_open_raw:
        parsed = parse_issue(issue)
        api_open[parsed["issue_id"]] = parsed

    # 2. Get existing DB records for this project
    cur = conn.cursor()
    cur.execute("""
        SELECT id, source_identifier, status, severity, cvss_score,
               title, exploit_maturity, is_fixable, is_patchable,
               package_version, last_seen_at
        FROM code_vulnerabilities
        WHERE source = 'SNYK'
          AND app_identifier = %s
          AND deleted_at IS NULL
    """, (app_identifier,))

    db_rows = {}
    for row in cur.fetchall():
        issue_id = row[1].split(":issue:")[-1] if ":issue:" in row[1] else row[1]
        db_rows[issue_id] = {
            "db_id": row[0],
            "source_identifier": row[1],
            "status": row[2],
            "severity": row[3],
            "cvss_score": row[4],
            "title": row[5],
            "exploit_maturity": row[6],
            "is_fixable": row[7],
            "is_patchable": row[8],
            "package_version": row[9],
            "last_seen_at": row[10],
        }

    new_count = 0
    closed_count = 0
    reopened_count = 0
    updated_count = 0

    # 3. Find NEW issues (in API, not in DB) → INSERT
    new_issues = set(api_open.keys()) - set(db_rows.keys())
    if new_issues:
        # Get fix versions for new issues (parallel fetch with global cache)
        package_fixes = {}
        new_parsed = [api_open[iid] for iid in new_issues]

        unique_pkgs = {}
        for issue in new_parsed:
            pkg_key = (issue["package_name"], issue["package_version"])
            if pkg_key not in unique_pkgs and issue["package_name"]:
                unique_pkgs[pkg_key] = True

        with ThreadPoolExecutor(max_workers=PARALLEL_WORKERS) as fix_executor:
            future_to_pkg = {
                fix_executor.submit(get_fix_versions_from_package_api, org_id, pkg[0], pkg[1]): pkg
                for pkg in unique_pkgs
            }
            for future in as_completed(future_to_pkg):
                pkg_key = future_to_pkg[future]
                try:
                    package_fixes[pkg_key] = future.result()
                except Exception:
                    package_fixes[pkg_key] = []

        rows = []
        for issue in new_parsed:
            pkg_key = (issue["package_name"], issue["package_version"])
            issue["fixed_in_versions"] = package_fixes.get(pkg_key, [])
            # If fix versions exist, mark as fixable (even if Snyk can't auto-remediate)
            if issue["fixed_in_versions"] and not issue["is_fixable"]:
                issue["is_fixable"] = True

            source_identifier = f"organization:{org_id}:issue:{issue['issue_id']}"
            rows.append((
                str(uuid.uuid4()), now, now, None, None,
                'SNYK', source_identifier, app_identifier,
                issue['title'], None, issue['severity'],
                issue['exploit_maturity'], issue['cvss_score'],
                issue['cve_ids'], issue['cwe_ids'],
                issue['package_name'], issue['package_version'],
                None, None, 'OPEN',
                issue['is_patchable'], issue['is_fixable'],
                issue['fixed_in_versions'],
                issue['first_discovered_at'], issue['last_seen_at'],
                json.dumps({}),
            ))

        if rows:
            INSERT_SQL = """
                INSERT INTO code_vulnerabilities (
                    id, created_at, updated_at, deleted_at, archived_at,
                    source, source_identifier, app_identifier,
                    title, description, severity, exploit_maturity, cvss_score,
                    cve_ids, cwe_ids, package_name, package_version,
                    file_path, line_number, status, is_patchable, is_fixable,
                    fixed_in_versions, first_discovered_at, last_seen_at, metadata
                ) VALUES %s
                ON CONFLICT (source, source_identifier, app_identifier)
                WHERE source = 'SNYK' AND deleted_at IS NULL
                DO NOTHING
            """
            execute_values(cur, INSERT_SQL, rows, template="""(
                %s::uuid, %s, %s, %s, %s,
                %s, %s, %s,
                %s, %s, %s, %s, %s,
                %s, %s, %s, %s,
                %s, %s, %s, %s, %s,
                %s, %s, %s, %s::jsonb
            )""")
            new_count = len(rows)

    # 4. Find RESOLVED issues (in DB as OPEN, not in API) → UPDATE to CLOSED
    for issue_id, db_info in db_rows.items():
        if db_info["status"] == "OPEN" and issue_id not in api_open:
            cur.execute("""
                UPDATE code_vulnerabilities
                SET status = 'CLOSED', updated_at = %s, last_seen_at = %s
                WHERE id = %s
            """, (now, now, db_info["db_id"]))
            closed_count += 1

    # 5. Find REOPENED issues (in DB as CLOSED, back in API) → UPDATE to OPEN
    for issue_id in api_open:
        if issue_id in db_rows and db_rows[issue_id]["status"] == "CLOSED":
            parsed = api_open[issue_id]
            cur.execute("""
                UPDATE code_vulnerabilities
                SET status = 'OPEN', updated_at = %s, last_seen_at = %s,
                    severity = %s, cvss_score = %s, exploit_maturity = %s,
                    is_fixable = %s, is_patchable = %s
                WHERE id = %s
            """, (now, parsed["last_seen_at"], parsed["severity"],
                  parsed["cvss_score"], parsed["exploit_maturity"],
                  parsed["is_fixable"], parsed["is_patchable"],
                  db_rows[issue_id]["db_id"]))
            reopened_count += 1

    # 6. Check for field changes on existing OPEN issues
    for issue_id in api_open:
        if issue_id in db_rows and db_rows[issue_id]["status"] == "OPEN":
            parsed = api_open[issue_id]
            db_info = db_rows[issue_id]

            changes = []
            if parsed["severity"] != (db_info["severity"] or ""):
                changes.append("severity")
            db_cvss = float(db_info["cvss_score"]) if db_info["cvss_score"] is not None else None
            if parsed["cvss_score"] != db_cvss:
                changes.append("cvss_score")
            if parsed["title"] != (db_info["title"] or ""):
                changes.append("title")
            if parsed["exploit_maturity"] != (db_info["exploit_maturity"] or "no-known-exploit"):
                changes.append("exploit_maturity")
            if parsed["is_fixable"] != db_info["is_fixable"]:
                changes.append("is_fixable")
            if parsed["is_patchable"] != db_info["is_patchable"]:
                changes.append("is_patchable")
            if parsed["package_version"] != (db_info["package_version"] or ""):
                changes.append("package_version")

            if changes:
                cur.execute("""
                    UPDATE code_vulnerabilities
                    SET updated_at = %s, last_seen_at = %s,
                        severity = %s, cvss_score = %s, title = %s,
                        exploit_maturity = %s, is_fixable = %s, is_patchable = %s,
                        package_version = %s
                    WHERE id = %s
                """, (now, parsed["last_seen_at"],
                      parsed["severity"], parsed["cvss_score"], parsed["title"],
                      parsed["exploit_maturity"], parsed["is_fixable"], parsed["is_patchable"],
                      parsed["package_version"],
                      db_info["db_id"]))
                updated_count += 1

    conn.commit()
    cur.close()
    return new_count, closed_count, reopened_count, updated_count


# === Verification ===
def verify_db(conn):
    """Print DB summary for verification."""
    cur = conn.cursor()

    cur.execute("""
        SELECT
            COUNT(*) AS total,
            COUNT(*) FILTER (WHERE status = 'OPEN') AS open_count,
            COUNT(*) FILTER (WHERE status = 'CLOSED') AS closed_count,
            COUNT(DISTINCT app_identifier) AS unique_projects
        FROM code_vulnerabilities
        WHERE source = 'SNYK' AND deleted_at IS NULL
    """)
    r = cur.fetchone()
    log.info(f"\n--- DB Summary ---")
    log.info(f"  Total rows: {r[0]}")
    log.info(f"  OPEN: {r[1]}, CLOSED: {r[2]}")
    log.info(f"  Unique projects: {r[3]}")

    # Severity breakdown for OPEN
    cur.execute("""
        SELECT
            COUNT(*) FILTER (WHERE UPPER(severity) = 'CRITICAL') AS critical,
            COUNT(*) FILTER (WHERE UPPER(severity) = 'HIGH') AS high,
            COUNT(*) FILTER (WHERE UPPER(severity) = 'MEDIUM') AS medium,
            COUNT(*) FILTER (WHERE UPPER(severity) = 'LOW') AS low,
            COUNT(*) AS total
        FROM code_vulnerabilities
        WHERE source = 'SNYK' AND status = 'OPEN' AND deleted_at IS NULL
    """)
    r = cur.fetchone()
    log.info(f"  Open breakdown: CRIT={r[0]} HIGH={r[1]} MED={r[2]} LOW={r[3]} TOTAL={r[4]}")

    cur.close()


# === Run Logging (Scheduler Integration) ===
def log_job_run(tool_key, status, started_at, records_imported=0, records_updated=0,
                records_skipped=0, records_errored=0, error_message=None,
                trigger_type='scheduled', run_metadata=None, conn=None):
    """Log a completed job run to import_job_runs table.
    Gracefully handles cases where the scheduler tables don't exist yet.
    """
    close_conn = False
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
              datetime.fromtimestamp(started_at),
              records_imported, records_updated, records_skipped, records_errored,
              CUTOFF_DATE, date.today(),
              error_message, json.dumps(run_metadata or {})))
        conn.commit()
        cur.close()
        log.info(f"  Run logged to import_job_runs: status={status}, imported={records_imported}, updated={records_updated}")
    except Exception as e:
        log.info(f"  Skipped import_job_runs logging (scheduler tables may not exist yet): {e}")
        try:
            conn.rollback()
        except Exception:
            pass
    finally:
        if close_conn and conn:
            try:
                conn.close()
            except Exception:
                pass


# === Main ===
def main():
    global CUTOFF_DATE, _DB_PROJECTS

    parser = argparse.ArgumentParser(description="Snyk Daily Sync Job")
    parser.add_argument("--backfill", action="store_true",
                        help="Run in backfill mode: delete existing data and insert all issues")
    parser.add_argument("--start-date", type=str, default=None,
                        help="Override cutoff start date (YYYY-MM-DD). Default: 2025-10-01")
    parser.add_argument("--end-date", type=str, default=None,
                        help="End date for reference (YYYY-MM-DD). Logged to import_job_runs. Default: today")
    args = parser.parse_args()

    # --- Load config: DB first, then JSON file, then file defaults ---
    db_config = load_config_from_db('snyk')
    config_source = None
    if db_config:
        config_source = "DB"
        log.info("Loaded configuration from scheduler DB (import_job_configs)")
    else:
        db_config = load_config_from_json('snyk')
        if db_config:
            config_source = "JSON"
            log.info("Loaded configuration from scheduler_config.json")

    if db_config:

        # Check if job is enabled in scheduler
        if not db_config['enabled']:
            log.info("Job is DISABLED in scheduler config. Exiting.")
            sys.exit(0)

        # Override cutoff date from config (CLI --start-date takes priority)
        if not args.start_date and db_config.get('historical') and db_config.get('date_start'):
            CUTOFF_DATE = db_config['date_start']
            log.info(f"  Cutoff date from {config_source} config: {CUTOFF_DATE}")

        # Override projects from config (if populated)
        if db_config.get('projects'):
            parsed = parse_db_projects(db_config['projects'])
            if parsed:
                _DB_PROJECTS = parsed
                log.info(f"  Projects from {config_source} config: {len(_DB_PROJECTS)}")
            else:
                log.info("  Projects list empty after parsing, falling back to projectMapping.json")
    else:
        log.info("No scheduler config found (DB or JSON), using file-based defaults")

    # CLI --start-date always takes highest priority
    if args.start_date:
        try:
            CUTOFF_DATE = date.fromisoformat(args.start_date)
            log.info(f"Cutoff date overridden via CLI: {CUTOFF_DATE}")
        except ValueError:
            log.error(f"Invalid --start-date format: {args.start_date}. Use YYYY-MM-DD.")
            sys.exit(1)

    try:
        if args.backfill:
            run_backfill()
        else:
            run_daily_sync()
        log.info("Job completed successfully.")
        sys.exit(0)
    except FileNotFoundError as e:
        log.error(f"File not found: {e}")
        sys.exit(1)
    except psycopg2.OperationalError as e:
        log.error(f"Database connection failed: {e}")
        sys.exit(1)
    except Exception as e:
        log.error(f"Unexpected error: {e}", exc_info=True)
        sys.exit(1)


if __name__ == "__main__":
    main()
