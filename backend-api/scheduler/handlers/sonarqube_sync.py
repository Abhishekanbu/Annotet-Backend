#!/usr/bin/env python3
"""
SonarQube Daily Sync Job
- Backfill mode (--backfill): Delete existing SONARQUBE rows, insert VULNERABILITY-only issues
- Daily sync mode (default): Detect new/resolved/reopened vulnerabilities and update DB

Only fetches type=VULNERABILITY (not CODE_SMELL or BUG).
One row per vulnerability per project. Status tracked as OPEN/CLOSED.
"""

import requests
import json
import uuid
import psycopg2
import time
import sys
import os
import argparse
import logging
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, date
from requests.auth import HTTPBasicAuth
from psycopg2.extras import execute_values

# === Configuration (all from environment variables) ===
STS_API_KEY = os.environ.get("SONARQUBE_TOKEN", "")
SFCC_API_KEY = os.environ.get("SONARQUBE_TOKEN_SFCC", "")

STS_BASE_URL = os.environ.get("SONARQUBE_URL", "") + "/api" if os.environ.get("SONARQUBE_URL") else ""
SFCC_BASE_URL = os.environ.get("SONARQUBE_URL_SFCC", "") + "/api" if os.environ.get("SONARQUBE_URL_SFCC") else ""

# Instance IDs matching existing source_identifier format
STS_INSTANCE_ID = os.environ.get("SONARQUBE_STS_INSTANCE_ID", "")
SFCC_INSTANCE_ID = os.environ.get("SONARQUBE_SFCC_INSTANCE_ID", "")

DB_CONFIG = {
    "host": os.environ.get("DB_HOST", ""),
    "port": int(os.environ.get("DB_PORT", 5432)),
    "dbname": os.environ.get("DB_NAME", ""),
    "user": os.environ.get("DATA_DB_USER", ""),
    "password": os.environ.get("DATA_DB_PASSWORD", ""),
    "sslmode": "prefer" if os.environ.get("DB_SSL", "true").lower() == "false" else "require",
}

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
MAPPING_FILE = os.path.join(SCRIPT_DIR, "projectMapping.json")

# Default cutoff: only include issues discovered on or after this date (same as Snyk)
# Can be overridden via --start-date CLI argument
CUTOFF_DATE = date(2025, 10, 1)

# SFCC projects (use SFCC SonarQube instance)
SFCC_APP_NAMES = [
    "reading clubs online us",
    "reading clubs online ca",
    "aso_tcb",
    "stored value",
    "classroom magazines",
]

# SonarQube severity → DB severity mapping
SEVERITY_MAP = {
    "BLOCKER": "CRITICAL",
    "CRITICAL": "CRITICAL",
    "MAJOR": "HIGH",
    "MINOR": "MEDIUM",
    "INFO": "LOW",
}

# SonarQube status → DB status mapping
# OPEN, CONFIRMED, REOPENED = still active → OPEN
# RESOLVED, CLOSED = fixed → CLOSED
OPEN_STATUSES = {"OPEN", "CONFIRMED", "REOPENED"}
CLOSED_STATUSES = {"RESOLVED", "CLOSED"}

# Global: DB-provided projects override (set by load_config_from_db if available)
_DB_PROJECTS = None

