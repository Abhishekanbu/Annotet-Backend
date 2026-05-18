#!/usr/bin/env python3
"""
Dynamic configuration loader for Datadog SQL Agent

Loads app names, synonyms, and Datadog identifiers from project_mapping.json
(single source of truth for the entire MCP server)
"""

import json
import os
import re
import logging
from typing import Dict, List
from helper_methods import truncate_list

# Initialize logger
logger = logging.getLogger(__name__)

# ============================================================================
# Static Configuration (Category Keywords)
# ============================================================================

CATEGORY_KEYWORDS = {
    "APP_SPECIFIC": [
        "for", "of", "in", "specific", "only", "cptk", "ewallet", "payment",
        "cmdm", "fatpipe", "message bridge", "crm", "tso", "sso", "teachables"
    ],
    "METRIC_DISCOVERY": [
        "how many", "total", "count", "list", "show", "all",
        "what", "which", "available", "exists"
    ],
    "PERFORMANCE_ANALYSIS": [
        "slow", "fast", "performance", "latency", "speed",
        "high", "low", "worst", "best", "average", "median",
        "p50", "p75", "p90", "p95", "p99", "percentile"
    ],
    "TIME_BASED": [
        "last", "past", "days", "weeks", "months", "today",
        "yesterday", "daily", "weekly", "monthly", "trend",
        "over time", "time series", "historical"
    ],
    "RUM_APM_COMPARISON": [
        "frontend", "backend", "browser", "server", "client",
        "user", "service", "api", "page", "rum", "apm",
        "comparison", "compare", "vs", "versus", "difference"
    ]
}

METRIC_TYPE_KEYWORDS = {
    "page_load_time": [
        "page load", "page loading", "load time", "startup",
        "initial load", "page startup", "frontend load"
    ],
    "page_latency_time": [
        "page latency", "page response", "page speed",
        "frontend latency", "browser latency", "client latency"
    ],
    "service_latency": [
        "service latency", "backend latency", "api latency",
        "server latency", "service response", "backend response"
    ]
}

# ============================================================================
# LLM Provider Configuration (for SQL Query Generation)
# ============================================================================

# Default LLM Provider — defaults to openai, override via LLM_PROVIDER env var (e.g. "gemini")
DEFAULT_LLM_PROVIDER = os.getenv("LLM_PROVIDER", "openai")

# Model defaults for each provider
LLM_MODEL_DEFAULTS = {
    "openai": "gpt-4.1",
    "gemini": "gemini-2.5-flash"
}

# Available models for each provider
LLM_MODEL_OPTIONS = {
    "openai": [
        "gpt-4.1",       # Most capable OpenAI model
        "gpt-4.1-mini"   # Faster, cheaper OpenAI model
    ],
    "gemini": [
        "gemini-2.5-pro",   # Advanced reasoning, complex queries
        "gemini-2.5-flash"  # Fast, optimized for speed (DEFAULT)
    ]
}

# LLM Generation Parameters (applies to both providers)
LLM_TEMPERATURE = 0.1       # Low temperature for deterministic SQL generation
LLM_MAX_TOKENS = 8000       # Maximum tokens for SQL query response (increased from 2000 to fix Gemini truncation)
LLM_TIMEOUT_SECONDS = 45    # API call timeout (increased from 30s for Gemini latency)

# Models that don't support temperature parameter (e.g., GPT-5 family)
MODELS_WITHOUT_TEMPERATURE = ["gpt-5"]  # Prefix match: gpt-5, gpt-5-turbo, etc.

# Provider-specific endpoints
GEMINI_LOCATION = "us-central1"         # Vertex AI region
GEMINI_API_VERSION = "v1"               # Vertex AI API version

# ============================================================================
# Performance Thresholds (Color Coding) — Separate APM vs RUM
# ============================================================================
# APM (Backend Services) and RUM (Frontend Pages) have fundamentally different
# latency profiles. DB data proves:
#   - service_latency avg: 524ms, median: 4ms, P95: 859ms
#   - page_load_time avg: 5,368ms, median: 3,826ms, P95: 14,565ms
# Using a single threshold (e.g., 2500ms) means ALL APM services appear "Green"
# even when slow, and ALL RUM pages appear "Red" even when acceptable.

# APM (Backend Services) — services should respond fast
APM_THRESHOLD_RED_MS = 500       # Service avg latency > 500ms = Red (critical)
APM_THRESHOLD_YELLOW_MS = 300    # Service avg latency > 300ms = Yellow (warning)
# Green: ≤ 300ms

# RUM (Frontend Pages) — pages are inherently slower (DOM, assets, network)
RUM_THRESHOLD_RED_MS = 4000      # Page load > 4000ms = Red (critical)
RUM_THRESHOLD_YELLOW_MS = 2500   # Page load > 2500ms = Yellow (warning)
# Green: ≤ 2500ms

