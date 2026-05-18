#!/usr/bin/env python3
"""
Datadog Daily Sync Job
- Daily sync mode (default): Fetch last 24h of RUM + APM metrics via scalar endpoint
- Backfill mode (--backfill): Fetch historical date range via timeseries endpoint

Reads projectMapping.json to discover:
  - datadog_rum  → RUM application UUIDs  (page_load_time, page_latency_time, requests_per_second)
  - datadog_apm  → APM service names      (service_latency, error_rate, requests_per_second)

Writes to: public.application_performance_metrics
"""

import os
import json
import uuid
import time
import sys
import argparse
import logging
import psycopg2
from psycopg2.extras import execute_values
from datetime import datetime, date, timedelta
from typing import Optional

import requests

# === Configuration ===
DATADOG_API_KEY = os.environ.get("DATADOG_API", "")
DATADOG_APP_KEY = os.environ.get("DATADOG_APP_KEY", "")
DD_SITE = os.environ.get("DD_SITE", "datadoghq.com")
DD_BASE_URL = f"https://api.{DD_SITE}"

DB_CONFIG = {
    "host": os.environ.get("DB_HOST", ""),
    "port": int(os.environ.get("DB_PORT", 5432)),
    "dbname": os.environ.get("DB_NAME", ""),
    "user": os.environ.get("DATA_DB_USER", ""),
    "password": os.environ.get("DATA_DB_PASSWORD", ""),
    "sslmode": "prefer" if os.environ.get("DB_SSL", "true").lower() == "false" else "require",
}

HEADERS = {
    "DD-API-KEY": DATADOG_API_KEY,
    "DD-APPLICATION-KEY": DATADOG_APP_KEY,
    "Content-Type": "application/json",
    "Accept": "application/json",
}

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
MAPPING_FILE = os.path.join(SCRIPT_DIR, "projectMapping.json")

TABLE_NAME = "application_performance_metrics"

# Default cutoff for backfill
CUTOFF_DATE = date(2025, 10, 1)

# Global: DB-provided projects override (set by handler or load_config_from_db)
_DB_PROJECTS = None

log = logging.getLogger("datadog_sync")
if not log.handlers:
    handler = logging.StreamHandler(sys.stdout)
    handler.setFormatter(logging.Formatter("%(asctime)s [%(levelname)s] %(message)s"))
    log.addHandler(handler)
    log.setLevel(logging.INFO)


# =============================================================================
# Project Loading (from projectMapping.json)
# =============================================================================

def load_projects():
    """Load RUM application IDs and APM service names from projectMapping.json.

    Returns:
        dict with keys:
          - rum: list of (project_name, application_id)
          - apm: list of (project_name, service_name)
    """
    if _DB_PROJECTS is not None:
        log.info(f"  Using {len(_DB_PROJECTS)} projects from scheduler DB config")
        return _DB_PROJECTS

    with open(MAPPING_FILE, "r") as f:
        mapping = json.load(f)

    rum_apps = []
    apm_services = []
    seen_rum = set()
    seen_apm = set()

    for project_name, config in mapping.items():
        # RUM applications (may be comma-separated like APM)
        rum_str = config.get("datadog_rum")
        if rum_str:
            for rum_id in rum_str.split(","):
                rum_id = rum_id.strip()
                if rum_id and rum_id not in seen_rum:
                    seen_rum.add(rum_id)
                    rum_apps.append((project_name, rum_id))

        # APM services
        apm_str = config.get("datadog_apm")
        if apm_str:
            for svc in apm_str.split(","):
                svc = svc.strip()
                if svc and svc not in seen_apm:
                    seen_apm.add(svc)
                    apm_services.append((project_name, svc))

    log.info(f"  Loaded {len(rum_apps)} RUM apps, {len(apm_services)} APM services from projectMapping.json")
    return {"rum": rum_apps, "apm": apm_services}


def parse_db_projects(projects_array):
    """Parse projects from import_job_configs.projects TEXT[].
    Expected format: ["rum:app_id", "apm:service_name", ...]
    Returns dict with rum and apm lists.
    """
    rum_apps = []
    apm_services = []

    for entry in projects_array:
        entry = entry.strip()
        if entry.startswith("rum:"):
            app_id = entry[4:]
            rum_apps.append(("db_config", app_id))
        elif entry.startswith("apm:"):
            svc = entry[4:]
            apm_services.append(("db_config", svc))

    return {"rum": rum_apps, "apm": apm_services}


# =============================================================================
# Datadog API Helpers
# =============================================================================

def _dd_post(endpoint: str, payload: dict) -> Optional[dict]:
    """POST to Datadog API with retries."""
    url = f"{DD_BASE_URL}/{endpoint}"
    for attempt in range(3):
        try:
            resp = requests.post(url, headers=HEADERS, json=payload, timeout=120)
            if resp.status_code == 200:
                return resp.json()
            elif resp.status_code == 429:
                wait = int(resp.headers.get("X-RateLimit-Reset", 10))
                log.warning(f"  Rate limited, waiting {wait}s...")
                time.sleep(wait)
                continue
            else:
                log.error(f"  DD API {resp.status_code}: {resp.text[:300]}")
                return None
        except requests.RequestException as e:
            log.error(f"  DD API error (attempt {attempt+1}): {e}")
            time.sleep(2 ** attempt)
    return None


# =============================================================================
# RUM Fetchers (Application metrics)
# =============================================================================

def _build_rum_scalar_payload(application_id: str, metric: str, name: str,
                               from_ts: int, to_ts: int) -> dict:
    """Build scalar payload for RUM application metrics."""
    return {
        "data": {
            "type": "scalar_request",
            "attributes": {
                "from": from_ts,
                "to": to_ts,
                "queries": [
                    {
                        "name": name,
                        "data_source": "rum",
                        "search": {"query": f"@application.id:{application_id}"},
                        "compute": {
                            "metric": metric,
                            "aggregation": "pc95",
                        },
                        "group_by": [
                            {
                                "facet": "@view.url_path_group",
                                "limit": 1000,
                            }
                        ],
                    }
                ],
                "formulas": [{"formula": name}],
            },
        }
    }


def _build_rum_timeseries_payload(application_id: str, metric: str, name: str,
                                   from_ts: int, to_ts: int) -> dict:
    """Build timeseries payload for RUM application metrics (historical)."""
    return {
        "data": {
            "type": "timeseries_request",
            "attributes": {
                "from": from_ts,
                "to": to_ts,
                "interval": 86400000,  # 1 day in ms
                "queries": [
                    {
                        "name": name,
                        "data_source": "rum",
                        "search": {"query": f"@application.id:{application_id}"},
                        "compute": {
                            "metric": metric,
                            "aggregation": "pc95",
                        },
                        "group_by": [
                            {
                                "facet": "@view.url_path_group",
                                "limit": 1000,
                            }
                        ],
                    }
                ],
                "formulas": [{"formula": name}],
            },
        }
    }


def _build_service_scalar_payload(service_name: str, metric: str, name: str,
                                   aggregation: str, from_ts: int, to_ts: int) -> dict:
    """Build scalar payload for APM service metrics."""
    return {
        "data": {
            "type": "scalar_request",
            "attributes": {
                "from": from_ts,
                "to": to_ts,
                "queries": [
                    {
                        "name": name,
                        "data_source": "metrics",
                        "query": f"{metric}{{service:{service_name}}}",
                        "aggregator": aggregation,
                    }
                ],
                "formulas": [{"formula": name}],
            },
        }
    }


