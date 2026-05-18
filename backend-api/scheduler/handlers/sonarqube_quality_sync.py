#!/usr/bin/env python3
"""
SonarQube Code Quality Metrics Daily Sync Job
- Backfill mode (--backfill): Delete existing rows, fetch full measures history, insert all
- Daily sync mode (default): Fetch current measures snapshot, upsert into DB

Fetches 14 metrics per project from SonarQube measures/search_history API:
  bugs, code_smells, coverage, duplicated_blocks, duplicated_lines,
  duplicated_lines_density, lines_to_cover, ncloc, reliability_rating,
  security_rating, sqale_index, sqale_rating, uncovered_lines, vulnerabilities

One row per metric per project per analysis timestamp.
Table: code_quality_metrics
"""

import os
import requests
import json
import uuid
import psycopg2
import time
import sys
import argparse
import logging
from datetime import datetime, date, timedelta
from requests.auth import HTTPBasicAuth
from psycopg2.extras import execute_values
from concurrent.futures import ThreadPoolExecutor, as_completed
from collections import defaultdict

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

# Default cutoff date
CUTOFF_DATE = date(2025, 10, 1)

# All 14 metrics to fetch
METRIC_KEYS = [
    "bugs", "code_smells", "coverage", "duplicated_blocks", "duplicated_lines",
    "duplicated_lines_density", "lines_to_cover", "ncloc", "reliability_rating",
    "security_rating", "sqale_index", "sqale_rating", "uncovered_lines", "vulnerabilities",
]
METRICS_CSV = ",".join(METRIC_KEYS)

# SFCC projects (use SFCC SonarQube instance)
SFCC_APP_NAMES = [
    "reading clubs online us",
    "reading clubs online ca",
    "aso_tcb",
    "stored value",
    "classroom magazines",
]

# Parallel API fetch settings
PARALLEL_WORKERS = 10

# Global: DB-provided projects override
_DB_PROJECTS = None

# === Logging ===
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S"
)
log = logging.getLogger("sonar_quality_sync")


# === Scheduler DB Config ===
def load_config_from_db(tool_key):
    """Load job configuration from import_job_configs table."""
    try:
        conn = psycopg2.connect(**DB_CONFIG)
        cur = conn.cursor()
        cur.execute("""
            SELECT enabled, historical, date_start, date_end, projects
            FROM import_job_configs
            WHERE tool_key = %s
        """, (tool_key,))
        row = cur.fetchone()
        conn.close()
        if row:
            return {
                "enabled": row[0],
                "historical": row[1],
                "date_start": row[2],
                "date_end": row[3],
                "projects": row[4] or [],
            }
    except Exception as e:
        log.warning(f"Could not load config from DB: {e}")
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


# === SonarQube API ===
def fetch_measures_history(project_key, is_sfcc, from_date=None):
    """Fetch full measures history for a project from SonarQube.
    Returns list of (metric_type, value, recorded_at) tuples.
    """
    base_url, api_key, instance_id = get_api_config(is_sfcc)
    auth = HTTPBasicAuth(api_key, "")

    all_measures = []
    page = 1
    page_size = 1000

    # SFCC uses older SonarQube API that requires "componentKey" instead of "component"
    comp_param = "componentKey" if is_sfcc else "component"

    while True:
        params = {
            comp_param: project_key,
            "metrics": METRICS_CSV,
            "ps": page_size,
            "p": page,
        }
        if from_date:
            params["from"] = from_date.strftime("%Y-%m-%d")

        try:
            resp = requests.get(
                f"{base_url}/measures/search_history",
                params=params,
                auth=auth,
                timeout=30,
            )
            if resp.status_code == 404:
                log.warning(f"  Project not found: {project_key} (instance={'SFCC' if is_sfcc else 'STS'})")
                return []
            resp.raise_for_status()
            data = resp.json()
        except Exception as e:
            log.error(f"  API error for {project_key}: {e}")
            return []

        measures = data.get("measures", [])
        for measure in measures:
            metric_type = measure["metric"]
            for entry in measure.get("history", []):
                try:
                    value = float(entry["value"])
                    recorded_at = datetime.strptime(entry["date"], "%Y-%m-%dT%H:%M:%S%z").replace(tzinfo=None)
                    all_measures.append((metric_type, value, recorded_at))
                except (ValueError, KeyError):
                    continue

        paging = data.get("paging", {})
        total = paging.get("total", 0)
        if page * page_size >= total:
            break
        page += 1

    return all_measures