# Legacy aliases (backward compatibility for any external references)
PERFORMANCE_THRESHOLD_RED_MS = RUM_THRESHOLD_RED_MS
PERFORMANCE_THRESHOLD_YELLOW_MS = RUM_THRESHOLD_YELLOW_MS

# NOTE: PROMPT_SYNONYMS_TEXT was removed in refactoring (2025-11-28)
# Synonym handling is now done via query_library.json examples and LLM's built-in understanding
# The prompts in the SQL agents embed domain-specific patterns directly

# ============================================================================
# Dynamic Configuration (Loaded from project_mapping.json)
# ============================================================================

def load_datadog_config_from_project_mapping(project_mapping_path: str = None) -> Dict:
    """
    Load Datadog-specific configuration from project_mapping.json

    Returns:
        dict with keys:
        - 'KNOWN_APP_NAMES': {canonical_name: [synonyms]}
        - 'DATADOG_RUM_IDS': [list of UUIDs]
        - 'DATADOG_APM_IDS': [list of service identifiers]
    """
    if project_mapping_path is None:
        # Default path (relative to this file)
        project_mapping_path = os.path.join(
            os.path.dirname(__file__),
            '..',
            'data',
            'project_mapping.json'
        )

    project_mapping_path = os.path.abspath(project_mapping_path)

    if not os.path.exists(project_mapping_path):
        raise FileNotFoundError(
            f"project_mapping.json not found at: {project_mapping_path}\n"
            f"Ensure file exists in src/data/ directory"
        )

    with open(project_mapping_path, 'r', encoding='utf-8') as f:
        project_mapping = json.load(f)

    # Build KNOWN_APP_NAMES from project_mapping.json
    known_app_names = {}
    datadog_rum_ids = []
    datadog_apm_ids = []

    for project_key, project_data in project_mapping.items():
        # Extract synonyms (user-friendly names)
        synonyms = project_data.get('synonyms', [])
        if synonyms:
            # Use first synonym as canonical name, rest as alternatives
            canonical = synonyms[0].replace('/', '_').replace('-', '_').lower()
            known_app_names[canonical] = synonyms

        # Extract Datadog RUM IDs (UUIDs for frontend apps)
        rum_ids = project_data.get('datadog_rum')
        if rum_ids and rum_ids != 'null' and isinstance(rum_ids, str):
            datadog_rum_ids.extend([rid.strip() for rid in rum_ids.split(',') if rid.strip()])

        # Extract Datadog APM IDs (service identifiers for backend)
        apm_ids = project_data.get('datadog_apm')
        if apm_ids and apm_ids != 'null' and isinstance(apm_ids, str):
            datadog_apm_ids.extend([aid.strip() for aid in apm_ids.split(',') if aid.strip()])

    return {
        'KNOWN_APP_NAMES': known_app_names,
        'DATADOG_RUM_IDS': list(set(datadog_rum_ids)),  # Remove duplicates
        'DATADOG_APM_IDS': list(set(datadog_apm_ids))   # Remove duplicates
    }

# ============================================================================
# Initialize on Import
# ============================================================================

# Load dynamic config (will be used by SQL Agent)
_dynamic_config = load_datadog_config_from_project_mapping()
KNOWN_APP_NAMES = _dynamic_config['KNOWN_APP_NAMES']
DATADOG_RUM_IDS = _dynamic_config['DATADOG_RUM_IDS']
DATADOG_APM_IDS = _dynamic_config['DATADOG_APM_IDS']

# Statistics
def print_config_stats():
    """Log configuration statistics"""
    logger.info("=" * 80)
    logger.info("📊 DATADOG SQL AGENT - CONFIGURATION STATISTICS")
    logger.info("=" * 80)
    logger.info(f"Total Datadog apps: {len(KNOWN_APP_NAMES)}")
    logger.info(f"Total app name synonyms: {sum(len(syns) for syns in KNOWN_APP_NAMES.values())}")
    logger.info(f"Total RUM app IDs: {len(DATADOG_RUM_IDS)}")
    logger.info(f"Total APM service IDs: {len(DATADOG_APM_IDS)}")
    logger.info("")

# ============================================================================
# Smart Router - Simple Query Detection
# ============================================================================