def _build_service_timeseries_payload(service_name: str, metric: str, name: str,
                                       aggregation: str, from_ts: int, to_ts: int) -> dict:
    """Build timeseries payload for APM service metrics (historical)."""
    return {
        "data": {
            "type": "timeseries_request",
            "attributes": {
                "from": from_ts,
                "to": to_ts,
                "interval": 86400000,  # 1 day in ms
                "queries": [
                    {
                        "name": name,
                        "data_source": "metrics",
                        "query": f"{metric}{{service:{service_name}}}",
                        "aggregator": aggregation,
                    }
                ],
                "formulas": [{"formula": name}],
            },
        }
    }


# RUM metric definitions: (metric_type_in_db, dd_metric_field, query_name)
RUM_METRICS = [
    ("page_load_time", "@view.loading_time", "page_load"),
    ("page_latency_time", "@view.first_contentful_paint", "page_latency"),
]

# APM metric definitions: (metric_type_in_db, dd_metric_query, aggregation, value_column)
# service_latency uses the .95p percentile distribution metric (seconds → ms)
# requests_per_second uses .as_rate() on hits
# error_rate uses errors/hits formula (two-query approach)
APM_METRICS = [
    ("service_latency", "trace.servlet.request.duration.by.service.95p", "avg", "value_ms"),
    ("requests_per_second", "trace.servlet.request.hits", "avg", "value_reqs"),
]
# error_rate handled separately via two-query formula (errors / hits)


# =============================================================================
# Parse Responses
# =============================================================================

def parse_scalar_rum_response(resp: dict, application_id: str, metric_type: str,
                               recorded_date: datetime) -> list:
    """Parse scalar RUM response into DB rows.

    Response structure:
      columns: [
        {type: "group", values: [["/path1"], ["/path2"], ...]},
        {type: "number", values: [val1, val2, ...]}
      ]
    Note: group values are nested lists (one list per group_by facet).
    """
    rows = []
    if not resp or "data" not in resp:
        return rows

    data = resp.get("data", {})
    attrs = data.get("attributes", {})
    columns = attrs.get("columns", [])

    paths = []
    values = []

    for col in columns:
        col_type = col.get("type", "")
        if col_type == "group":
            # Each entry is ["/path"] — extract first element
            raw = col.get("values", [])
            paths = [v[0] if isinstance(v, list) and v else v for v in raw]
        elif col_type in ("data", "number"):
            values = col.get("values", [])

    if not paths or not values:
        return rows

    for i, path in enumerate(paths):
        val = values[i] if i < len(values) else None
        if val is None:
            continue

        source_id = f"application:{application_id}:metric:{metric_type}"

        if metric_type == "requests_per_second":
            rows.append((
                str(uuid.uuid4()), datetime.utcnow(), datetime.utcnow(),
                None, None,
                "DATADOG", source_id, application_id,
                str(path), metric_type, 95,
                None,  # value_ms
                recorded_date,
                float(val),  # value_reqs
                None,  # value_rate
            ))
        else:
            # RUM loading_time / first_contentful_paint returned in nanoseconds → convert to ms
            val_ms = float(val) / 1_000_000.0
            rows.append((
                str(uuid.uuid4()), datetime.utcnow(), datetime.utcnow(),
                None, None,
                "DATADOG", source_id, application_id,
                str(path), metric_type, 95,
                val_ms,
                recorded_date,
                None,  # value_reqs
                None,  # value_rate
            ))

    return rows


def parse_timeseries_rum_response(resp: dict, application_id: str,
                                   metric_type: str) -> list:
    """Parse timeseries RUM response into DB rows (one per day per path).

    Response structure:
      attributes.series[i] = {group_tags: [...], query_index, unit}
      attributes.times = [ts1, ts2, ...]
      attributes.values[i] = [val1, val2, ...]  (parallel to series)
    """
    rows = []
    if not resp or "data" not in resp:
        return rows

    data = resp.get("data", {})
    attrs = data.get("attributes", {})
    series = attrs.get("series", [])
    times = attrs.get("times", [])
    all_values = attrs.get("values", [])

    for idx, s in enumerate(series):
        group_tags = s.get("group_tags", [])
        # group_tags format: ["@view.url_path_group:/path"]
        raw_tag = group_tags[0] if group_tags else "/"
        # Strip the facet prefix if present
        path = raw_tag.split(":", 1)[1] if ":" in raw_tag else raw_tag

        values = all_values[idx] if idx < len(all_values) else s.get("values", [])

        for i, val in enumerate(values):
            if val is None or i >= len(times):
                continue

            ts = times[i]
            recorded_date = datetime.utcfromtimestamp(ts / 1000.0).replace(
                hour=0, minute=0, second=0, microsecond=0
            )

            source_id = f"application:{application_id}:metric:{metric_type}"

            if metric_type == "requests_per_second":
                rows.append((
                    str(uuid.uuid4()), datetime.utcnow(), datetime.utcnow(),
                    None, None,
                    "DATADOG", source_id, application_id,
                    str(path), metric_type, 95,
                    None, recorded_date, float(val), None,
                ))
            else:
                # RUM values in nanoseconds → convert to ms
                val_ms = float(val) / 1_000_000.0
                rows.append((
                    str(uuid.uuid4()), datetime.utcnow(), datetime.utcnow(),
                    None, None,
                    "DATADOG", source_id, application_id,
                    str(path), metric_type, 95,
                    val_ms, recorded_date, None, None,
                ))

    return rows


def parse_scalar_apm_response(resp: dict, service_name: str, metric_type: str,
                               value_col: str, recorded_date: datetime) -> list:
    """Parse scalar APM response into a single DB row."""
    rows = []
    if not resp or "data" not in resp:
        return rows

    data = resp.get("data", {})
    attrs = data.get("attributes", {})
    columns = attrs.get("columns", [])

    for col in columns:
        if col.get("type") == "data":
            values = col.get("values", [])
            if values and values[0] is not None:
                val = float(values[0])
                app_id = f"service:{service_name}"
                source_id = f"service:{service_name}:metric:{metric_type}"

                value_ms = None
                value_reqs = None
                value_rate = None
                percentile = None

                if value_col == "value_ms":
                    # APM duration is in seconds → convert to milliseconds
                    value_ms = val * 1000.0
                    percentile = 95
                elif value_col == "value_reqs":
                    value_reqs = val
                    percentile = 95
                elif value_col == "value_rate":
                    value_rate = val

                rows.append((
                    str(uuid.uuid4()), datetime.utcnow(), datetime.utcnow(),
                    None, None,
                    "DATADOG", source_id, app_id,
                    None, metric_type, percentile,
                    value_ms, recorded_date, value_reqs, value_rate,
                ))

    return rows


