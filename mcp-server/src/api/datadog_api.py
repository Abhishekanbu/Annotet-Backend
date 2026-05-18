# ===========================
# api/datadog_api.py
# ===========================
import logging
import time
import uuid
import os
from typing import Dict, Optional, List, Any

import psycopg2
from psycopg2.extras import RealDictCursor

from api.base_api import BaseAPIClient
from api.schema import (
    APIResponseModel,
    ERROR_MSG_FOR_NO_VALID_PROJECTS,
    IssuesCountNGroup,
    StatusNExplanation,
)
from configs.datadog_config import PERFORMANCE_THRESHOLD_RED_MS, PERFORMANCE_THRESHOLD_YELLOW_MS
from helper_methods import resolve_datadog_project_mapping, safe_float  # ✅ ensures RUM + APM mapping

# ------------------------------
# Logging Setup
# ------------------------------
logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)


def log_query(raw_query, sql, params, duration, trace_id, rows, cur=None):
    """Log executed SQL queries for traceability."""
    logger.info(
        "[Trace %s] Ran SQL in %.2fs | Raw Query='%s' | Params=%s | Rows=%d",
        trace_id,
        duration,
        raw_query,
        params,
        len(rows),
    )


# ------------------------------
# 🔹 Color Logic — Unified Status
# ------------------------------
def determine_status_color(server_resp_ms: Optional[float], page_load_ms: Optional[float]) -> str:
    """Determine status color based on thresholds from configs.datadog_config"""
    sr = server_resp_ms if server_resp_ms is not None else 0.0
    pl = page_load_ms if page_load_ms is not None else 0.0
    highest_value = max(sr, pl)
    if highest_value > PERFORMANCE_THRESHOLD_RED_MS:
        return "Red"
    elif highest_value > PERFORMANCE_THRESHOLD_YELLOW_MS:
        return "Yellow"
    return "Green"


def build_status_explanation(app_name: str, server_resp: float, page_load: float) -> StatusNExplanation:
    sr = server_resp if server_resp is not None else 0.0
    pl = page_load if page_load is not None else 0.0
    color = determine_status_color(sr, pl)

    explanations = {
        "Red": (
            f"{app_name} has degraded performance — either response or load time exceeds 4 seconds. "
            "Immediate optimization is required."
        ),
        "Yellow": (
            f"{app_name} shows moderate latency with P95 values between 2.5–4 seconds. "
            "Performance tuning is recommended."
        ),
        "Green": (
            f"{app_name} is performing well with all P95 values under 2.5 seconds, "
            "indicating excellent responsiveness."
        ),
    }
    return StatusNExplanation(
        status=color,
        explanation=explanations.get(color, f"No sufficient performance data found for {app_name}."),
        metric_name="P95 Load/Latency",
    )