def is_simple_query(user_query: str) -> bool:
    """
    Determine if query can use static SQL (no LLM needed).
    Uses phrase-based detection for accuracy.

    Simple queries (return True - use static SQL):
    - "performance of CPTK"
    - "latency for CMDM"
    - "how is SFDC performing"
    - "show load times for Bookfairs"
    - "current performance status"
    - "most recent performance" (NOT a ranking query)
    - "p95 latency for CPTK"

    Complex queries (return False - use LLM):
    - "performance trend last 7 days" → time-based
    - "compare CPTK vs CMDM" → comparison
    - "top 10 slowest apps" → ranking
    - "apps with latency > 2000ms" → threshold
    - "most vulnerable packages" → ranking (most + adjective)

    Returns:
        True = Use static query (fast path)
        False = Use LLM query generation (flexible path)
    """
    query_lower = user_query.lower()

    # ============================================
    # COMPLEX PATTERNS (require LLM) - return False
    # ============================================

    # 1. Time-based phrases (explicit time ranges require LLM)
    time_patterns = [
        r'last\s+\d+\s+days?',      # "last 7 days"
        r'past\s+\d+\s+days?',      # "past 7 days"
        r'last\s+\d+\s+weeks?',     # "last 2 weeks"
        r'past\s+\d+\s+weeks?',
        r'last\s+\d+\s+months?',
        r'since\s+\w+',             # "since January"
        r'\d+\s+days?\s+ago',       # "30 days ago"
        r'this\s+week',
        r'this\s+month',
        r'this\s+year',
    ]

    # 2. Comparison patterns
    comparison_patterns = [
        r'\bvs\b',                   # "CPTK vs CMDM"
        r'\bversus\b',
        r'compare\s+\w+',           # "compare CPTK"
        r'between\s+\w+\s+and\s+\w+',  # "between CPTK and CMDM"
    ]

    # 3. Ranking patterns
    # NOTE: "most recent" and "most current" are NOT ranking queries - they're simple
    ranking_patterns = [
        r'top\s+\d+',               # "top 10 projects"
        r'bottom\s+\d+',
        r'best\s+\d+',
        r'worst\s+\d+',
        # "most X" but NOT "most recent/current/latest" - those are simple
        r'most\s+(?!recent|current|latest)\w+',  # "most vulnerable" but not "most recent"
        r'least\s+\w+',
        r'slowest\s+\d*',           # "slowest" or "slowest 10"
        r'fastest\s+\d*',
    ]

    # 4. Threshold patterns
    threshold_patterns = [
        r'more\s+than\s+\d+',       # "more than 10 bugs"
        r'less\s+than\s+\d+',
        r'greater\s+than',
        r'fewer\s+than',
        r'above\s+\d+',
        r'below\s+\d+',
        r'exceeds?\s+\d+',
        r'over\s+\d+\s*(?:ms|milliseconds?|seconds?)',  # "over 2000ms"
        r'under\s+\d+\s*(?:ms|milliseconds?|seconds?)',
    ]

    # 5. Aggregation patterns that need LLM
    aggregation_patterns = [
        r'group\s+by',              # "group by severity"
        r'breakdown\s+by',          # "breakdown by service"
        r'per\s+(?:day|week|month|service|app)',  # "per day", "per service"
        r'by\s+(?:day|week|month)',  # "by day"
    ]

    # 6. Multiple projects (comma or semicolon separated)
    if re.search(r'\w+\s*[,;]\s*\w+', query_lower):
        # Check if it looks like project list: "CPTK, CMDM, SFDC"
        return False  # Complex - multiple projects

    # 7. Complex keywords that always need LLM
    complex_keywords = [
        'trend', 'trends', 'trending',
        'history', 'historical',
        'rank', 'ranking', 'ranked',
        'percentile',
        'daily', 'weekly', 'monthly', 'yearly',
        'distribution',
        'correlation',
        'anomaly', 'anomalies',
        'spike', 'spikes',
        'degradation',
    ]

    # Check all patterns
    all_patterns = time_patterns + comparison_patterns + ranking_patterns + threshold_patterns + aggregation_patterns

    for pattern in all_patterns:
        if re.search(pattern, query_lower):
            return False  # Complex query - use LLM

    for keyword in complex_keywords:
        if keyword in query_lower:
            return False  # Complex query - use LLM

    # ============================================
    # SIMPLE PATTERNS (use static SQL) - return True
    # ============================================
    # - "performance of CPTK"
    # - "latency for CMDM"
    # - "show load times"
    # - "current status"
    # - "how is X performing"
    # - "p95 latency"
    # - "most recent data"
    # - "latest performance"

    return True  # Simple query - use static SQL