def parse_timeseries_apm_response(resp: dict, service_name: str,
                                   metric_type: str, value_col: str) -> list:
    """Parse timeseries APM response into DB rows (one per day).

    Response structure:
      attributes.series[i] = {group_tags, query_index, unit}
      attributes.times = [ts1, ts2, ...]
      attributes.values[i] = [val1, val2, ...]  (parallel to series)
    """
    rows = []
    if not resp or "data" not in resp:
        return rows

    data = resp.get("data", {})
    attrs = data.get("attributes", {})
    series = attrs.get("series", [])
    times = attrs.get("times", [])
    all_values = attrs.get("values", [])

    for idx, s in enumerate(series):
        values = all_values[idx] if idx < len(all_values) else s.get("values", [])
        for i, val in enumerate(values):
            if val is None or i >= len(times):
                continue

            ts = times[i]
            recorded_date = datetime.utcfromtimestamp(ts / 1000.0).replace(
                hour=0, minute=0, second=0, microsecond=0
            )

            app_id = f"service:{service_name}"
            source_id = f"service:{service_name}:metric:{metric_type}"

            value_ms = None
            value_reqs = None
            value_rate = None
            percentile = None

            if value_col == "value_ms":
                # APM duration is in seconds → convert to milliseconds
                value_ms = float(val) * 1000.0
                percentile = 95
            elif value_col == "value_reqs":
                value_reqs = float(val)
                percentile = 95
            elif value_col == "value_rate":
                value_rate = float(val)

            rows.append((
                str(uuid.uuid4()), datetime.utcnow(), datetime.utcnow(),
                None, None,
                "DATADOG", source_id, app_id,
                None, metric_type, percentile,
                value_ms, recorded_date, value_reqs, value_rate,
            ))

    return rows


# =============================================================================
# APM Error Rate (two-query formula: errors / hits)
# =============================================================================

def _build_apm_error_rate_scalar(service_name: str, from_ts: int, to_ts: int) -> dict:
    """Build scalar payload for APM error_rate = errors / hits."""
    return {
        "data": {
            "type": "scalar_request",
            "attributes": {
                "from": from_ts,
                "to": to_ts,
                "queries": [
                    {
                        "name": "errors",
                        "data_source": "metrics",
                        "query": f"trace.servlet.request.errors{{service:{service_name}}}",
                        "aggregator": "sum",
                    },
                    {
                        "name": "hits",
                        "data_source": "metrics",
                        "query": f"trace.servlet.request.hits{{service:{service_name}}}",
                        "aggregator": "sum",
                    },
                ],
                "formulas": [{"formula": "errors / hits"}],
            },
        }
    }


def _build_apm_error_rate_timeseries(service_name: str, from_ts: int, to_ts: int) -> dict:
    """Build timeseries payload for APM error_rate = errors / hits."""
    return {
        "data": {
            "type": "timeseries_request",
            "attributes": {
                "from": from_ts,
                "to": to_ts,
                "interval": 86400000,
                "queries": [
                    {
                        "name": "errors",
                        "data_source": "metrics",
                        "query": f"trace.servlet.request.errors{{service:{service_name}}}",
                        "aggregator": "sum",
                    },
                    {
                        "name": "hits",
                        "data_source": "metrics",
                        "query": f"trace.servlet.request.hits{{service:{service_name}}}",
                        "aggregator": "sum",
                    },
                ],
                "formulas": [{"formula": "errors / hits"}],
            },
        }
    }


def parse_scalar_error_rate(resp: dict, identifier: str, is_service: bool,
                             recorded_date: datetime, page_path: str = None) -> list:
    """Parse scalar error_rate response (works for both RUM and APM)."""
    rows = []
    if not resp or "data" not in resp:
        return rows

    data = resp.get("data", {})
    attrs = data.get("attributes", {})
    columns = attrs.get("columns", [])

    for col in columns:
        if col.get("type") in ("data", "number"):
            values = col.get("values", [])
            if values and values[0] is not None:
                val = float(values[0])
                if is_service:
                    app_id = f"service:{identifier}"
                    source_id = f"service:{identifier}:metric:error_rate"
                else:
                    app_id = identifier
                    source_id = f"application:{identifier}:metric:error_rate"

                rows.append((
                    str(uuid.uuid4()), datetime.utcnow(), datetime.utcnow(),
                    None, None,
                    "DATADOG", source_id, app_id,
                    None, "error_rate", None,
                    None, recorded_date, None, val,
                ))

    return rows


def _build_rum_error_rate_scalar(application_id: str, from_ts: int, to_ts: int) -> dict:
    """Build scalar payload for RUM error_rate per page path."""
    return {
        "data": {
            "type": "scalar_request",
            "attributes": {
                "from": from_ts,
                "to": to_ts,
                "queries": [
                    {
                        "name": "errors",
                        "data_source": "rum",
                        "search": {"query": f"@application.id:{application_id} @view.error.count:>0"},
                        "compute": {"metric": "@view.error.count", "aggregation": "sum"},
                        "group_by": [{"facet": "@view.url_path_group", "limit": 1000}],
                    },
                    {
                        "name": "total",
                        "data_source": "rum",
                        "search": {"query": f"@application.id:{application_id}"},
                        "compute": {"aggregation": "count"},
                        "group_by": [{"facet": "@view.url_path_group", "limit": 1000}],
                    },
                ],
                "formulas": [{"formula": "errors / total"}],
            },
        }
    }


def parse_scalar_rum_error_rate(resp: dict, application_id: str,
                                 recorded_date: datetime) -> list:
    """Parse scalar RUM error_rate response into DB rows per page path.

    Response structure for formula with group_by:
      columns: [
        {type: "group", values: [["/path1"], ["/path2"], ...]},
        {type: "number", values: [0.32, 0.39, ...]}
      ]
    Note: group values are nested lists (one list per group_by facet).
    """
    rows = []
    if not resp or "data" not in resp:
        return rows

    data = resp.get("data", {})
    attrs = data.get("attributes", {})
    columns = attrs.get("columns", [])

    paths = []
    values = []

    for col in columns:
        col_type = col.get("type", "")
        if col_type == "group":
            # Each entry in values is a list (one per group_by facet)
            # We want the first element of each
            raw = col.get("values", [])
            paths = [v[0] if isinstance(v, list) and v else v for v in raw]
        elif col_type in ("data", "number"):
            values = col.get("values", [])

    source_id = f"application:{application_id}:metric:error_rate"

    for i, path in enumerate(paths):
        val = values[i] if i < len(values) else None
        if val is None:
            continue

        rows.append((
            str(uuid.uuid4()), datetime.utcnow(), datetime.utcnow(),
            None, None,
            "DATADOG", source_id, application_id,
            str(path), "error_rate", None,
            None, recorded_date, None, float(val),
        ))

    return rows


# =============================================================================
# Batched Backfill Builders & Parsers (optimized: 1 API call per metric type)
# =============================================================================

def _build_batched_rum_timeseries(metric: str, name: str, from_ts: int, to_ts: int) -> dict:
    """Build timeseries payload for ALL RUM apps at once.
    Uses group_by: [@application.id, @view.url_path_group] with no app filter."""
    return {
        "data": {
            "type": "timeseries_request",
            "attributes": {
                "from": from_ts,
                "to": to_ts,
                "interval": 86400000,
                "queries": [
                    {
                        "name": name,
                        "data_source": "rum",
                        "search": {"query": ""},
                        "compute": {"metric": metric, "aggregation": "pc95"},
                        "group_by": [
                            {"facet": "@application.id", "limit": 50},
                            {"facet": "@view.url_path_group", "limit": 1000},
                        ],
                    }
                ],
                "formulas": [{"formula": name}],
            },
        }
    }