# ------------------------------
# 🔹 DatadogClient Implementation
# ------------------------------
class DataDogClient(BaseAPIClient):
    """Fetches unified Server Response (APM) + Page Load (RUM) metrics from Postgres."""

    def __init__(self, api_key: str, app_key: str, pg_host: str,
                 pg_port: int, pg_user: str, pg_password: str,
                 pg_database: str, timeout: int = 10, max_retries: int = 3):
        super().__init__(api_key, timeout, max_retries)
        self.app_key = app_key
        self.pg_host = pg_host
        self.pg_port = pg_port
        self.pg_user = pg_user
        self.pg_password = pg_password
        self.pg_database = pg_database

    def get_connection(self):
        try:
            conn = psycopg2.connect(
                host=self.pg_host,
                port=self.pg_port,
                user=self.pg_user,
                password=self.pg_password,
                database=self.pg_database,
                cursor_factory=RealDictCursor,
                sslmode="prefer" if os.getenv("DB_SSL", "true").lower() == "false" else "require",
            )
            logger.debug("✅ DB connection successful")
            return conn
        except Exception as e:
            logger.error("❌ DB connection failed: %s", e, exc_info=True)
            raise

    def get_latest_metrics_postgres(
        self,
        raw_query: Optional[str] = None,
        user_input: Optional[str] = None,
    ) -> APIResponseModel:
        trace_id = str(uuid.uuid4())
        logger.info(f"[Trace {trace_id}] Received request for '{user_input}'")

        mapping = resolve_datadog_project_mapping(user_input)
        app_identifiers = (mapping.get("rum_ids", []) or []) + (mapping.get("apm_ids", []) or [])

        if not app_identifiers:
            logger.warning(f"[Trace {trace_id}] No valid Datadog IDs found for '{user_input}'")
            return APIResponseModel(
                status="error",
                errorMsg=ERROR_MSG_FOR_NO_VALID_PROJECTS,
                projectsData={},
                totalProjectCount=0,
                issueCount=None,
                failedProjects=[user_input],
                projectName_fromUser=user_input,
            )

        normalized_ids = []
        for x in app_identifiers:
            if not x:
                continue
            base = x.strip().lower()
            normalized_ids.extend([
                base,
                f"service:{base}",
                f"application:{base}",
                f"app:{base}",
                base.replace("service:", "").replace("application:", ""),
            ])
        normalized_ids = list(set(normalized_ids))

        sql = """
            WITH latest_run AS (
                SELECT MAX(created_at) AS latest_created_at
                FROM application_performance_metrics
                WHERE UPPER(source) = 'DATADOG'
            )
            SELECT 
                COALESCE(am.app_name, apm.app_identifier) AS application_name,
                ROUND(COALESCE(AVG(apm.value_ms) FILTER (
                    WHERE apm.metric_type IN ('service_latency', 'page_latency_time')
                ), 0)::numeric, 2) AS avg_p95_latency_ms,
                ROUND(COALESCE(AVG(apm.value_ms) FILTER (
                    WHERE apm.metric_type = 'page_load_time'
                ), 0)::numeric, 2) AS avg_p95_load_ms,
                MAX(apm.recorded_at) AS last_recorded
            FROM application_performance_metrics apm
            LEFT JOIN application_mappings am
                ON LOWER(REPLACE(REPLACE(am.app_identifier, 'service:', ''), 'application:', ''))
                 = LOWER(REPLACE(REPLACE(apm.app_identifier, 'service:', ''), 'application:', ''))
            WHERE UPPER(apm.source) = 'DATADOG'
              AND apm.created_at = (SELECT latest_created_at FROM latest_run)
              AND apm.percentile = 95
              AND LOWER(REPLACE(REPLACE(apm.app_identifier, 'service:', ''), 'application:', ''))
                  = ANY(%s)
            GROUP BY application_name
            ORDER BY application_name;
        """

        params = [normalized_ids]

        try:
            with self.get_connection() as conn, conn.cursor(cursor_factory=RealDictCursor) as cur:
                t0 = time.time()
                cur.execute(sql, params)
                rows = cur.fetchall()
                duration = time.time() - t0
                log_query(raw_query or user_input, sql, params, duration, trace_id, rows, cur=cur)

                if not rows:
                    zero_totals = {
                        user_input: {
                            "avg_p95_latency_ms": None,
                            "avg_p95_load_ms": 0.0,
                            "status_color": "Green",
                            "last_recorded": None,
                        }
                    }
                    return APIResponseModel(
                        status="success",
                        projectName_fromUser=user_input,
                        projectsData=zero_totals,
                        totalProjectCount=1,
                        issueCount=IssuesCountNGroup(
                            total_count_dict={
                                "average_latency_ms": 0.0,
                                "average_load_ms": 0.0,
                            },
                            project_level_counts=zero_totals,
                        ),
                        failedProjects=None,
                        errorMsg=None,
                        statusNExplanation=[
                            build_status_explanation(user_input, 0.0, 0.0),
                        ],
                    )

                total_sr = 0.0
                total_pl = 0.0
                count = len(rows)
                for r in rows:
                    # Safely convert to float with NaN/Infinity rejection and range validation
                    # Latency and load time must be >= 0 (negative values are invalid)
                    sr = safe_float(r.get("avg_p95_latency_ms"), default=0.0, min_val=0.0)
                    pl = safe_float(r.get("avg_p95_load_ms"), default=0.0, min_val=0.0)
                    total_sr += sr
                    total_pl += pl

                avg_sr = round(total_sr / count, 2) if count else None
                avg_pl = round(total_pl / count, 2) if count else None
                app_name = rows[0]["application_name"]

                aggregated = {
                    app_name: {
                        "avg_p95_latency_ms": avg_sr,
                        "avg_p95_load_ms": avg_pl,
                        "status_color": determine_status_color(avg_sr, avg_pl),
                        "last_recorded": (
                            rows[0]["last_recorded"].isoformat()
                            if rows[0]["last_recorded"]
                            else None
                        ),
                    }
                }

                return APIResponseModel(
                    status="success",
                    projectName_fromUser=user_input,
                    projectsData=aggregated,
                    totalProjectCount=len(rows),
                    issueCount=IssuesCountNGroup(
                        total_count_dict={
                            "average_latency_ms": avg_sr or 0.0,
                            "average_load_ms": avg_pl or 0.0,
                        },
                        project_level_counts=aggregated,
                    ),
                    failedProjects=None,
                    errorMsg=None,
                    statusNExplanation=[
                        build_status_explanation(app_name, avg_sr or 0.0, avg_pl or 0.0),
                    ],
                )

        except Exception as e:
            logger.error("[Trace %s] ❌ Error fetching Datadog metrics: %s", trace_id, e, exc_info=True)
            return APIResponseModel(
                status="error",
                projectName_fromUser=user_input or raw_query or "all-apps",
                projectsData={},
                totalProjectCount=0,
                issueCount=None,
                failedProjects=None,
                errorMsg=str(e),
            )