def is_simple_multi_project_query(user_query: str) -> bool:
    """
    Determine if query is a multi-project comparison that can use static SQL.

    Multi-project static queries (return True - use static SQL):
    - "compare CMDM vs SFDC performance"
    - "SFDC; CMDM; CPTK latency"
    - "performance of CMDM and SFDC"
    - "CMDM, SFDC load times"

    Complex multi-project queries (return False - use LLM):
    - "compare CMDM vs SFDC last 7 days" → has date filter
    - "CMDM vs SFDC performance trend" → time-based
    - "compare all 10 projects" → too many projects (>5)
    - "top 10 slowest applications" → ranking without specific projects

    Args:
        user_query: Natural language query string

    Returns:
        True = Use static multi-project query (fast path)
        False = Use LLM query generation (flexible path)
    """
    query_lower = user_query.lower()

    # ============================================
    # STEP 1: Check for multi-project patterns
    # Must match at least one of these to be considered multi-project
    # ============================================
    multi_project_patterns = [
        r'\bvs\.?\b',                           # "CMDM vs SFDC"
        r'\bversus\b',                          # "CMDM versus SFDC"
        r'compare\s+\w+',                       # "compare CMDM"
        r'between\s+\w+\s+and\s+\w+',           # "between CMDM and SFDC"
        r'\w+\s*[,;]\s*\w+',                    # "CMDM, SFDC" or "CMDM; SFDC"
        r'\w+\s+and\s+\w+\s+(?:performance|latency|load|speed)',  # "CMDM and SFDC performance"
    ]

    is_multi_project = False
    for pattern in multi_project_patterns:
        if re.search(pattern, query_lower):
            is_multi_project = True
            break

    if not is_multi_project:
        return False  # Not a multi-project query

    # ============================================
    # STEP 2: EXCLUSION - Date/time patterns (require LLM)
    # ============================================
    time_exclusion_patterns = [
        r'last\s+\d+\s+days?',              # "last 7 days"
        r'past\s+\d+\s+days?',              # "past 7 days"
        r'last\s+\d+\s+weeks?',             # "last 2 weeks"
        r'past\s+\d+\s+weeks?',
        r'last\s+\d+\s+months?',
        r'since\s+\w+',                     # "since January"
        r'\d+\s+days?\s+ago',               # "30 days ago"
        r'this\s+week',
        r'this\s+month',
        r'this\s+year',
        r'in\s+\d{4}',                      # "in 2024"
        r'(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*\s+\d{4}',  # "January 2024"
    ]

    for pattern in time_exclusion_patterns:
        if re.search(pattern, query_lower):
            return False  # Has date filter - use LLM

    # ============================================
    # STEP 3: EXCLUSION - Time-related keywords
    # ============================================
    time_keywords = [
        'trend', 'trends', 'trending',
        'historical', 'history',
        'daily', 'weekly', 'monthly', 'yearly',
        'over time', 'time series',
        'degradation', 'improvement',
        'spike', 'spikes',
    ]

    for keyword in time_keywords:
        if keyword in query_lower:
            return False  # Time-based query - use LLM

    # ============================================
    # STEP 4: EXCLUSION - Ranking without specific projects
    # ============================================
    ranking_patterns = [
        r'top\s+\d+',                       # "top 10 slowest apps"
        r'bottom\s+\d+',
        r'worst\s+\d+',
        r'best\s+\d+',
        r'slowest\s+\d*\s*(?:apps?|applications?|projects?)?',
        r'fastest\s+\d*\s*(?:apps?|applications?|projects?)?',
    ]

    for pattern in ranking_patterns:
        if re.search(pattern, query_lower):
            return False  # Ranking query - use LLM

    # ============================================
    # STEP 5: Count projects mentioned (max 5 for static path)
    # ============================================
    # Extract potential project names from the query
    # Look for patterns like "CMDM vs SFDC" or "CMDM; SFDC; CPTK"

    # Split by common separators
    import re as _re
    potential_projects = _re.split(r'[;,]|\s+vs\.?\s+|\s+versus\s+|\s+and\s+', query_lower)

    # Filter to likely project names (alphanumeric, 2-20 chars)
    project_candidates = []
    for p in potential_projects:
        p = p.strip()
        # Remove common words
        skip_words = {'compare', 'performance', 'latency', 'load', 'times', 'speed',
                      'status', 'show', 'get', 'what', 'are', 'the', 'for', 'in', 'of',
                      'between', 'how', 'is', ''}
        if p and p not in skip_words and len(p) >= 2 and len(p) <= 30:
            project_candidates.append(p)

    # If more than 5 projects, use LLM (too complex for static)
    if len(project_candidates) > 5:
        return False  # Too many projects - use LLM

    # ============================================
    # STEP 6: Multi-project, no exclusions - use static SQL
    # ============================================
    return True


# ============================================================================
# Static SQL Query Template
# ============================================================================