def _build_batched_rum_rps_timeseries(from_ts: int, to_ts: int) -> dict:
    """Build timeseries payload for RUM requests_per_second (count) for all apps."""
    return {
        "data": {
            "type": "timeseries_request",
            "attributes": {
                "from": from_ts,
                "to": to_ts,
                "interval": 86400000,
                "queries": [
                    {
                        "name": "rps",
                        "data_source": "rum",
                        "search": {"query": ""},
                        "compute": {"metric": "@view.loading_time", "aggregation": "count"},
                        "group_by": [
                            {"facet": "@application.id", "limit": 50},
                            {"facet": "@view.url_path_group", "limit": 1000},
                        ],
                    }
                ],
                "formulas": [{"formula": "rps"}],
            },
        }
    }


def _build_batched_rum_error_rate_scalar(from_ts: int, to_ts: int) -> dict:
    """Build scalar payload for RUM error_rate across ALL apps at once."""
    return {
        "data": {
            "type": "scalar_request",
            "attributes": {
                "from": from_ts,
                "to": to_ts,
                "queries": [
                    {
                        "name": "errors",
                        "data_source": "rum",
                        "search": {"query": "@view.error.count:>0"},
                        "compute": {"metric": "@view.error.count", "aggregation": "sum"},
                        "group_by": [
                            {"facet": "@application.id", "limit": 50},
                            {"facet": "@view.url_path_group", "limit": 1000},
                        ],
                    },
                    {
                        "name": "total",
                        "data_source": "rum",
                        "search": {"query": ""},
                        "compute": {"aggregation": "count"},
                        "group_by": [
                            {"facet": "@application.id", "limit": 50},
                            {"facet": "@view.url_path_group", "limit": 1000},
                        ],
                    },
                ],
                "formulas": [{"formula": "errors / total"}],
            },
        }
    }


def _build_batched_apm_timeseries(metric: str, name: str, aggregation: str,
                                    from_ts: int, to_ts: int) -> dict:
    """Build timeseries payload for ALL APM services at once using group_by: service."""
    return {
        "data": {
            "type": "timeseries_request",
            "attributes": {
                "from": from_ts,
                "to": to_ts,
                "interval": 86400000,
                "queries": [
                    {
                        "name": name,
                        "data_source": "metrics",
                        "query": f"{metric}{{*}} by {{service}}",
                        "aggregator": aggregation,
                    }
                ],
                "formulas": [{"formula": name}],
            },
        }
    }


def _build_batched_apm_error_rate_scalar(from_ts: int, to_ts: int) -> dict:
    """Build scalar payload for APM error_rate across ALL services at once."""
    return {
        "data": {
            "type": "scalar_request",
            "attributes": {
                "from": from_ts,
                "to": to_ts,
                "queries": [
                    {
                        "name": "errors",
                        "data_source": "metrics",
                        "query": "trace.servlet.request.errors{*} by {service}",
                        "aggregator": "sum",
                    },
                    {
                        "name": "hits",
                        "data_source": "metrics",
                        "query": "trace.servlet.request.hits{*} by {service}",
                        "aggregator": "sum",
                    },
                ],
                "formulas": [{"formula": "errors / hits"}],
            },
        }
    }


def parse_batched_rum_timeseries(resp: dict, metric_type: str,
                                   known_app_ids: set) -> list:
    """Parse batched timeseries RUM response (all apps, all paths).

    Each series has group_tags like ["app-uuid-123", "/some/path"].
    Only keeps data for app IDs in known_app_ids.
    """
    rows = []
    if not resp or "data" not in resp:
        return rows

    data = resp.get("data", {})
    attrs = data.get("attributes", {})
    series = attrs.get("series", [])
    times = attrs.get("times", [])

    for s in series:
        group_tags = s.get("group_tags", [])
        if len(group_tags) < 2:
            continue
        app_id = group_tags[0]
        path = group_tags[1]

        # Filter to only our known apps
        if known_app_ids and app_id not in known_app_ids:
            continue

        values = s.get("values", [])
        source_id = f"application:{app_id}:metric:{metric_type}"

        for i, val in enumerate(values):
            if val is None or i >= len(times):
                continue

            ts = times[i]
            recorded_date = datetime.utcfromtimestamp(ts / 1000.0).replace(
                hour=0, minute=0, second=0, microsecond=0
            )

            if metric_type == "requests_per_second":
                rows.append((
                    str(uuid.uuid4()), datetime.utcnow(), datetime.utcnow(),
                    None, None,
                    "DATADOG", source_id, app_id,
                    str(path), metric_type, 95,
                    None, recorded_date, float(val) / 86400.0, None,
                ))
            else:
                val_ms = float(val) / 1_000_000.0
                rows.append((
                    str(uuid.uuid4()), datetime.utcnow(), datetime.utcnow(),
                    None, None,
                    "DATADOG", source_id, app_id,
                    str(path), metric_type, 95,
                    val_ms, recorded_date, None, None,
                ))

    return rows


def parse_batched_rum_error_rate_scalar(resp: dict, known_app_ids: set,
                                          recorded_date: datetime) -> list:
    """Parse batched scalar RUM error_rate response (all apps, all paths).

    Response columns:
      group: [[app_id, "/path"], [app_id2, "/path2"], ...]
      number: [0.32, 0.45, ...]
    """
    rows = []
    if not resp or "data" not in resp:
        return rows

    data = resp.get("data", {})
    attrs = data.get("attributes", {})
    columns = attrs.get("columns", [])

    groups = []
    values = []

    for col in columns:
        col_type = col.get("type", "")
        if col_type == "group":
            groups = col.get("values", [])
        elif col_type in ("data", "number"):
            values = col.get("values", [])

    for i, grp in enumerate(groups):
        val = values[i] if i < len(values) else None
        if val is None or not isinstance(grp, list) or len(grp) < 2:
            continue

        app_id = grp[0]
        path = grp[1]

        if known_app_ids and app_id not in known_app_ids:
            continue

        source_id = f"application:{app_id}:metric:error_rate"
        rows.append((
            str(uuid.uuid4()), datetime.utcnow(), datetime.utcnow(),
            None, None,
            "DATADOG", source_id, app_id,
            str(path), "error_rate", None,
            None, recorded_date, None, float(val),
        ))

    return rows


def parse_batched_apm_timeseries(resp: dict, metric_type: str, value_col: str,
                                   known_services: set) -> list:
    """Parse batched timeseries APM response (all services).

    Each series has group_tags like ["service:my-svc"].
    """
    rows = []
    if not resp or "data" not in resp:
        return rows

    data = resp.get("data", {})
    attrs = data.get("attributes", {})
    series = attrs.get("series", [])
    times = attrs.get("times", [])

    for s in series:
        group_tags = s.get("group_tags", [])
        if not group_tags:
            continue
        # Tag format: "service:my-svc-name"
        tag = group_tags[0]
        svc_name = tag.replace("service:", "") if tag.startswith("service:") else tag

        if known_services and svc_name not in known_services:
            continue

        values = s.get("values", [])
        app_id = f"service:{svc_name}"
        source_id = f"service:{svc_name}:metric:{metric_type}"

        for i, val in enumerate(values):
            if val is None or i >= len(times):
                continue

            ts = times[i]
            recorded_date = datetime.utcfromtimestamp(ts / 1000.0).replace(
                hour=0, minute=0, second=0, microsecond=0
            )

            value_ms = None
            value_reqs = None
            value_rate = None
            percentile = None

            if value_col == "value_ms":
                value_ms = float(val) * 1000.0
                percentile = 95
            elif value_col == "value_reqs":
                value_reqs = float(val)
                percentile = 95
            elif value_col == "value_rate":
                value_rate = float(val)

            rows.append((
                str(uuid.uuid4()), datetime.utcnow(), datetime.utcnow(),
                None, None,
                "DATADOG", source_id, app_id,
                None, metric_type, percentile,
                value_ms, recorded_date, value_reqs, value_rate,
            ))

    return rows