# === Logging ===
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S"
)
log = logging.getLogger("sonar_sync")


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
        log.info(f"  DB config not available (using file defaults): {e}")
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
    Expected format: ["project_key", ...] or ["SFCC:project_key", ...]
    Projects prefixed with "SFCC:" use the SFCC instance, all others use STS.
    Returns list of (app_name, project_key, is_sfcc) tuples.
    """
    projects = []
    seen = set()
    for entry in projects_array:
        entry = entry.strip()
        if not entry:
            continue

        if entry.upper().startswith("SFCC:"):
            project_key = entry[5:].strip()
            is_sfcc = True
        elif entry.upper().startswith("STS:"):
            project_key = entry[4:].strip()
            is_sfcc = False
        else:
            project_key = entry
            is_sfcc = False

        if project_key and project_key not in seen:
            seen.add(project_key)
            projects.append((f"project-{len(projects)+1}", project_key, is_sfcc))
    return projects


# === Project Loading ===
def load_all_projects():
    """Load all SonarQube project keys from DB config or projectMapping.json.
    Returns list of (app_name, project_key, is_sfcc) tuples.
    """
    if _DB_PROJECTS is not None:
        log.info(f"  Using {len(_DB_PROJECTS)} projects from scheduler DB config")
        return _DB_PROJECTS

    with open(MAPPING_FILE, "r") as f:
        mapping = json.load(f)

    projects = []
    seen_keys = set()

    for app_name, config in mapping.items():
        sonar_str = config.get("sonarqube", "")
        if not sonar_str or not isinstance(sonar_str, str):
            continue

        is_sfcc = any(sp.lower() in app_name.lower() for sp in SFCC_APP_NAMES)
        keys = [k.strip() for k in sonar_str.split(",") if k.strip()]

        for key in keys:
            if key not in seen_keys:
                seen_keys.add(key)
                projects.append((app_name, key, is_sfcc))

    return projects


def get_api_config(is_sfcc):
    """Return (base_url, api_key, instance_id) for the given instance type."""
    if is_sfcc:
        return SFCC_BASE_URL, SFCC_API_KEY, SFCC_INSTANCE_ID
    return STS_BASE_URL, STS_API_KEY, STS_INSTANCE_ID


def group_and_batch_projects(projects, batch_size=15):
    """Group projects by instance (STS/SFCC), then split into batches.
    Returns list of batches, where each batch is a list of (app_name, project_key, is_sfcc) tuples.
    """
    sts_projects = [(app, key, False) for app, key, is_sfcc in projects if not is_sfcc]
    sfcc_projects = [(app, key, True) for app, key, is_sfcc in projects if is_sfcc]

    batches = []
    for group in [sts_projects, sfcc_projects]:
        for i in range(0, len(group), batch_size):
            batches.append(group[i:i + batch_size])
    return batches


# === SonarQube API Functions ===
def fetch_issues(project_key, is_sfcc, statuses=None):
    """Fetch all VULNERABILITY issues for a project (paginated).
    statuses: comma-separated SonarQube statuses, or None for all.
    """
    base_url, api_key, _ = get_api_config(is_sfcc)
    url = f"{base_url}/issues/search"

    all_issues = []
    page = 1
    page_size = 500
    total = None
    retries = 0

    while True:
        params = {
            "componentKeys": project_key,
            "types": "VULNERABILITY",
            "ps": page_size,
            "p": page,
            "s": "CREATION_DATE",
            "asc": "false",
        }
        if statuses:
            params["statuses"] = statuses

        try:
            resp = requests.get(
                url, params=params,
                auth=HTTPBasicAuth(api_key, ""),
                timeout=30
            )
        except (requests.exceptions.Timeout, requests.exceptions.ConnectionError,
                requests.exceptions.RequestException) as e:
            retries += 1
            if retries > 3:
                log.warning(f"Request failed after 3 retries for {project_key}: {e}")
                break
            log.info(f"Request error (retry {retries}/3): {e}")
            time.sleep(2 * retries)
            continue

        if resp.status_code == 429:
            retry_after = int(resp.headers.get("Retry-After", 5))
            log.info(f"Rate limited, waiting {retry_after}s...")
            time.sleep(retry_after)
            continue

        if resp.status_code == 401:
            log.warning(f"Auth failed for {project_key} ({'SFCC' if is_sfcc else 'STS'})")
            break

        if resp.status_code != 200:
            if resp.status_code != 404:
                log.warning(f"API error {resp.status_code} for {project_key}: {resp.text[:200]}")
            break

        data = resp.json()

        if total is None:
            total = (data.get("paging") or {}).get("total", 0)

        issues = data.get("issues", [])
        all_issues.extend(issues)

        if len(issues) < page_size or len(all_issues) >= total:
            break

        page += 1
        retries = 0

    return all_issues


def fetch_issues_batch(project_keys, is_sfcc, statuses=None):
    """Fetch VULNERABILITY issues for multiple projects in one API call.
    Returns dict: {project_key: [raw_issues]} grouped by project.
    Raises RuntimeError if API returns no data (possible batch rejection).
    """
    combined_keys = ",".join(project_keys)
    all_issues = fetch_issues(combined_keys, is_sfcc, statuses)

    # Safety check: if API returned 0 issues for a multi-project batch,
    # verify by doing a quick count check on the first project.
    # This catches silent API failures (e.g., 400 for too many keys).
    if len(all_issues) == 0 and len(project_keys) > 1:
        test_count = fetch_vulnerability_count(project_keys[0], is_sfcc)
        if test_count > 0:
            raise RuntimeError(
                f"Batch fetch returned 0 issues but project {project_keys[0]} has {test_count} vulns. "
                f"Batch may have been rejected by API. Falling back to individual fetches."
            )

    # Group results by project key (each issue has a "project" field)
    grouped = {pk: [] for pk in project_keys}
    for issue in all_issues:
        pk = issue.get("project", "")
        if pk in grouped:
            grouped[pk].append(issue)
    return grouped


def fetch_vulnerability_count(project_key, is_sfcc):
    """Quick count of VULNERABILITY issues from API (no pagination needed)."""
    base_url, api_key, _ = get_api_config(is_sfcc)
    url = f"{base_url}/issues/search"

    try:
        resp = requests.get(
            url,
            params={"componentKeys": project_key, "types": "VULNERABILITY", "ps": 1, "p": 1},
            auth=HTTPBasicAuth(api_key, ""),
            timeout=15
        )
        if resp.status_code == 200:
            return resp.json().get("paging", {}).get("total", 0)
    except Exception:
        pass
    return -1


# === Issue Parsing ===
def parse_issue(issue, instance_id):
    """Parse a SonarQube issue into a dict with all DB fields."""
    issue_key = issue.get("key", "")
    project_key = issue.get("project", "")
    message = issue.get("message", "")
    raw_severity = issue.get("severity", "MAJOR").upper()
    raw_status = issue.get("status", "OPEN").upper()
    component = issue.get("component", "")
    line = issue.get("line")
    creation_date_str = issue.get("creationDate", "")
    update_date_str = issue.get("updateDate", "")
    close_date_str = issue.get("closeDate", "")
    tags = issue.get("tags", [])
    rule = issue.get("rule", "")

    # Severity mapping
    severity = SEVERITY_MAP.get(raw_severity, "MEDIUM")

    # Status mapping
    if raw_status in OPEN_STATUSES:
        status = "OPEN"
    elif raw_status in CLOSED_STATUSES:
        status = "CLOSED"
    else:
        status = "OPEN"

    # CWE IDs from tags (e.g., "cwe" tag or rule key like "java:S1234")
    cwe_ids = []
    for tag in tags:
        tag_upper = tag.upper()
        if tag_upper.startswith("CWE-"):
            cwe_ids.append(tag_upper)

    # Parse dates
    first_discovered_at = None
    if creation_date_str:
        try:
            first_discovered_at = datetime.fromisoformat(
                creation_date_str.replace("Z", "+00:00").replace("+0000", "+00:00")
            )
        except (ValueError, TypeError):
            pass

    last_seen_at = None
    if update_date_str:
        try:
            last_seen_at = datetime.fromisoformat(
                update_date_str.replace("Z", "+00:00").replace("+0000", "+00:00")
            )
        except (ValueError, TypeError):
            pass

    close_date = None
    if close_date_str:
        try:
            close_date = datetime.fromisoformat(
                close_date_str.replace("Z", "+00:00").replace("+0000", "+00:00")
            )
        except (ValueError, TypeError):
            pass

    # Source and app identifiers (match existing format)
    source_identifier = f"instance:{instance_id}:issue:{issue_key}"
    app_identifier = f"instance:{instance_id}:project:{project_key}"

    return {
        "issue_key": issue_key,
        "project_key": project_key,
        "source_identifier": source_identifier,
        "app_identifier": app_identifier,
        "title": message,
        "severity": severity,
        "status": status,
        "file_path": component,
        "line_number": line,
        "cwe_ids": cwe_ids,
        "first_discovered_at": first_discovered_at,
        "last_seen_at": last_seen_at,
        "close_date": close_date,
        "rule": rule,
    }


# === Cutoff Filter (same logic as Snyk) ===
def should_include_issue(parsed_issue):
    """Check if issue should be included based on cutoff date.
    Include if:
    - discovered on or after Oct 1, 2025
    - OR still OPEN (regardless of when discovered)
    - OR resolved AFTER Oct 1, 2025 (was open on cutoff date)
    """
    if not parsed_issue["first_discovered_at"]:
        return True  # Include if no date (safer)

    discovered_date = parsed_issue["first_discovered_at"].date()

    # Include if discovered on or after cutoff
    if discovered_date >= CUTOFF_DATE:
        return True

    # Include if still OPEN (was open before cutoff and still open)
    if parsed_issue["status"] == "OPEN":
        return True

    # Include resolved issues if they were resolved after cutoff
    close_dt = parsed_issue.get("close_date") or parsed_issue.get("last_seen_at")
    if close_dt:
        resolved_date = close_dt.date()
        if resolved_date >= CUTOFF_DATE:
            return True

    return False


# === Backfill Mode ===
def run_backfill(skip_db_log=False):
    """Delete existing SONARQUBE data, verify against API, insert VULNERABILITY-only."""
    log.info("=" * 70)
    log.info("SONARQUBE BACKFILL MODE - Starting fresh (VULNERABILITY only)")
    log.info("=" * 70)

    projects = load_all_projects()
    log.info(f"Loaded {len(projects)} SonarQube project keys")

    # Step 1: Fetch all VULNERABILITY issues from API
    log.info("Step 1: Fetching VULNERABILITY issues from SonarQube API...")
    start_time = time.time()

    all_rows = []
    project_counts = {}  # project_key → count (after cutoff filter)
    project_counts_prefilter = {}  # project_key → count (before cutoff filter)
    failed = []

    # Build lookup: project_key → (app_name, is_sfcc)
    project_lookup = {key: (app, is_sfcc) for app, key, is_sfcc in projects}

    # Batch projects by instance and fetch in parallel
    batches = group_and_batch_projects(projects, batch_size=15)
    log.info(f"  Fetching in {len(batches)} batches (batch_size=15) with 3 parallel workers...")

    # Worker function: fetch one batch and return grouped raw issues
    def fetch_batch_worker(batch):
        is_sfcc = batch[0][2]
        keys = [key for _, key, _ in batch]
        return fetch_issues_batch(keys, is_sfcc)

    # Fetch all batches in parallel
    batch_results = {}  # project_key → [raw_issues]
    with ThreadPoolExecutor(max_workers=3) as executor:
        future_to_batch = {executor.submit(fetch_batch_worker, batch): batch for batch in batches}
        for future in as_completed(future_to_batch):
            batch = future_to_batch[future]
            try:
                grouped = future.result()
                batch_results.update(grouped)
            except Exception as e:
                # Fallback: fetch each project in the failed batch individually
                for app_name, project_key, is_sfcc in batch:
                    try:
                        issues = fetch_issues(project_key, is_sfcc)
                        batch_results[project_key] = issues
                    except Exception as e2:
                        log.error(f"  {app_name} ({project_key}): FAILED - {e2}")
                        failed.append((app_name, project_key, str(e2)))

    # Process fetched results per project
    processed_count = 0
    for project_key, raw_issues in batch_results.items():
        app_name, is_sfcc = project_lookup.get(project_key, ("unknown", False))
        _, _, instance_id = get_api_config(is_sfcc)
        instance_type = "SFCC" if is_sfcc else "STS"
        processed_count += 1

        try:
            parsed_issues = []
            seen_keys = set()
            total_before_filter = 0
            for issue in raw_issues:
                parsed = parse_issue(issue, instance_id)
                if parsed["issue_key"] not in seen_keys:
                    seen_keys.add(parsed["issue_key"])
                    total_before_filter += 1
                    if should_include_issue(parsed):
                        parsed_issues.append(parsed)

            project_counts_prefilter[project_key] = total_before_filter
            project_counts[project_key] = len(parsed_issues)

            if parsed_issues:
                log.info(f"  [{processed_count}/{len(projects)}] {app_name} ({project_key}) [{instance_type}]: {len(parsed_issues)} vulns")
                all_rows.extend(parsed_issues)

        except Exception as e:
            log.error(f"  [{processed_count}/{len(projects)}] {app_name} ({project_key}): FAILED - {e}")
            failed.append((app_name, project_key, str(e)))

    fetch_elapsed = time.time() - start_time
    log.info(f"\nFetch complete: {len(all_rows)} total vulnerabilities in {fetch_elapsed / 60:.1f} min")
    log.info(f"Failed projects: {len(failed)}")

    # Step 2: Verification - compare pre-filter counts against API totals
    # (post-filter counts will be lower due to cutoff, that's expected)
    log.info("\nStep 2: Verifying pre-filter counts against API...")
    mismatch = False
    projects_with_vulns = {k: v for k, v in project_counts_prefilter.items() if v > 0}

    for project_key, fetched_count in projects_with_vulns.items():
        is_sfcc = False
        for _, pk, sfcc_flag in projects:
            if pk == project_key:
                is_sfcc = sfcc_flag
                break

        api_count = fetch_vulnerability_count(project_key, is_sfcc)
        if api_count >= 0 and api_count != fetched_count:
            log.error(f"  MISMATCH: {project_key} - fetched={fetched_count}, API total={api_count}")
            mismatch = True
        else:
            post_filter = project_counts.get(project_key, 0)
            filtered = fetched_count - post_filter
            log.info(f"  OK: {project_key} = {fetched_count} (after cutoff filter: {post_filter}, filtered out: {filtered})")
        time.sleep(0.1)

    if mismatch:
        log.error("ABORTING: Count mismatch detected. DB not modified.")
        log_job_run('sonarqube', 'failed', start_time,
                    records_errored=len(failed),
                    error_message="Count mismatch detected during verification")
        sys.exit(1)

    log.info(f"All counts verified! Total after cutoff filter: {len(all_rows)}")

    # Step 3: Delete existing SONARQUBE rows
    conn = psycopg2.connect(**DB_CONFIG)
    cur = conn.cursor()

    log.info("\nStep 3: Deleting existing SONARQUBE rows...")
    cur.execute("SELECT COUNT(*) FROM code_vulnerabilities WHERE source = 'SONARQUBE'")
    existing_count = cur.fetchone()[0]
    log.info(f"  Existing SONARQUBE rows: {existing_count}")

    cur.execute("DELETE FROM code_vulnerabilities WHERE source = 'SONARQUBE'")
    conn.commit()
    log.info(f"  Deleted {existing_count} rows")

    # Step 4: Insert new VULNERABILITY-only rows
    log.info(f"\nStep 4: Inserting {len(all_rows)} VULNERABILITY rows...")
    now = datetime.now(tz=None)

    INSERT_SQL = """
        INSERT INTO code_vulnerabilities (
            id, created_at, updated_at, deleted_at, archived_at,
            source, source_identifier, app_identifier,
            title, description, severity, exploit_maturity, cvss_score,
            cve_ids, cwe_ids, package_name, package_version,
            file_path, line_number, status, is_patchable, is_fixable,
            fixed_in_versions, first_discovered_at, last_seen_at, metadata
        ) VALUES %s
    """

    rows_to_insert = []
    for parsed in all_rows:
        # For CLOSED issues: updated_at = close_date (resolution date), same as Snyk
        if parsed["status"] == "CLOSED":
            updated_at = parsed.get("close_date") or parsed.get("last_seen_at") or now
        else:
            updated_at = now

        rows_to_insert.append((
            str(uuid.uuid4()),              # id
            now,                             # created_at
            updated_at,                      # updated_at
            None,                            # deleted_at
            None,                            # archived_at
            'SONARQUBE',                     # source
            parsed['source_identifier'],     # source_identifier
            parsed['app_identifier'],        # app_identifier
            parsed['title'],                 # title
            None,                            # description
            parsed['severity'],              # severity
            None,                            # exploit_maturity
            None,                            # cvss_score
            [],                              # cve_ids
            parsed['cwe_ids'],               # cwe_ids
            None,                            # package_name
            None,                            # package_version
            parsed['file_path'],             # file_path
            parsed['line_number'],           # line_number
            parsed['status'],                # status
            None,                            # is_patchable
            None,                            # is_fixable
            [],                              # fixed_in_versions
            parsed['first_discovered_at'],   # first_discovered_at
            parsed['last_seen_at'],          # last_seen_at
            json.dumps({}),                  # metadata
        ))

    total_inserted = 0
    BATCH_SIZE = 500

    for i in range(0, len(rows_to_insert), BATCH_SIZE):
        batch = rows_to_insert[i:i + BATCH_SIZE]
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
            log_job_run('sonarqube', 'failed', start_time,
                        records_imported=total_inserted,
                        records_errored=1,
                        error_message=f"Batch insert error: {e}",
                        conn=conn)
            cur.close()
            conn.close()
            sys.exit(1)

    conn.commit()
    cur.close()

    elapsed = time.time() - start_time
    log.info("=" * 70)
    log.info("BACKFILL COMPLETE")
    log.info(f"  Time: {elapsed / 60:.1f} minutes")
    log.info(f"  Projects: {len(projects)}, Failed: {len(failed)}")
    log.info(f"  Rows inserted: {total_inserted} (VULNERABILITY only)")
    log.info(f"  Old rows deleted: {existing_count} (CODE_SMELL + BUG + VULNERABILITY)")
    log.info("=" * 70)

    if failed:
        log.warning("Failed projects:")
        for app_name, project_key, err in failed:
            log.warning(f"  {app_name} ({project_key}): {err}")

    verify_db(conn)

    # Log run to scheduler (skip when called from executor — it logs its own)
    if not skip_db_log:
        log_job_run('sonarqube', 'success', start_time,
                    records_imported=total_inserted,
                    records_errored=len(failed),
                    run_metadata={'mode': 'backfill', 'old_rows_deleted': existing_count},
                    conn=conn)

    conn.close()

    return {
        'records_imported': total_inserted,
        'records_errored': len(failed),
        'metadata': {'mode': 'backfill', 'old_rows_deleted': existing_count},
    }


# === Daily Sync Mode ===
def run_daily_sync(skip_db_log=False):
    """Daily sync: detect new/resolved/reopened VULNERABILITY issues and update DB."""
    log.info("=" * 70)
    log.info("SONARQUBE DAILY SYNC - %s", date.today().isoformat())
    log.info("=" * 70)

    projects = load_all_projects()
    log.info(f"Loaded {len(projects)} SonarQube project keys")

    conn = psycopg2.connect(**DB_CONFIG)
    start_time = time.time()

    # Cleanup: close orphaned rows for project keys no longer in projectMapping.json
    valid_app_ids = set()
    for app_name, project_key, is_sfcc in projects:
        _, _, instance_id = get_api_config(is_sfcc)
        valid_app_ids.add(f"instance:{instance_id}:project:{project_key}")

    cur = conn.cursor()
    cur.execute("""
        SELECT DISTINCT app_identifier
        FROM code_vulnerabilities
        WHERE source = 'SONARQUBE' AND status = 'OPEN' AND deleted_at IS NULL
    """)
    db_app_ids = {row[0] for row in cur.fetchall()}
    orphaned = db_app_ids - valid_app_ids

    if orphaned:
        log.info(f"Closing {len(orphaned)} orphaned project(s) not in projectMapping.json...")
        for orphan_app_id in orphaned:
            cur.execute("""
                UPDATE code_vulnerabilities
                SET status = 'CLOSED', updated_at = %s
                WHERE source = 'SONARQUBE' AND app_identifier = %s AND status = 'OPEN' AND deleted_at IS NULL
            """, (datetime.now(tz=None), orphan_app_id))
            log.info(f"  Closed orphaned rows for: {orphan_app_id}")
        conn.commit()
    cur.close()

    total_new = 0
    total_closed = 0
    total_reopened = 0
    total_updated = 0
    failed = []

    # Build lookup: project_key → (app_name, is_sfcc)
    project_lookup = {key: (app, is_sfcc) for app, key, is_sfcc in projects}

    # Batch fetch all open issues in parallel
    batches = group_and_batch_projects(projects, batch_size=15)
    log.info(f"  Fetching open issues in {len(batches)} batches with 3 parallel workers...")

    def fetch_batch_worker(batch):
        is_sfcc = batch[0][2]
        keys = [key for _, key, _ in batch]
        return fetch_issues_batch(keys, is_sfcc, statuses="OPEN,CONFIRMED,REOPENED")

    all_prefetched = {}  # project_key → [raw_issues]
    with ThreadPoolExecutor(max_workers=3) as executor:
        future_to_batch = {executor.submit(fetch_batch_worker, batch): batch for batch in batches}
        for future in as_completed(future_to_batch):
            batch = future_to_batch[future]
            try:
                grouped = future.result()
                all_prefetched.update(grouped)
            except Exception as e:
                # Fallback: fetch each project in the failed batch individually
                for app_name, project_key, is_sfcc in batch:
                    try:
                        issues = fetch_issues(project_key, is_sfcc, statuses="OPEN,CONFIRMED,REOPENED")
                        all_prefetched[project_key] = issues
                    except Exception as e2:
                        log.error(f"  {app_name} ({project_key}): Fetch FAILED - {e2}")
                        failed.append((app_name, project_key, str(e2)))

    fetch_elapsed = time.time() - start_time
    log.info(f"  Fetch complete in {fetch_elapsed:.1f}s. Syncing {len(all_prefetched)} projects to DB...")

    # Sync each project to DB sequentially (DB operations are not parallelized)
    project_num = 0
    for project_key, raw_issues in all_prefetched.items():
        app_name, is_sfcc = project_lookup.get(project_key, ("unknown", False))
        project_num += 1

        try:
            new, closed, reopened, updated = sync_project(project_key, is_sfcc, conn, prefetched_issues=raw_issues)
            total_new += new
            total_closed += closed
            total_reopened += reopened
            total_updated += updated

            if new or closed or reopened or updated:
                log.info(f"  [{project_num}/{len(projects)}] {app_name} ({project_key}): +{new} new, -{closed} closed, ~{reopened} reopened, {updated} updated")
        except Exception as e:
            log.error(f"  [{project_num}/{len(projects)}] {app_name} ({project_key}): FAILED - {e}")
            failed.append((app_name, project_key, str(e)))
            try:
                conn.close()
            except Exception:
                pass
            conn = psycopg2.connect(**DB_CONFIG)

    # Skip projects that failed to fetch — do NOT close their open issues
    failed_keys = {pk for _, pk, _ in failed}
    for app_name, project_key, is_sfcc in projects:
        if project_key not in all_prefetched and project_key not in failed_keys:
            # Project was not in any batch result and didn't fail — shouldn't happen,
            # but handle gracefully by skipping
            log.warning(f"  {app_name} ({project_key}): Skipped (not in fetch results)")

    elapsed = time.time() - start_time
    log.info("=" * 70)
    log.info("DAILY SYNC COMPLETE")
    log.info(f"  Time: {elapsed / 60:.1f} minutes")
    log.info(f"  New: {total_new}, Closed: {total_closed}, Reopened: {total_reopened}, Updated: {total_updated}")
    log.info(f"  Failed: {len(failed)}")
    log.info("=" * 70)

    if failed:
        log.warning("Failed projects:")
        for app_name, project_key, err in failed:
            log.warning(f"  {app_name} ({project_key}): {err}")

    verify_db(conn)

    # Log run to scheduler (skip when called from executor — it logs its own)
    run_status = 'success' if len(failed) == 0 else 'failed'
    if not skip_db_log:
        log_job_run('sonarqube', run_status, start_time,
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


def sync_project(project_key, is_sfcc, conn, prefetched_issues=None):
    """Sync a single project: compare API state vs DB and update.
    If prefetched_issues is provided (list of raw issues), use them instead of calling the API.
    """
    _, _, instance_id = get_api_config(is_sfcc)
    app_identifier = f"instance:{instance_id}:project:{project_key}"
    now = datetime.now(tz=None)

    # 1. Fetch current OPEN VULNERABILITY issues from API (or use prefetched)
    if prefetched_issues is not None:
        api_open_raw = prefetched_issues
    else:
        api_open_raw = fetch_issues(project_key, is_sfcc, statuses="OPEN,CONFIRMED,REOPENED")
    api_open = {}
    for issue in api_open_raw:
        parsed = parse_issue(issue, instance_id)
        api_open[parsed["issue_key"]] = parsed

    # 2. Get existing DB records for this project
    cur = conn.cursor()
    cur.execute("""
        SELECT id, source_identifier, status, severity, title,
               file_path, line_number, last_seen_at
        FROM code_vulnerabilities
        WHERE source = 'SONARQUBE'
          AND app_identifier = %s
          AND deleted_at IS NULL
    """, (app_identifier,))

    db_rows = {}
    for row in cur.fetchall():
        issue_key = row[1].split(":issue:")[-1] if ":issue:" in row[1] else row[1]
        db_rows[issue_key] = {
            "db_id": row[0],
            "source_identifier": row[1],
            "status": row[2],
            "severity": row[3],
            "title": row[4],
            "file_path": row[5],
            "line_number": row[6],
            "last_seen_at": row[7],
        }

    new_count = 0
    closed_count = 0
    reopened_count = 0
    updated_count = 0

    # 3. Find NEW issues (in API, not in DB) → INSERT
    new_issues = set(api_open.keys()) - set(db_rows.keys())
    if new_issues:
        rows = []
        for issue_key in new_issues:
            parsed = api_open[issue_key]
            rows.append((
                str(uuid.uuid4()), now, now, None, None,
                'SONARQUBE', parsed['source_identifier'], parsed['app_identifier'],
                parsed['title'], None, parsed['severity'],
                None, None,
                [], parsed['cwe_ids'],
                None, None,
                parsed['file_path'], parsed['line_number'], 'OPEN',
                None, None,
                [],
                parsed['first_discovered_at'], parsed['last_seen_at'],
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
    for issue_key, db_info in db_rows.items():
        if db_info["status"] == "OPEN" and issue_key not in api_open:
            cur.execute("""
                UPDATE code_vulnerabilities
                SET status = 'CLOSED', updated_at = %s, last_seen_at = %s
                WHERE id = %s
            """, (now, now, db_info["db_id"]))
            closed_count += 1

    # 5. Find REOPENED issues (in DB as CLOSED, back in API) → UPDATE to OPEN
    for issue_key in api_open:
        if issue_key in db_rows and db_rows[issue_key]["status"] == "CLOSED":
            parsed = api_open[issue_key]
            cur.execute("""
                UPDATE code_vulnerabilities
                SET status = 'OPEN', updated_at = %s, last_seen_at = %s,
                    severity = %s, title = %s, file_path = %s, line_number = %s
                WHERE id = %s
            """, (now, parsed["last_seen_at"], parsed["severity"],
                  parsed["title"], parsed["file_path"], parsed["line_number"],
                  db_rows[issue_key]["db_id"]))
            reopened_count += 1

    # 6. Check for field changes on existing OPEN issues
    for issue_key in api_open:
        if issue_key in db_rows and db_rows[issue_key]["status"] == "OPEN":
            parsed = api_open[issue_key]
            db_info = db_rows[issue_key]

            changes = []
            if parsed["severity"] != (db_info["severity"] or ""):
                changes.append("severity")
            if parsed["title"] != (db_info["title"] or ""):
                changes.append("title")
            if parsed["file_path"] != (db_info["file_path"] or ""):
                changes.append("file_path")
            if parsed["line_number"] != db_info["line_number"]:
                changes.append("line_number")

            if changes:
                cur.execute("""
                    UPDATE code_vulnerabilities
                    SET updated_at = %s, last_seen_at = %s,
                        severity = %s, title = %s, file_path = %s, line_number = %s
                    WHERE id = %s
                """, (now, parsed["last_seen_at"],
                      parsed["severity"], parsed["title"],
                      parsed["file_path"], parsed["line_number"],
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
        WHERE source = 'SONARQUBE' AND deleted_at IS NULL
    """)
    r = cur.fetchone()
    log.info(f"\n--- DB Summary ---")
    log.info(f"  Total rows: {r[0]}")
    log.info(f"  OPEN: {r[1]}, CLOSED: {r[2]}")
    log.info(f"  Unique projects: {r[3]}")

    cur.execute("""
        SELECT
            COUNT(*) FILTER (WHERE UPPER(severity) = 'CRITICAL') AS critical,
            COUNT(*) FILTER (WHERE UPPER(severity) = 'HIGH') AS high,
            COUNT(*) FILTER (WHERE UPPER(severity) = 'MEDIUM') AS medium,
            COUNT(*) FILTER (WHERE UPPER(severity) = 'LOW') AS low,
            COUNT(*) AS total
        FROM code_vulnerabilities
        WHERE source = 'SONARQUBE' AND status = 'OPEN' AND deleted_at IS NULL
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

    parser = argparse.ArgumentParser(description="SonarQube Daily Sync Job")
    parser.add_argument("--backfill", action="store_true",
                        help="Run in backfill mode: delete existing data and insert VULNERABILITY-only issues")
    parser.add_argument("--start-date", type=str, default=None,
                        help="Override cutoff start date (YYYY-MM-DD). Default: 2025-10-01")
    parser.add_argument("--end-date", type=str, default=None,
                        help="End date for reference (YYYY-MM-DD). Logged to import_job_runs. Default: today")
    args = parser.parse_args()

    # --- Load config: DB first, then JSON file, then file defaults ---
    db_config = load_config_from_db('sonarqube')
    config_source = None
    if db_config:
        config_source = "DB"
        log.info("Loaded configuration from scheduler DB (import_job_configs)")
    else:
        db_config = load_config_from_json('sonarqube')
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