# Static query: 30 days, 4-day bucket aggregation, ~8 periods
# FIX 2026-02-03: Changed from daily grouping to 4-day buckets for meaningful MIN/AVG/MAX variation
# Pre-aggregated data (1 record/day/service) caused identical MIN/AVG/MAX when grouped daily
STATIC_QUERY_DATADOG = """
SELECT
  FLOOR((DATE(recorded_at) - (CURRENT_DATE - INTERVAL '30 days')::date) / 4)::int AS period,
  MIN(DATE(recorded_at)) AS period_start,
  MAX(DATE(recorded_at)) AS period_end,
  app_identifier,

  -- APM Latency Metrics (service_latency)
  ROUND(CAST(AVG(CASE WHEN metric_type = 'service_latency' THEN value_ms END) AS NUMERIC), 2) AS avg_latency_ms,
  ROUND(CAST(MIN(CASE WHEN metric_type = 'service_latency' THEN value_ms END) AS NUMERIC), 2) AS min_latency_ms,
  ROUND(CAST(MAX(CASE WHEN metric_type = 'service_latency' THEN value_ms END) AS NUMERIC), 2) AS max_latency_ms,
  -- FIX C2: Use pre-aggregated P95 (percentile=95 column) instead of PERCENTILE_CONT (P95-of-P95s)
  COALESCE(
    ROUND(CAST(AVG(CASE WHEN metric_type = 'service_latency' AND percentile = 95 THEN value_ms END) AS NUMERIC), 2),
    ROUND(CAST(AVG(CASE WHEN metric_type = 'service_latency' THEN value_ms END) AS NUMERIC), 2)
  ) AS p95_latency_ms,

  -- RUM Load Metrics (page_load_time ONLY — matches card's getDailyLatencyTrend CTE)
  -- Excluding page_latency_time prevents dilution that causes card vs chat status mismatch
  ROUND(CAST(AVG(CASE WHEN metric_type = 'page_load_time' THEN value_ms END) AS NUMERIC), 2) AS average_load_ms,
  ROUND(CAST(MIN(CASE WHEN metric_type = 'page_load_time' THEN value_ms END) AS NUMERIC), 2) AS min_load_ms,
  ROUND(CAST(MAX(CASE WHEN metric_type = 'page_load_time' THEN value_ms END) AS NUMERIC), 2) AS max_load_ms,
  COALESCE(
    ROUND(CAST(AVG(CASE WHEN metric_type = 'page_load_time' AND percentile = 95 THEN value_ms END) AS NUMERIC), 2),
    ROUND(CAST(AVG(CASE WHEN metric_type = 'page_load_time' THEN value_ms END) AS NUMERIC), 2)
  ) AS p95_load_ms,

  -- NEW: Error Rate (CRITICAL for reliability)
  ROUND(CAST(AVG(CASE WHEN metric_type = 'error_rate' THEN value_rate END) AS NUMERIC), 4) AS avg_error_rate,
  ROUND(CAST(MAX(CASE WHEN metric_type = 'error_rate' THEN value_rate END) AS NUMERIC), 4) AS max_error_rate,

  -- NEW: Throughput (RPS)
  ROUND(CAST(AVG(CASE WHEN metric_type = 'requests_per_second' THEN value_reqs END) AS NUMERIC), 2) AS avg_rps,
  ROUND(CAST(MAX(CASE WHEN metric_type = 'requests_per_second' THEN value_reqs END) AS NUMERIC), 2) AS max_rps,

  -- Data Points (keep per user request, optional metadata)
  COUNT(*) AS data_points

FROM public.application_performance_metrics
WHERE source = 'DATADOG'
  AND recorded_at >= CURRENT_DATE - INTERVAL '30 days'
  AND (
    (metric_type = 'service_latency' AND LOWER(app_identifier) = ANY({apm_ids}::text[]))
    OR (metric_type IN ('page_load_time', 'page_latency_time') AND LOWER(app_identifier) = ANY({rum_ids}::text[]))
    OR (metric_type = 'error_rate' AND LOWER(app_identifier) = ANY({apm_ids}::text[]))
    OR (metric_type = 'requests_per_second' AND LOWER(app_identifier) = ANY({apm_ids}::text[]))
  )
GROUP BY period, app_identifier

UNION ALL

-- FIX C2+C5: OVERALL_AVERAGE uses daily-then-median approach (matching client hero metric)
-- Computes daily AVG(percentile=95) per day, then takes MEDIAN across days (outlier-resistant)
SELECT
  -1 AS period,
  MIN(d.day) AS period_start,
  MAX(d.day) AS period_end,
  'OVERALL_AVERAGE' AS app_identifier,
  ROUND(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY d.daily_avg_latency)::numeric, 2) AS avg_latency_ms,
  ROUND(MIN(d.daily_min_latency)::numeric, 2) AS min_latency_ms,
  ROUND(MAX(d.daily_max_latency)::numeric, 2) AS max_latency_ms,
  ROUND(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY d.daily_p95_latency)::numeric, 2) AS p95_latency_ms,
  ROUND(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY d.daily_avg_load)::numeric, 2) AS average_load_ms,
  ROUND(MIN(d.daily_min_load)::numeric, 2) AS min_load_ms,
  ROUND(MAX(d.daily_max_load)::numeric, 2) AS max_load_ms,
  ROUND(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY d.daily_p95_load)::numeric, 2) AS p95_load_ms,
  ROUND(AVG(d.daily_avg_error_rate)::numeric, 4) AS avg_error_rate,
  ROUND(MAX(d.daily_max_error_rate)::numeric, 4) AS max_error_rate,
  ROUND(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY d.daily_avg_rps)::numeric, 2) AS avg_rps,
  ROUND(MAX(d.daily_max_rps)::numeric, 2) AS max_rps,
  SUM(d.daily_data_points)::bigint AS data_points
FROM (
  SELECT
    DATE(recorded_at) AS day,
    AVG(CASE WHEN metric_type = 'service_latency' THEN value_ms END) AS daily_avg_latency,
    MIN(CASE WHEN metric_type = 'service_latency' THEN value_ms END) AS daily_min_latency,
    MAX(CASE WHEN metric_type = 'service_latency' THEN value_ms END) AS daily_max_latency,
    COALESCE(
      AVG(CASE WHEN metric_type = 'service_latency' AND percentile = 95 THEN value_ms END),
      AVG(CASE WHEN metric_type = 'service_latency' THEN value_ms END)
    ) AS daily_p95_latency,
    -- RUM: Use page_load_time ONLY (matching card's getDailyLatencyTrend CTE which filters page_load_time only)
    -- Including page_latency_time dilutes the value and causes card vs chat status mismatch
    AVG(CASE WHEN metric_type = 'page_load_time' THEN value_ms END) AS daily_avg_load,
    MIN(CASE WHEN metric_type = 'page_load_time' THEN value_ms END) AS daily_min_load,
    MAX(CASE WHEN metric_type = 'page_load_time' THEN value_ms END) AS daily_max_load,
    COALESCE(
      AVG(CASE WHEN metric_type = 'page_load_time' AND percentile = 95 THEN value_ms END),
      AVG(CASE WHEN metric_type = 'page_load_time' THEN value_ms END)
    ) AS daily_p95_load,
    AVG(CASE WHEN metric_type = 'error_rate' THEN value_rate END) AS daily_avg_error_rate,
    MAX(CASE WHEN metric_type = 'error_rate' THEN value_rate END) AS daily_max_error_rate,
    AVG(CASE WHEN metric_type = 'requests_per_second' THEN value_reqs END) AS daily_avg_rps,
    MAX(CASE WHEN metric_type = 'requests_per_second' THEN value_reqs END) AS daily_max_rps,
    COUNT(*) AS daily_data_points
  FROM public.application_performance_metrics
  WHERE source = 'DATADOG'
    AND recorded_at >= CURRENT_DATE - INTERVAL '7 days'
    AND (
      (metric_type = 'service_latency' AND LOWER(app_identifier) = ANY({apm_ids}::text[]))
      OR (metric_type IN ('page_load_time', 'page_latency_time') AND LOWER(app_identifier) = ANY({rum_ids}::text[]))
      OR (metric_type = 'error_rate' AND LOWER(app_identifier) = ANY({apm_ids}::text[]))
      OR (metric_type = 'requests_per_second' AND LOWER(app_identifier) = ANY({apm_ids}::text[]))
    )
  GROUP BY DATE(recorded_at)
  ORDER BY day DESC
  LIMIT 7
) d

ORDER BY period DESC, app_identifier;
"""