def parse_batched_apm_error_rate_scalar(resp: dict, known_services: set,
                                          recorded_date: datetime) -> list:
    """Parse batched scalar APM error_rate response (all services).

    Response columns:
      group: [["service:svc1"], ["service:svc2"], ...]
      number: [0.05, 0.12, ...]
    """
    rows = []
    if not resp or "data" not in resp:
        return rows

    data = resp.get("data", {})
    attrs = data.get("attributes", {})
    columns = attrs.get("columns", [])

    groups = []
    values = []

    for col in columns:
        col_type = col.get("type", "")
        if col_type == "group":
            groups = col.get("values", [])
        elif col_type in ("data", "number"):
            values = col.get("values", [])

    for i, grp in enumerate(groups):
        val = values[i] if i < len(values) else None
        if val is None:
            continue

        # grp is [["service:svc-name"]] or ["service:svc-name"]
        tag = grp[0] if isinstance(grp, list) and grp else grp
        if isinstance(tag, list):
            tag = tag[0] if tag else ""
        svc_name = str(tag).replace("service:", "") if str(tag).startswith("service:") else str(tag)

        if known_services and svc_name not in known_services:
            continue

        app_id = f"service:{svc_name}"
        source_id = f"service:{svc_name}:metric:error_rate"

        rows.append((
            str(uuid.uuid4()), datetime.utcnow(), datetime.utcnow(),
            None, None,
            "DATADOG", source_id, app_id,
            None, "error_rate", None,
            None, recorded_date, None, float(val),
        ))

    return rows


# =============================================================================
# DB Write
# =============================================================================

INSERT_SQL = f"""
    INSERT INTO {TABLE_NAME} (
        id, created_at, updated_at, deleted_at, archived_at,
        source, source_identifier, app_identifier,
        page_path, metric_type, percentile,
        value_ms, recorded_at, value_reqs, value_rate
    ) VALUES %s
"""

BATCH_SIZE = 500


def write_rows(conn, rows: list) -> int:
    """Batch-insert rows into application_performance_metrics. Returns count inserted."""
    if not rows:
        return 0

    cur = conn.cursor()
    total = 0

    for i in range(0, len(rows), BATCH_SIZE):
        batch = rows[i:i + BATCH_SIZE]
        try:
            execute_values(cur, INSERT_SQL, batch, page_size=BATCH_SIZE)
            conn.commit()
            total += len(batch)
        except Exception as e:
            conn.rollback()
            log.error(f"  DB insert error (batch {i // BATCH_SIZE}): {e}")

    cur.close()
    return total


def delete_existing_for_date(conn, recorded_date: datetime):
    """Delete existing rows for a given date to avoid duplicates on re-run."""
    cur = conn.cursor()
    cur.execute(
        f"DELETE FROM {TABLE_NAME} WHERE source = 'DATADOG' AND recorded_at = %s",
        (recorded_date,)
    )
    deleted = cur.rowcount
    conn.commit()
    cur.close()
    if deleted > 0:
        log.info(f"  Cleaned {deleted} existing rows for {recorded_date.date()}")
    return deleted


# =============================================================================
# Daily Sync (scalar — last 24h)
# =============================================================================

def run_daily_sync(skip_db_log: bool = False) -> dict:
    """Fetch yesterday's metrics via scalar endpoint and insert into application_performance_metrics."""
    log.info("=" * 60)
    log.info("DATADOG DAILY SYNC — Starting")
    log.info("=" * 60)

    start_time = time.time()
    projects = load_projects()
    rum_apps = projects["rum"]
    apm_services = projects["apm"]

    # Time window: yesterday 00:00 to today 00:00
    now = datetime.utcnow()
    today = now.replace(hour=0, minute=0, second=0, microsecond=0)
    yesterday = today - timedelta(days=1)

    from_ts = int(yesterday.timestamp() * 1000)
    to_ts = int(today.timestamp() * 1000)

    log.info(f"  Window: {yesterday.date()} → {today.date()}")
    log.info(f"  RUM apps: {len(rum_apps)}, APM services: {len(apm_services)}")

    conn = psycopg2.connect(**DB_CONFIG)
    replaced = delete_existing_for_date(conn, yesterday)

    all_rows = []
    errors = 0

    # --- RUM metrics ---
    for project_name, app_id in rum_apps:
        log.info(f"  [RUM] {project_name} ({app_id})")

        for metric_type, dd_metric, query_name in RUM_METRICS:
            payload = _build_rum_scalar_payload(app_id, dd_metric, query_name, from_ts, to_ts)
            resp = _dd_post("api/v2/query/scalar", payload)
            if resp:
                rows = parse_scalar_rum_response(resp, app_id, metric_type, yesterday)
                all_rows.extend(rows)
                log.info(f"    {metric_type}: {len(rows)} paths")
            else:
                errors += 1

        # RUM requests_per_second — use page view count
        payload = _build_rum_scalar_payload(app_id, "@view.loading_time", "rps", from_ts, to_ts)
        payload["data"]["attributes"]["queries"][0]["compute"] = {
            "metric": "@view.loading_time",
            "aggregation": "count",
        }
        resp = _dd_post("api/v2/query/scalar", payload)
        if resp:
            rows = parse_scalar_rum_response(resp, app_id, "requests_per_second", yesterday)
            # Convert counts to per-second
            seconds_in_day = 86400.0
            for j in range(len(rows)):
                r = list(rows[j])
                if r[13] is not None:  # value_reqs
                    r[13] = r[13] / seconds_in_day
                rows[j] = tuple(r)
            all_rows.extend(rows)
            log.info(f"    requests_per_second: {len(rows)} paths")
        else:
            errors += 1

        # RUM error_rate — errors / total views per page path
        payload = _build_rum_error_rate_scalar(app_id, from_ts, to_ts)
        resp = _dd_post("api/v2/query/scalar", payload)
        if resp:
            rows = parse_scalar_rum_error_rate(resp, app_id, yesterday)
            all_rows.extend(rows)
            log.info(f"    error_rate: {len(rows)} paths")
        else:
            errors += 1

    # --- APM metrics (using spans + apm_metrics data sources) ---
    for project_name, svc_name in apm_services:
        log.info(f"  [APM] {project_name} ({svc_name})")

        # service_latency via spans
        payload = _build_apm_latency_backfill_payload(svc_name, from_ts, to_ts)
        resp = _dd_post("api/v2/query/timeseries", payload)
        if resp:
            rows = parse_timeseries_apm_spans_response(resp, svc_name)
            all_rows.extend(rows)
            log.info(f"    service_latency: {len(rows)} rows")
        else:
            errors += 1

        # requests_per_second via apm_metrics
        payload = _build_apm_stat_backfill_payload(svc_name, "hits_per_second", "rps", from_ts, to_ts)
        resp = _dd_post("api/v2/query/timeseries", payload)
        if resp:
            rows = parse_timeseries_apm_stat_response(resp, svc_name, "requests_per_second")
            all_rows.extend(rows)
            log.info(f"    requests_per_second: {len(rows)} rows")
        else:
            errors += 1

        # error_rate via apm_metrics
        payload = _build_apm_stat_backfill_payload(svc_name, "error_rate", "err", from_ts, to_ts)
        resp = _dd_post("api/v2/query/timeseries", payload)
        if resp:
            rows = parse_timeseries_apm_stat_response(resp, svc_name, "error_rate")
            all_rows.extend(rows)
            log.info(f"    error_rate: {len(rows)} rows")
        else:
            errors += 1

    # --- Write to DB ---
    inserted = write_rows(conn, all_rows)
    conn.close()

    elapsed = round(time.time() - start_time, 1)
    log.info(f"DATADOG DAILY SYNC — Done in {elapsed}s: {inserted} inserted, {replaced} replaced, {errors} errors")

    return {
        "status": "success" if errors == 0 else "partial",
        "records_imported": inserted,
        "records_updated": replaced,
        "records_errored": errors,
        "metadata": {
            "mode": "daily_sync",
            "date": str(yesterday.date()),
            "rum_apps": len(rum_apps),
            "apm_services": len(apm_services),
            "elapsed_sec": elapsed,
        },
    }