def fetch_measures_current(project_key, is_sfcc):
    """Fetch current measures snapshot for a project (daily sync).
    Returns list of (metric_type, value, recorded_at) tuples.
    """
    base_url, api_key, instance_id = get_api_config(is_sfcc)
    auth = HTTPBasicAuth(api_key, "")

    # SFCC uses older SonarQube API that requires "componentKey" instead of "component"
    comp_param = "componentKey" if is_sfcc else "component"

    try:
        resp = requests.get(
            f"{base_url}/measures/component",
            params={
                comp_param: project_key,
                "metricKeys": METRICS_CSV,
            },
            auth=auth,
            timeout=30,
        )
        if resp.status_code == 404:
            log.warning(f"  Project not found: {project_key}")
            return []
        resp.raise_for_status()
        data = resp.json()
    except Exception as e:
        log.error(f"  API error for {project_key}: {e}")
        return []

    component = data.get("component", {})
    measures = component.get("measures", [])
    now = datetime.utcnow()

    results = []
    for m in measures:
        try:
            value = float(m["value"])
            results.append((m["metric"], value, now))
        except (ValueError, KeyError):
            continue

    return results


# === DB Operations ===
def build_rows(project_key, instance_id, measures):
    """Build DB rows from API measures.
    Returns list of tuples for batch insert.
    """
    app_identifier = f"instance:{instance_id}:project:{project_key}"
    rows = []
    for metric_type, value, recorded_at in measures:
        source_identifier = f"{app_identifier}:metric:{metric_type}"
        rows.append((
            str(uuid.uuid4()),          # id
            datetime.utcnow(),          # created_at
            datetime.utcnow(),          # updated_at
            None,                       # deleted_at
            None,                       # archived_at
            "SONARQUBE",                # source
            source_identifier,
            app_identifier,
            metric_type,
            value,
            recorded_at,
        ))
    return rows


def forward_fill_measures(measures, from_date, to_date=None):
    """Forward-fill sparse analysis events into one row per metric per day.
    Carries forward the last known value for days without a scan.
    """
    if not measures:
        return measures

    if to_date is None:
        to_date = date.today()

    # Group by metric
    by_metric = defaultdict(list)
    for metric_type, value, recorded_at in measures:
        by_metric[metric_type].append((recorded_at, value))

    filled = []
    for metric_type, points in by_metric.items():
        points.sort(key=lambda x: x[0])

        current_idx = 0
        current_value = points[0][1]
        day = from_date

        while day <= to_date:
            # Advance to the latest data point on or before this day
            while (current_idx < len(points) and
                   points[current_idx][0].date() <= day):
                current_value = points[current_idx][1]
                current_idx += 1

            # Only emit rows from the first data point onward
            if points[0][0].date() <= day:
                filled.append((
                    metric_type,
                    current_value,
                    datetime(day.year, day.month, day.day),
                ))
            day += timedelta(days=1)

    return filled


def fetch_project_history(args):
    """Worker function for parallel history fetch."""
    app_name, project_key, is_sfcc = args
    _, _, instance_id = get_api_config(is_sfcc)
    measures = fetch_measures_history(project_key, is_sfcc, from_date=CUTOFF_DATE)
    if not measures:
        return project_key, []
    # Forward-fill to daily granularity
    measures = forward_fill_measures(measures, CUTOFF_DATE)
    rows = build_rows(project_key, instance_id, measures)
    return project_key, rows


def fetch_project_current(args):
    """Worker function for parallel current measures fetch."""
    app_name, project_key, is_sfcc = args
    _, _, instance_id = get_api_config(is_sfcc)
    measures = fetch_measures_current(project_key, is_sfcc)
    if not measures:
        return project_key, []
    rows = build_rows(project_key, instance_id, measures)
    return project_key, rows