def build_static_datadog_query(apm_ids: List[str], rum_ids: List[str]) -> str:
    """
    Build static Datadog query with injected project IDs.

    Args:
        apm_ids: List of APM service identifiers (e.g., ['cmdm-api', 'ewallet-2'])
        rum_ids: List of RUM IDs (UUIDs like ['7dc7d8b8-e6fc-4f01-afb4-cde36d93beef'])

    Returns:
        Executable SQL query string (30 days, daily aggregation, ~30 rows)

    Note:
        Includes BOTH formats for APM IDs to handle inconsistent data:
        - 'service:name' (DB format)
        - 'name' (raw format)
    """
    # Format APM IDs - include BOTH with and without 'service:' prefix
    formatted_apm = []
    for aid in apm_ids:
        aid_lower = aid.lower().strip()
        if aid_lower and aid_lower != 'null':
            if aid_lower.startswith('service:'):
                # Already has prefix - add both formats
                formatted_apm.append(f"'{aid_lower}'")
                formatted_apm.append(f"'{aid_lower.replace('service:', '')}'")
            else:
                # No prefix - add both formats
                formatted_apm.append(f"'{aid_lower}'")
                formatted_apm.append(f"'service:{aid_lower}'")

    # Format RUM IDs - UUIDs, just lowercase
    formatted_rum = []
    for rid in rum_ids:
        rid_lower = rid.lower().strip()
        if rid_lower and rid_lower != 'null':
            formatted_rum.append(f"'{rid_lower}'")

    # Dedupe while preserving order
    formatted_apm = list(dict.fromkeys(formatted_apm))

    apm_array = "ARRAY[" + ", ".join(formatted_apm) + "]" if formatted_apm else "ARRAY[]"
    rum_array = "ARRAY[" + ", ".join(formatted_rum) + "]" if formatted_rum else "ARRAY[]"

    return STATIC_QUERY_DATADOG.format(apm_ids=apm_array, rum_ids=rum_array)