# =============================================================================
# Historical Backfill (fast — one timeseries call per entity, full date range)
# =============================================================================

def _build_rum_backfill_payload(application_id: str, metric: str, name: str,
                                 from_ts: int, to_ts: int) -> dict:
    """RUM timeseries: page_load_time / page_latency_time grouped by path."""
    return {
        "data": {
            "type": "timeseries_request",
            "attributes": {
                "from": from_ts,
                "to": to_ts,
                "interval": 86400000,
                "queries": [
                    {
                        "name": name,
                        "data_source": "rum",
                        "search": {"query": f"@application.id:{application_id}"},
                        "compute": {
                            "metric": metric,
                            "aggregation": "pc95",
                        },
                        "group_by": [
                            {
                                "facet": "@view.url_path_group",
                                "limit": 1000,
                            }
                        ],
                    }
                ],
                "formulas": [{"formula": name}],
            },
        }
    }


def _build_rum_rps_backfill_payload(application_id: str, from_ts: int, to_ts: int) -> dict:
    """RUM timeseries: requests_per_second (count of views) grouped by path."""
    return {
        "data": {
            "type": "timeseries_request",
            "attributes": {
                "from": from_ts,
                "to": to_ts,
                "interval": 86400000,
                "queries": [
                    {
                        "name": "rps",
                        "data_source": "rum",
                        "search": {"query": f"@application.id:{application_id}"},
                        "compute": {
                            "metric": "@view.loading_time",
                            "aggregation": "count",
                        },
                        "group_by": [
                            {
                                "facet": "@view.url_path_group",
                                "limit": 1000,
                            }
                        ],
                    }
                ],
                "formulas": [{"formula": "rps"}],
            },
        }
    }


def _build_rum_error_rate_backfill_payload(application_id: str, from_ts: int, to_ts: int) -> dict:
    """RUM timeseries: error_rate = errors/total grouped by path."""
    return {
        "data": {
            "type": "timeseries_request",
            "attributes": {
                "from": from_ts,
                "to": to_ts,
                "interval": 86400000,
                "queries": [
                    {
                        "name": "errors",
                        "data_source": "rum",
                        "search": {"query": f"@application.id:{application_id} @view.error.count:>0"},
                        "compute": {"metric": "@view.error.count", "aggregation": "sum"},
                        "group_by": [{"facet": "@view.url_path_group", "limit": 1000}],
                    },
                    {
                        "name": "total",
                        "data_source": "rum",
                        "search": {"query": f"@application.id:{application_id}"},
                        "compute": {"aggregation": "count"},
                        "group_by": [{"facet": "@view.url_path_group", "limit": 1000}],
                    },
                ],
                "formulas": [{"formula": "errors / total"}],
            },
        }
    }


def _build_apm_latency_backfill_payload(service_name: str, from_ts: int, to_ts: int) -> dict:
    """APM timeseries: service_latency via spans data_source."""
    return {
        "data": {
            "type": "timeseries_request",
            "attributes": {
                "from": from_ts,
                "to": to_ts,
                "interval": 86400000,
                "queries": [
                    {
                        "name": "latency",
                        "data_source": "spans",
                        "search": {"query": f'service:"{service_name}"'},
                        "compute": {
                            "metric": "@duration",
                            "aggregation": "pc95",
                        },
                    }
                ],
                "formulas": [{"formula": "latency"}],
            },
        }
    }


def _build_apm_stat_backfill_payload(service_name: str, stat: str, name: str,
                                      from_ts: int, to_ts: int) -> dict:
    """APM timeseries: requests_per_second or error_rate via apm_metrics data_source."""
    return {
        "data": {
            "type": "timeseries_request",
            "attributes": {
                "from": from_ts,
                "to": to_ts,
                "interval": 86400000,
                "queries": [
                    {
                        "name": name,
                        "data_source": "apm_metrics",
                        "service": service_name,
                        "stat": stat,
                    }
                ],
                "formulas": [{"formula": name}],
            },
        }
    }


def parse_timeseries_apm_spans_response(resp: dict, service_name: str) -> list:
    """Parse APM spans timeseries (service_latency). Duration is in nanoseconds → ms.

    Response structure:
      attributes.series[i] = {group_tags, query_index, unit}
      attributes.times = [ts1, ts2, ...]
      attributes.values[i] = [val1, val2, ...]
    """
    rows = []
    if not resp or "data" not in resp:
        return rows

    data = resp.get("data", {})
    attrs = data.get("attributes", {})
    series = attrs.get("series", [])
    times = attrs.get("times", [])
    all_values = attrs.get("values", [])

    for idx, s in enumerate(series):
        values = all_values[idx] if idx < len(all_values) else s.get("values", [])
        for i, val in enumerate(values):
            if val is None or i >= len(times):
                continue

            ts = times[i]
            recorded_date = datetime.utcfromtimestamp(ts / 1000.0).replace(
                hour=0, minute=0, second=0, microsecond=0
            )

            app_id = f"service:{service_name}"
            source_id = f"service:{service_name}:metric:service_latency"

            # Spans @duration is in nanoseconds → convert to ms
            value_ms = float(val) / 1_000_000.0

            rows.append((
                str(uuid.uuid4()), datetime.utcnow(), datetime.utcnow(),
                None, None,
                "DATADOG", source_id, app_id,
                None, "service_latency", 95,
                value_ms, recorded_date, None, None,
            ))

    return rows