# === Run Modes ===
def run_backfill():
    """Delete existing data and re-insert full measures history."""
    log.info("=" * 70)
    log.info("SONARQUBE QUALITY METRICS BACKFILL - Starting fresh")
    log.info("=" * 70)

    projects = load_all_projects()
    log.info(f"Loaded {len(projects)} SonarQube project keys")

    # Step 1: Fetch all measures history from API
    log.info("Step 1: Fetching measures history from SonarQube API...")
    start_time = time.time()

    all_rows = []
    project_counts = {}
    errors = 0

    with ThreadPoolExecutor(max_workers=PARALLEL_WORKERS) as executor:
        futures = {executor.submit(fetch_project_history, p): p for p in projects}
        for future in as_completed(futures):
            try:
                project_key, rows = future.result()
                if rows:
                    all_rows.extend(rows)
                    project_counts[project_key] = len(rows)
                else:
                    errors += 1
            except Exception as e:
                log.error(f"  Worker error: {e}")
                errors += 1

    fetch_time = time.time() - start_time
    log.info(f"  Fetched {len(all_rows)} metric rows from {len(project_counts)} projects in {fetch_time:.1f}s")
    log.info(f"  Errors/skipped: {errors}")

    if not all_rows:
        log.warning("No data fetched - aborting backfill")
        return {"imported": 0, "updated": 0, "errored": errors}

    # Step 2: Delete existing SONARQUBE rows from code_quality_metrics
    log.info("Step 2: Deleting existing SONARQUBE rows from code_quality_metrics...")
    conn = psycopg2.connect(**DB_CONFIG)
    cur = conn.cursor()

    cur.execute("DELETE FROM code_quality_metrics WHERE source = 'SONARQUBE'")
    deleted = cur.rowcount
    log.info(f"  Deleted {deleted} existing rows")

    # Step 3: Batch insert
    log.info(f"Step 3: Inserting {len(all_rows)} rows...")
    insert_sql = """
        INSERT INTO code_quality_metrics
            (id, created_at, updated_at, deleted_at, archived_at,
             source, source_identifier, app_identifier,
             metric_type, metric_value, recorded_at)
        VALUES %s
    """

    batch_size = 5000
    for i in range(0, len(all_rows), batch_size):
        batch = all_rows[i:i + batch_size]
        execute_values(cur, insert_sql, batch)
        log.info(f"  Inserted batch {i // batch_size + 1} ({len(batch)} rows)")

    conn.commit()
    conn.close()

    total_time = time.time() - start_time
    log.info("=" * 70)
    log.info(f"BACKFILL COMPLETE: {len(all_rows)} rows inserted for {len(project_counts)} projects in {total_time:.1f}s")
    log.info("=" * 70)

    return {"imported": len(all_rows), "updated": 0, "errored": errors}


def run_daily_sync():
    """Daily sync: fetch current measures snapshot and upsert."""
    log.info("=" * 70)
    log.info("SONARQUBE QUALITY METRICS DAILY SYNC - %s", date.today().isoformat())
    log.info("=" * 70)

    projects = load_all_projects()
    log.info(f"Loaded {len(projects)} SonarQube project keys")

    start_time = time.time()
    all_rows = []
    project_counts = {}
    errors = 0

    # Fetch current measures for all projects
    with ThreadPoolExecutor(max_workers=PARALLEL_WORKERS) as executor:
        futures = {executor.submit(fetch_project_current, p): p for p in projects}
        for future in as_completed(futures):
            try:
                project_key, rows = future.result()
                if rows:
                    all_rows.extend(rows)
                    project_counts[project_key] = len(rows)
                else:
                    errors += 1
            except Exception as e:
                log.error(f"  Worker error: {e}")
                errors += 1

    fetch_time = time.time() - start_time
    log.info(f"  Fetched {len(all_rows)} metric rows from {len(project_counts)} projects in {fetch_time:.1f}s")

    if not all_rows:
        log.warning("No data fetched - nothing to sync")
        return {"imported": 0, "updated": 0, "errored": errors}

    # Insert new rows (each daily snapshot gets new rows with current timestamp)
    conn = psycopg2.connect(**DB_CONFIG)
    cur = conn.cursor()

    insert_sql = """
        INSERT INTO code_quality_metrics
            (id, created_at, updated_at, deleted_at, archived_at,
             source, source_identifier, app_identifier,
             metric_type, metric_value, recorded_at)
        Values %s
    """

    batch_size = 5000
    for i in range(0, len(all_rows), batch_size):
        batch = all_rows[i:i + batch_size]
        execute_values(cur, insert_sql, batch)

    conn.commit()
    conn.close()

    total_time = time.time() - start_time
    log.info("=" * 70)
    log.info(f"DAILY SYNC COMPLETE: {len(all_rows)} rows inserted for {len(project_counts)} projects in {total_time:.1f}s")
    log.info("=" * 70)

    return {"imported": len(all_rows), "updated": 0, "errored": errors}


# === CLI Entry Point ===
if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="SonarQube Code Quality Metrics Sync")
    parser.add_argument("--backfill", action="store_true", help="Run in backfill mode (delete + re-insert)")
    parser.add_argument("--start-date", type=str, help="Cutoff date (YYYY-MM-DD)")
    args = parser.parse_args()

    if args.start_date:
        CUTOFF_DATE = date.fromisoformat(args.start_date)
        log.info(f"Using cutoff date: {CUTOFF_DATE}")

    # Try loading config from scheduler DB
    config = load_config_from_db("sonarqube_quality")
    if config:
        log.info(f"Loaded config from DB: historical={config['historical']}, date_start={config['date_start']}")
        if config["projects"]:
            _DB_PROJECTS = parse_db_projects(config["projects"])
            log.info(f"  Using {len(_DB_PROJECTS)} projects from DB config")
        if config["date_start"]:
            CUTOFF_DATE = config["date_start"]

    if args.backfill:
        run_backfill()
    else:
        run_daily_sync()