# ============================================================================
# Multi-Project Static SQL Query Template
# ============================================================================
# Used for comparison queries like "compare CMDM vs SFDC performance"
# Returns aggregated metrics per project with status color

STATIC_QUERY_DATADOG_MULTI_PROJECT = """
SELECT
  week_start,
  project_name,
  app_identifier,
  ROUND(avg_latency_ms::NUMERIC, 2) AS avg_latency_ms,
  ROUND(min_latency_ms::NUMERIC, 2) AS min_latency_ms,
  ROUND(max_latency_ms::NUMERIC, 2) AS max_latency_ms,
  ROUND(p95_latency_ms::NUMERIC, 2) AS p95_latency_ms,
  ROUND(avg_load_ms::NUMERIC, 2) AS avg_load_ms,
  ROUND(avg_error_rate::NUMERIC, 4) AS avg_error_rate,
  ROUND(max_error_rate::NUMERIC, 4) AS max_error_rate,
  ROUND(avg_rps::NUMERIC, 2) AS avg_rps,
  ROUND(max_rps::NUMERIC, 2) AS max_rps,
  data_points,
  services_count,
  status
FROM (
  SELECT
    TO_CHAR(DATE_TRUNC('week', recorded_at), 'YYYY-MM-DD') AS week_start,
    CASE {case_when_clauses} END AS project_name,
    app_identifier,
    AVG(CASE WHEN metric_type = 'service_latency' THEN value_ms END) AS avg_latency_ms,
    MIN(CASE WHEN metric_type = 'service_latency' THEN value_ms END) AS min_latency_ms,
    MAX(CASE WHEN metric_type = 'service_latency' THEN value_ms END) AS max_latency_ms,
    -- FIX C2: Use pre-aggregated P95 instead of PERCENTILE_CONT (P95-of-P95s)
    COALESCE(
      AVG(CASE WHEN metric_type = 'service_latency' AND percentile = 95 THEN value_ms END),
      AVG(CASE WHEN metric_type = 'service_latency' THEN value_ms END)
    ) AS p95_latency_ms,
    AVG(CASE WHEN metric_type IN ('page_load_time', 'page_latency_time') THEN value_ms END) AS avg_load_ms,
    AVG(CASE WHEN metric_type = 'error_rate' THEN value_rate END) AS avg_error_rate,
    MAX(CASE WHEN metric_type = 'error_rate' THEN value_rate END) AS max_error_rate,
    AVG(CASE WHEN metric_type = 'requests_per_second' THEN value_reqs END) AS avg_rps,
    MAX(CASE WHEN metric_type = 'requests_per_second' THEN value_reqs END) AS max_rps,
    COUNT(*) AS data_points,
    COUNT(DISTINCT app_identifier) AS services_count,
    CASE
      WHEN AVG(CASE WHEN metric_type = 'service_latency' THEN value_ms END) > {apm_threshold_red}
        OR AVG(CASE WHEN metric_type IN ('page_load_time','page_latency_time') THEN value_ms END) > {rum_threshold_red}
        THEN 'Red'
      WHEN AVG(CASE WHEN metric_type = 'service_latency' THEN value_ms END) > {apm_threshold_yellow}
        OR AVG(CASE WHEN metric_type IN ('page_load_time','page_latency_time') THEN value_ms END) > {rum_threshold_yellow}
        THEN 'Yellow'
      ELSE 'Green'
    END AS status
  FROM public.application_performance_metrics
  WHERE source = 'DATADOG'
    AND recorded_at >= NOW() - INTERVAL '30 days'
    AND (
      ({where_clause})
      OR (metric_type = 'error_rate' AND ({where_clause}))
      OR (metric_type = 'requests_per_second' AND ({where_clause}))
    )
  GROUP BY DATE_TRUNC('week', recorded_at), (CASE {case_when_clauses} END), app_identifier
) subquery
WHERE project_name IS NOT NULL
ORDER BY week_start DESC, project_name, app_identifier;
"""