def parse_timeseries_apm_stat_response(resp: dict, service_name: str,
                                        metric_type: str) -> list:
    """Parse APM apm_metrics timeseries (rps or error_rate).

    Response structure:
      attributes.series[i] = {group_tags, query_index, unit}
      attributes.times = [ts1, ts2, ...]
      attributes.values[i] = [val1, val2, ...]
    """
    rows = []
    if not resp or "data" not in resp:
        return rows

    data = resp.get("data", {})
    attrs = data.get("attributes", {})
    series = attrs.get("series", [])
    times = attrs.get("times", [])
    all_values = attrs.get("values", [])

    for idx, s in enumerate(series):
        values = all_values[idx] if idx < len(all_values) else s.get("values", [])
        for i, val in enumerate(values):
            if val is None or i >= len(times):
                continue

            ts = times[i]
            recorded_date = datetime.utcfromtimestamp(ts / 1000.0).replace(
                hour=0, minute=0, second=0, microsecond=0
            )

            app_id = f"service:{service_name}"
            source_id = f"service:{service_name}:metric:{metric_type}"

            value_reqs = None
            value_rate = None

            if metric_type == "requests_per_second":
                value_reqs = float(val)
            elif metric_type == "error_rate":
                value_rate = float(val)

            rows.append((
                str(uuid.uuid4()), datetime.utcnow(), datetime.utcnow(),
                None, None,
                "DATADOG", source_id, app_id,
                None, metric_type, 95 if metric_type == "requests_per_second" else None,
                None, recorded_date, value_reqs, value_rate,
            ))

    return rows


def _parse_rum_error_rate_timeseries(resp: dict, application_id: str) -> list:
    """Parse RUM error_rate timeseries (formula: errors/total) grouped by path.

    Response structure:
      attributes.series[i] = {group_tags, query_index, unit}
      attributes.times = [ts1, ts2, ...]
      attributes.values[i] = [val1, val2, ...]
    """
    rows = []
    if not resp or "data" not in resp:
        return rows

    data = resp.get("data", {})
    attrs = data.get("attributes", {})
    series = attrs.get("series", [])
    times = attrs.get("times", [])
    all_values = attrs.get("values", [])

    source_id = f"application:{application_id}:metric:error_rate"

    for idx, s in enumerate(series):
        group_tags = s.get("group_tags", [])
        raw_tag = group_tags[0] if group_tags else "/"
        path = raw_tag.split(":", 1)[1] if ":" in raw_tag else raw_tag
        values = all_values[idx] if idx < len(all_values) else s.get("values", [])

        for i, val in enumerate(values):
            if val is None or i >= len(times):
                continue

            ts = times[i]
            recorded_date = datetime.utcfromtimestamp(ts / 1000.0).replace(
                hour=0, minute=0, second=0, microsecond=0
            )

            rows.append((
                str(uuid.uuid4()), datetime.utcnow(), datetime.utcnow(),
                None, None,
                "DATADOG", source_id, application_id,
                str(path), "error_rate", None,
                None, recorded_date, None, float(val),
            ))

    return rows


def run_backfill(skip_db_log: bool = False) -> dict:
    """Fast backfill: one timeseries API call per entity covers the full date range.

    Smart mode: only fetches and inserts data for MISSING dates.
    Existing dates are preserved — no delete + re-insert.

    Uses interval=86400000 (1 day) so each call returns daily data points.
    Total calls: 12 RUM × 4 + 112 APM × 3 = ~384 calls ≈ 3-5 minutes.

    Uses correct data sources:
      - RUM: data_source='rum' with compute/group_by
      - APM service_latency: data_source='spans' with @duration
      - APM rps/error_rate: data_source='apm_metrics' with stat field
    """
    log.info("=" * 60)
    log.info("DATADOG FAST BACKFILL — Starting")
    log.info("=" * 60)

    start_time = time.time()
    projects = load_projects()
    rum_apps = projects["rum"]
    apm_services = projects["apm"]

    start_date = CUTOFF_DATE
    end_date = date.today()

    from_ts = int(datetime.combine(start_date, datetime.min.time()).timestamp() * 1000)
    to_ts = int(datetime.combine(end_date, datetime.min.time()).timestamp() * 1000)

    log.info(f"  Window: {start_date} → {end_date}")
    log.info(f"  RUM apps: {len(rum_apps)}, APM services: {len(apm_services)}")

    conn = psycopg2.connect(**DB_CONFIG)

    # Find existing (app_identifier, date) pairs — skip only those specific combos
    cur = conn.cursor()
    cur.execute(
        f"SELECT DISTINCT app_identifier, recorded_at::date FROM {TABLE_NAME} WHERE source = 'DATADOG' AND recorded_at >= %s AND recorded_at < %s",
        (datetime.combine(start_date, datetime.min.time()),
         datetime.combine(end_date, datetime.min.time())),
    )
    existing_service_dates = {(row[0], row[1]) for row in cur.fetchall()}
    existing_services = {row[0] for row in existing_service_dates}
    cur.close()

    total_days = (end_date - start_date).days
    log.info(f"  Existing service-date pairs: {len(existing_service_dates)}, Services with data: {len(existing_services)}")

    all_rows = []
    skipped_rows = 0
    errors = 0
    api_calls = 0
    CALL_DELAY = 0.1  # 100ms between calls

    def _filter_new_rows(rows):
        """Filter out rows for (app_identifier, date) pairs that already exist in DB."""
        nonlocal skipped_rows
        if not existing_service_dates:
            return rows
        new_rows = []
        for r in rows:
            # app_identifier is at index 7, recorded_at is at index 12
            app_id = r[7]
            row_date = r[12].date() if hasattr(r[12], 'date') else r[12]
            if (app_id, row_date) not in existing_service_dates:
                new_rows.append(r)
            else:
                skipped_rows += 1
        return new_rows

    # --- RUM: per-app, chunked by 90-day windows ---
    # Datadog limits timeseries + group_by to 400K groups.
    # 90 days × 1000 paths = 90K groups — safely under the limit.
    RUM_CHUNK_DAYS = 90
    log.info("  === RUM metrics (chunked %d-day windows) ===", RUM_CHUNK_DAYS)

    # Build list of (chunk_from_ts, chunk_to_ts) windows
    rum_chunks = []
    chunk_start = start_date
    while chunk_start < end_date:
        chunk_end = min(chunk_start + timedelta(days=RUM_CHUNK_DAYS), end_date)
        c_from = int(datetime.combine(chunk_start, datetime.min.time()).timestamp() * 1000)
        c_to = int(datetime.combine(chunk_end, datetime.min.time()).timestamp() * 1000)
        rum_chunks.append((chunk_start, chunk_end, c_from, c_to))
        chunk_start = chunk_end
    log.info("    %d chunks: %s → %s", len(rum_chunks), start_date, end_date)

    for project_name, app_id in rum_apps:
        log.info(f"    [RUM] {project_name} ({app_id})")

        for chunk_idx, (c_start, c_end, c_from, c_to) in enumerate(rum_chunks):
            # page_load_time, page_latency_time
            for metric_type, dd_metric, query_name in RUM_METRICS:
                payload = _build_rum_backfill_payload(app_id, dd_metric, query_name, c_from, c_to)
                resp = _dd_post("api/v2/query/timeseries", payload)
                api_calls += 1
                if resp:
                    rows = _filter_new_rows(parse_timeseries_rum_response(resp, app_id, metric_type))
                    all_rows.extend(rows)
                else:
                    errors += 1
                time.sleep(CALL_DELAY)

            # requests_per_second (count-based)
            payload = _build_rum_rps_backfill_payload(app_id, c_from, c_to)
            resp = _dd_post("api/v2/query/timeseries", payload)
            api_calls += 1
            if resp:
                rows = parse_timeseries_rum_response(resp, app_id, "requests_per_second")
                seconds_in_day = 86400.0
                for j in range(len(rows)):
                    r = list(rows[j])
                    if r[13] is not None:
                        r[13] = r[13] / seconds_in_day
                    rows[j] = tuple(r)
                rows = _filter_new_rows(rows)
                all_rows.extend(rows)
            else:
                errors += 1
            time.sleep(CALL_DELAY)

            # error_rate (timeseries formula)
            payload = _build_rum_error_rate_backfill_payload(app_id, c_from, c_to)
            resp = _dd_post("api/v2/query/timeseries", payload)
            api_calls += 1
            if resp:
                rows = _filter_new_rows(_parse_rum_error_rate_timeseries(resp, app_id))
                all_rows.extend(rows)
            else:
                errors += 1
            time.sleep(CALL_DELAY)

        log.info(f"      {app_id}: {len(all_rows)} rows so far")

    log.info(f"  RUM total: {len(all_rows)} rows from {api_calls} calls")

    # Flush RUM rows
    rum_inserted = 0
    if all_rows:
        rum_inserted = write_rows(conn, all_rows)
        log.info(f"  RUM written: {rum_inserted} rows")
        all_rows = []

    # --- APM: per-service, full range ---
    log.info("  === APM metrics ===")
    for idx, (project_name, svc_name) in enumerate(apm_services):
        # service_latency (spans)
        payload = _build_apm_latency_backfill_payload(svc_name, from_ts, to_ts)
        resp = _dd_post("api/v2/query/timeseries", payload)
        api_calls += 1
        if resp:
            rows = _filter_new_rows(parse_timeseries_apm_spans_response(resp, svc_name))
            all_rows.extend(rows)
        else:
            errors += 1
        time.sleep(CALL_DELAY)

        # requests_per_second (apm_metrics)
        payload = _build_apm_stat_backfill_payload(svc_name, "hits_per_second", "rps", from_ts, to_ts)
        resp = _dd_post("api/v2/query/timeseries", payload)
        api_calls += 1
        if resp:
            rows = _filter_new_rows(parse_timeseries_apm_stat_response(resp, svc_name, "requests_per_second"))
            all_rows.extend(rows)
        else:
            errors += 1
        time.sleep(CALL_DELAY)

        # error_rate (apm_metrics)
        payload = _build_apm_stat_backfill_payload(svc_name, "error_rate", "err", from_ts, to_ts)
        resp = _dd_post("api/v2/query/timeseries", payload)
        api_calls += 1
        if resp:
            rows = _filter_new_rows(parse_timeseries_apm_stat_response(resp, svc_name, "error_rate"))
            all_rows.extend(rows)
        else:
            errors += 1
        time.sleep(CALL_DELAY)

        # Progress log every 20 services
        if (idx + 1) % 20 == 0:
            log.info(f"      APM progress: {idx + 1}/{len(apm_services)} services")

        # Flush every 50 services to avoid memory buildup
        if (idx + 1) % 50 == 0 and all_rows:
            batch_inserted = write_rows(conn, all_rows)
            rum_inserted += batch_inserted
            log.info(f"      Flushed {batch_inserted} rows to DB")
            all_rows = []

    # Final flush
    if all_rows:
        batch_inserted = write_rows(conn, all_rows)
        rum_inserted += batch_inserted

    conn.close()

    elapsed = round(time.time() - start_time, 1)
    log.info(
        f"DATADOG FAST BACKFILL — Done in {elapsed}s: "
        f"{rum_inserted} new rows inserted, {skipped_rows} skipped (already exist), "
        f"{api_calls} API calls, {errors} errors"
    )

    return {
        "status": "success" if errors == 0 else "partial",
        "records_imported": rum_inserted,
        "records_updated": 0,
        "records_errored": errors,
        "metadata": {
            "mode": "backfill",
            "date_range": f"{start_date} → {end_date}",
            "rum_apps": len(rum_apps),
            "apm_services": len(apm_services),
            "api_calls": api_calls,
            "existing_service_dates": len(existing_service_dates),
            "existing_services": len(existing_services),
            "rows_skipped": skipped_rows,
            "elapsed_sec": elapsed,
        },
    }