def build_static_datadog_multi_query(project_configs: List[Dict]) -> str:
    """
    Build static Datadog multi-project comparison query.

    Args:
        project_configs: List of project configuration dicts, each containing:
            - name: Display name for the project (e.g., "CMDM", "SFDC")
            - apm_ids: List of APM service identifiers
            - rum_ids: List of RUM UUIDs

        Example:
            [
                {"name": "CMDM", "apm_ids": ["cmdm-api", "cmdm-worker"], "rum_ids": []},
                {"name": "SFDC", "apm_ids": ["crmbf-api"], "rum_ids": ["uuid-..."]}
            ]

    Returns:
        Executable SQL query string with per-project breakdown and status

    Note:
        - Uses CASE WHEN with LIKE patterns for app_identifier matching
        - APM uses service name patterns (e.g., LIKE '%cmdm%')
        - RUM uses exact UUID matching
        - Returns status color (Red/Yellow/Green) per project based on P95 latency
    """
    if not project_configs or len(project_configs) < 2:
        raise ValueError("Multi-project query requires at least 2 projects")

    # Build CASE WHEN clauses for project identification
    case_clauses = []
    where_conditions = []

    for config in project_configs:
        project_name = config.get('name', 'UNKNOWN')
        apm_ids = config.get('apm_ids', [])
        rum_ids = config.get('rum_ids', [])

        if not apm_ids and not rum_ids:
            logger.warning(f"No IDs found for project {project_name}, skipping")
            continue

        # Build LIKE patterns for APM and exact matches for RUM
        like_patterns = []

        # APM: Use LIKE patterns based on service names
        for apm_id in apm_ids:
            apm_id_lower = apm_id.lower().strip()
            if apm_id_lower and apm_id_lower != 'null':
                # Extract base name (remove 'service:' prefix if present)
                base_name = apm_id_lower.replace('service:', '')
                # Use first significant part for pattern matching
                # e.g., "cmdm-org-wrapper" -> use "cmdm"
                parts = base_name.split('-')
                if parts:
                    pattern_base = parts[0]
                    if len(pattern_base) >= 3:  # Only use patterns with 3+ chars
                        like_patterns.append(f"LOWER(app_identifier) LIKE '%{pattern_base}%'")

        # RUM: Use exact matching for UUIDs
        for rum_id in rum_ids:
            rum_id_lower = rum_id.lower().strip()
            if rum_id_lower and rum_id_lower != 'null':
                like_patterns.append(f"LOWER(app_identifier) = '{rum_id_lower}'")

        # Deduplicate patterns
        like_patterns = list(dict.fromkeys(like_patterns))

        if like_patterns:
            combined_pattern = " OR ".join(like_patterns)
            case_clauses.append(f"WHEN ({combined_pattern}) THEN '{project_name}'")
            where_conditions.append(f"({combined_pattern})")

    if len(case_clauses) < 2:
        raise ValueError("Need at least 2 valid projects with IDs for comparison")

    # Assemble the final query
    case_when_clauses = "\n    ".join(case_clauses)
    where_clause = " OR ".join(where_conditions)

    return STATIC_QUERY_DATADOG_MULTI_PROJECT.format(
        case_when_clauses=case_when_clauses,
        where_clause=where_clause,
        apm_threshold_red=APM_THRESHOLD_RED_MS,
        apm_threshold_yellow=APM_THRESHOLD_YELLOW_MS,
        rum_threshold_red=RUM_THRESHOLD_RED_MS,
        rum_threshold_yellow=RUM_THRESHOLD_YELLOW_MS
    )


def get_performance_status(median_latency_ms: float, metric_type: str = 'service_latency') -> dict:
    """
    Status determination for Datadog performance metrics.

    Uses metric-type-aware thresholds:
    - APM (service_latency): Red > 500ms, Yellow > 300ms, Green ≤ 300ms
    - RUM (page_load_time, page_latency_time): Red > 4000ms, Yellow > 2500ms, Green ≤ 2500ms

    Args:
        median_latency_ms: Latency value in milliseconds
        metric_type: 'service_latency' (APM) or 'page_load_time'/'page_latency_time' (RUM)

    Returns:
        dict with 'status' and 'explanation' keys
    """
    if median_latency_ms is None:
        return {"status": "Unknown", "explanation": "No performance data available"}

    if metric_type == 'service_latency':
        red, yellow = APM_THRESHOLD_RED_MS, APM_THRESHOLD_YELLOW_MS
        label = "service"
    else:
        red, yellow = RUM_THRESHOLD_RED_MS, RUM_THRESHOLD_YELLOW_MS
        label = "page"

    if median_latency_ms > red:
        return {
            "status": "Red",
            "explanation": f"Critical: {label.title()} latency {median_latency_ms:.0f}ms exceeds {red}ms threshold"
        }
    elif median_latency_ms > yellow:
        return {
            "status": "Yellow",
            "explanation": f"Warning: {label.title()} latency {median_latency_ms:.0f}ms exceeds {yellow}ms threshold"
        }
    else:
        return {
            "status": "Green",
            "explanation": f"Good: {label.title()} latency {median_latency_ms:.0f}ms within acceptable range"
        }


if __name__ == '__main__':
    logging.basicConfig(level=logging.INFO, format='%(message)s')
    print_config_stats()
    logger.info("\nSample Known App Names:")
    for i, (canonical, synonyms) in enumerate(list(KNOWN_APP_NAMES.items())[:5]):
        logger.info(f"  {canonical}: {truncate_list(synonyms)}")