# =============================================================================
# Scheduler DB Config Loader (mirrors snyk_sync pattern)
# =============================================================================

def load_config_from_db():
    """Try to load config from import_job_configs (scheduler framework)."""
    try:
        conn = psycopg2.connect(**DB_CONFIG)
        cur = conn.cursor()
        cur.execute("""
            SELECT endpoint, auth_header_vault, auth_token_vault,
                   frequency, interval_days, historical,
                   date_start, date_end, projects, enabled
            FROM import_job_configs
            WHERE tool_key = 'datadog'
            LIMIT 1
        """)
        row = cur.fetchone()
        cur.close()
        conn.close()

        if not row:
            return None

        return {
            "endpoint": row[0],
            "auth_header_vault": row[1],
            "auth_token_vault": row[2],
            "frequency": row[3],
            "interval_days": row[4],
            "historical": row[5],
            "date_start": row[6],
            "date_end": row[7],
            "projects": row[8] or [],
            "enabled": row[9],
        }
    except Exception as e:
        log.info(f"  DB config not available: {e}")
        return None


# =============================================================================
# Main (CLI entry point)
# =============================================================================

def main():
    global CUTOFF_DATE, _DB_PROJECTS, DATADOG_API_KEY, DATADOG_APP_KEY, HEADERS

    parser = argparse.ArgumentParser(description="Datadog Daily Sync Job")
    parser.add_argument("--backfill", action="store_true",
                        help="Run in backfill mode: fetch historical date range")
    parser.add_argument("--start-date", type=str, default=None,
                        help="Override cutoff date (YYYY-MM-DD)")
    args = parser.parse_args()

    log.info("Datadog Sync — Initializing")

    # Try scheduler DB config first
    db_config = load_config_from_db()
    if db_config:
        config_source = "scheduler DB"
        log.info(f"  Config loaded from {config_source}")

        if db_config.get("historical"):
            args.backfill = True

        if db_config.get("date_start"):
            CUTOFF_DATE = db_config["date_start"]
            log.info(f"  Cutoff date from config: {CUTOFF_DATE}")

        if db_config.get("projects"):
            parsed = parse_db_projects(db_config["projects"])
            if parsed["rum"] or parsed["apm"]:
                _DB_PROJECTS = parsed
                log.info(f"  Projects from config: {len(parsed['rum'])} RUM, {len(parsed['apm'])} APM")
            else:
                log.info("  Projects list empty, falling back to projectMapping.json")
    else:
        log.info("  No scheduler config found, using file-based defaults")

    # CLI --start-date takes highest priority
    if args.start_date:
        CUTOFF_DATE = date.fromisoformat(args.start_date)
        log.info(f"  Cutoff date from CLI: {CUTOFF_DATE}")

    if args.backfill:
        result = run_backfill()
    else:
        result = run_daily_sync()

    log.info(f"Final result: {json.dumps(result, indent=2, default=str)}")


if __name__ == "__main__":
    main()
