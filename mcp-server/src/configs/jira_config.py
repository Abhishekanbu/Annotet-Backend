#!/usr/bin/env python3
"""
Jira SQL Agent Configuration

Provides static SQL queries and routing logic for bug/defect tracking.
Follows the proven Snyk/SonarQube pattern with:
- Smart router for phrase-based query detection
- Static SQL queries for hardcoded bypass (single and multi-project)
- EXACT suffix LIKE pattern matching for app_identifier (format: tenant:{uuid}:project:{KEY})
  Pattern: '%:project:{key}' ensures only exact project matches
- Status thresholds matching jira_api.py logic (Red/Yellow/Green)
- Dynamic KNOWN_APP_NAMES loaded from project_mapping.json
"""

import os
import json
import logging
from typing import List, Dict, Optional

logger = logging.getLogger(__name__)


# =============================================================================
# Data Freshness Configuration
# =============================================================================

# Threshold for database data freshness (in days)
# If data is older than this threshold, system falls back to Jira REST API
# User requirement: 90 days (changed from 30 days on 2026-02-06)
JIRA_DATA_FRESHNESS_THRESHOLD_DAYS = 90


# =============================================================================
# Mode Detection Keywords (CONSOLIDATED - 2 Modes Only)
# =============================================================================

# Simplified mode detection: JIRA vs SPRINT (binary choice)
MODE_KEYWORDS = {
    # Mode 1: JIRA - All bug/defect queries (replaces: default, severity, qa_vs_prod, trend, issue_detail)
    'jira': [
        'bug', 'bugs', 'defect', 'defects', 'issue', 'issues',
        'critical', 'blocker', 'major', 'high', 'medium', 'low',
        'qa', 'prod', 'production', 'uat', 'environment',
        'functional quality', 'functional defects'
    ],

    # Mode 2: SPRINT - Sprint/agile performance queries (replaces: sprint_health, story_tracking)
    'sprint': [
        'sprint', 'velocity', 'story', 'stories', 'commitment',
        'iteration', 'completed work', 'category breakdown',
        'agile', 'scrum', 'story points', 'sprint health',
        'user story', 'sprint defects'
    ]
}

# TREND detection keywords (sub-detection within JIRA mode)
TREND_KEYWORDS = [
    'trend', 'weekly', 'historical', 'time-series', 'over time',
    'last X weeks', 'last X months', 'change over', 'week by week',
    'weekly breakdown', 'monthly trend', 'weekly analysis'
]


# =============================================================================
# Mode Data Transparency - Columns Returned Per Mode (CONSOLIDATED)
# =============================================================================

MODE_COLUMNS = {
    # JIRA Mode: Comprehensive bug/defect analysis (replaces 5 old modes)
    "jira": {
        # Aggregate data (project-level counts with ALL columns from old modes)
        "aggregate": [
            "app_identifier", "project", "total_bugs",
            # Priority breakdown (8 levels)
            "blocker", "critical", "major", "high", "medium", "low", "unprioritized",
            # Environment breakdown (generic - from DEFAULT/QA_VS_PROD)
            "prod_bugs", "qa_bugs", "uat_bugs", "unknown_env",
            # Critical-specific environment (OPTIONAL - from SEVERITY mode)
            "prod_critical", "qa_critical", "uat_critical",
            # Timeline stats (from DEFAULT mode)
            "avg_age_days", "oldest_bug_days", "created_last_7d", "created_last_30d",
            # Critical-specific aging (OPTIONAL - from SEVERITY mode)
            "avg_crit_age", "oldest_crit_age",
            # Status color
            "status"
        ],
        # Detail data (individual bugs - from ISSUE_DETAIL mode)
        "detail": [
            "issue_key", "summary", "priority", "status",
            "bug_detected_environment", "created", "age_days"
        ],
        # TREND variant (weekly aggregates - from TREND mode)
        "trend": [
            "week_start", "bugs_created",
            "blocker", "critical", "major", "high", "medium", "low", "unprioritized",
            "prod_bugs", "qa_bugs", "uat_bugs",
            "avg_age_days", "num_projects"
        ]
    },

    # SPRINT Mode: Agile team performance - COMPREHENSIVE single-query format
    "sprint": {
        # Comprehensive format: Single query returns ~74 rows with data_type discriminator
        # data_type values: team_info, current_sprint, velocity_trend, current, all_sprints, per_sprint, ranking
        "sprint_comprehensive": [
            "data_type",  # Discriminator: team_info | current_sprint | velocity_trend | current | all_sprints | per_sprint | ranking
            "val1", "val2", "val3", "val4", "val5", "val6", "val7"  # Generic value columns (meaning varies by data_type)
        ]
    }
}


# =============================================================================
# SQL LIKE WILDCARD ESCAPING - Prevent wildcard injection in LIKE patterns
# =============================================================================

def escape_like_wildcards(value: str) -> str:
    """
    Escape SQL LIKE wildcard characters and single quotes for safe pattern matching.

    Without this, user input containing % or _ could match more rows than intended.

    Args:
        value: The string to escape

    Returns:
        Escaped string safe for use in LIKE patterns

    Example:
        escape_like_wildcards("test_app%", '!') -> "test!_app!%"
        Use in SQL: LIKE 'pattern' ESCAPE '!'
    """
    if value is None:
        return ''
    if not value:
        return value

    # Default escape character
    escape_char = '!'

    # Escape the escape character itself first
    escaped = value.replace(escape_char, escape_char + escape_char)
    # Escape LIKE wildcards
    escaped = escaped.replace('%', escape_char + '%')
    escaped = escaped.replace('_', escape_char + '_')
    # Escape single quotes for SQL string literals
    escaped = escaped.replace("'", "''")
    return escaped


# =============================================================================
# Dynamic Configuration (Loaded from project_mapping.json)
# =============================================================================

def load_jira_config_from_project_mapping(project_mapping_path: str = None) -> Dict:
    """
    Load Jira-specific configuration from project_mapping.json

    NOTE: We only load KNOWN_APP_NAMES for fuzzy matching.
    Project keys are resolved DYNAMICALLY per request via check_for_project_name_mapping().

    Returns:
        dict with keys:
        - 'KNOWN_APP_NAMES': {canonical_name: [synonyms]} for fuzzy matching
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
        logger.warning(
            f"project_mapping.json not found at: {project_mapping_path}\n"
            f"KNOWN_APP_NAMES will be empty"
        )
        return {'KNOWN_APP_NAMES': {}}

    with open(project_mapping_path, 'r', encoding='utf-8') as f:
        project_mapping = json.load(f)

    # Build KNOWN_APP_NAMES from project_mapping.json (for fuzzy matching only)
    known_app_names = {}

    for project_key, project_data in project_mapping.items():
        # Only include projects that have Jira mapping
        jira_keys = project_data.get('jira')
        if not jira_keys:
            continue

        # Extract synonyms (user-friendly names)
        synonyms = project_data.get('synonyms', [])
        if synonyms:
            # Use first synonym as canonical name, rest as alternatives
            canonical = synonyms[0].replace('/', '_').replace('-', '_').lower()
            known_app_names[canonical] = synonyms

    logger.debug(f"Loaded {len(known_app_names)} Jira app names from project_mapping.json")
    return {
        'KNOWN_APP_NAMES': known_app_names
    }


# =============================================================================
# Initialize on Import
# =============================================================================

# Load dynamic config (will be used by SQL Agent for fuzzy matching only)
_dynamic_config = load_jira_config_from_project_mapping()
KNOWN_APP_NAMES = _dynamic_config['KNOWN_APP_NAMES']


# =============================================================================
# LLM Provider Configuration (for SQL Query Generation)
# =============================================================================

# Default LLM Provider — defaults to openai, override via LLM_PROVIDER env var (e.g. "gemini")
DEFAULT_LLM_PROVIDER = os.getenv("LLM_PROVIDER", "openai")

# Model defaults for each provider
LLM_MODEL_DEFAULTS = {
    "openai": "gpt-4.1",
    "gemini": "gemini-2.5-flash"
}

# LLM Generation Parameters (applies to both providers)
LLM_TEMPERATURE = 0.1       # Low temperature for deterministic SQL generation
LLM_MAX_TOKENS = 8000       # Maximum tokens for SQL query response
LLM_TIMEOUT_SECONDS = 45    # API call timeout

# Models that don't support temperature parameter
MODELS_WITHOUT_TEMPERATURE = ["gpt-5"]  # Prefix match

# Provider-specific endpoints
GEMINI_LOCATION = "us-central1"


# =============================================================================
# Priority Thresholds (Color Coding) - EXACT jira_api.py logic
# =============================================================================
# These thresholds determine status colors based on bug priority.
# Used across jira_adapter.py and server_jira.py.
#
# Rationale (matches jira_api.py:469-486 for consistency):
# - Red (Critical): Has Blocker OR Critical defects = Immediate action required
# - Yellow (Warning): Has 3+ Major OR 3+ High defects (no Blocker/Critical) = Needs attention
# - Green (Healthy): All other cases = Acceptable quality posture

# Yellow threshold (requires 3+ Major OR 3+ High)
YELLOW_THRESHOLD_MAJOR = 3
YELLOW_THRESHOLD_HIGH = 3


# =============================================================================
# Sprint Status Color Thresholds (From sprint_report_generator.py)
# =============================================================================
# Sprint health uses DIFFERENT thresholds than bug severity
# Based on completion percentage, not priority counts

# Sprint completion thresholds
SPRINT_GREEN_THRESHOLD = 95    # ≥95% = Excellent execution
SPRINT_YELLOW_THRESHOLD = 80   # 80-94% = Good performance
# <80% = Red (needs improvement)

# Kanban teams (throughput-based, not commitment-based)
KANBAN_TEAMS = [
    'BF', 'BOW', 'BY', 'DSB', 'DSEAUTO', 'DSEPE',
    'EPIC', 'HF', 'MEN', 'OTCEBS', 'OTM', 'SCHAIN'
]


# =============================================================================
# Category Keywords (for TF-IDF Pre-filtering)
# =============================================================================

CATEGORY_KEYWORDS = {
    "APP_SPECIFIC": [
        "for", "of", "in", "specific", "only", "cptk", "cmdm", "sfdc",
        "bookfairs", "ewallet", "payment", "crm", "teachables", "nwri"
    ],
    "BUG_DISCOVERY": [
        "how many", "total", "count", "list", "show", "all",
        "what", "which", "bugs", "defects", "issues", "tickets",
        "exists", "found", "discovered", "open", "active"
    ],
    "PRIORITY_ANALYSIS": [
        "blocker", "critical", "major", "high", "medium", "low", "minor",
        "priority", "severe", "urgent", "important", "significant"
    ],
    "TIME_BASED": [
        "last", "past", "days", "weeks", "months", "today",
        "yesterday", "daily", "weekly", "monthly", "created",
        "discovered", "found", "first seen", "recent", "new"
    ],
    "ENVIRONMENT_ANALYSIS": [
        "qa", "prod", "production", "uat", "stage", "staging", "dev",
        "development", "environment", "where", "detected", "found in"
    ],
    "STATUS_TRACKING": [
        "open", "closed", "resolved", "done", "in progress", "backlog",
        "status", "state", "current", "active", "pending", "completed"
    ],
    "COMPARISON": [
        "compare", "comparison", "vs", "versus", "difference",
        "better", "worse", "more", "less", "between"
    ],
    "TOP_K": [
        "top", "worst", "best", "most", "least", "highest",
        "lowest", "first", "bottom", "ranked", "ranking"
    ]
}

PRIORITY_KEYWORDS = {
    "BLOCKER": ["blocker", "blocking", "blocked"],
    "CRITICAL": ["critical", "severe", "urgent", "emergency"],
    "MAJOR": ["major", "serious", "important", "significant"],
    "HIGH": ["high", "elevated", "heightened"],
    "MEDIUM": ["medium", "moderate", "intermediate", "normal"],
    "MINOR": ["minor", "small", "low impact"],
    "LOW": ["low", "trivial", "negligible", "minimal"]
}


# =============================================================================
# STATIC SQL QUERIES - 8 Hardcoded Patterns (Validated in Deep-Dive)
# =============================================================================
# All patterns tested against 12 projects with 100% API compatibility.
# Performance: 330-450ms typical (acceptable range).
# Source: DEEPDIVE_RESULTS.md (280 queries executed, Feb 2026)

# =============================================================================
# MODE 1: default (General Queries)
# =============================================================================

# Pattern 1.1: Full Comprehensive Single-Project
# Use Case: "Show bugs for CPTK", "defects in CMDM"
# Test: SFDC - 215 bugs, 9 critical, 23 major, 0 prod, 108 qa, 427ms
# Recommendation: ⭐ PRIMARY single-project query
STATIC_QUERY_JIRA_DEFAULT_SINGLE = """
SELECT app_identifier,
       COUNT(*) as total_bugs,
       COUNT(*) FILTER (WHERE LOWER(priority) = 'blocker') as blocker,
       COUNT(*) FILTER (WHERE LOWER(priority) = 'critical') as critical,
       COUNT(*) FILTER (WHERE LOWER(priority) = 'major') as major,
       COUNT(*) FILTER (WHERE LOWER(priority) IN ('high', 'highest')) as high,
       COUNT(*) FILTER (WHERE LOWER(priority) = 'medium') as medium,
       COUNT(*) FILTER (WHERE LOWER(priority) IN ('low', 'lowest', 'trivial', 'minor')) as low,
       COUNT(*) FILTER (WHERE LOWER(priority) = 'unprioritized' OR priority IS NULL) as unprioritized,
       COUNT(*) FILTER (WHERE LOWER(bug_detected_environment) = 'prod') as prod_bugs,
       COUNT(*) FILTER (WHERE LOWER(bug_detected_environment) = 'qa') as qa_bugs,
       COUNT(*) FILTER (WHERE LOWER(bug_detected_environment) = 'uat') as uat_bugs,
       ROUND(AVG(EXTRACT(DAY FROM (CURRENT_DATE - source_created_at::timestamp))), 0) as avg_age_days,
       MAX(EXTRACT(DAY FROM (CURRENT_DATE - source_created_at::timestamp))) as oldest_bug_days,
       COUNT(*) FILTER (WHERE source_created_at::date >= CURRENT_DATE - INTERVAL '7 days') as created_last_7d,
       CASE
         WHEN COUNT(*) FILTER (WHERE LOWER(priority) IN ('blocker', 'critical')) > 0 THEN 'Red'
         WHEN COUNT(*) FILTER (WHERE LOWER(priority) IN ('major', 'high', 'highest')) >= 3 THEN 'Yellow'
         ELSE 'Green'
       END as status
FROM public.functional_quality_metrics
WHERE source = 'JIRA'
  AND {project_filter}
  AND status <> 'Done'
  AND issue_type IN ('Bug', 'Defect', 'Bug Sub-task')
  AND source_created_at >= CURRENT_DATE - INTERVAL '30 days'
  AND LOWER(bug_detected_environment) IN ('qa', 'uat', 'prod', 'stage')
GROUP BY app_identifier
LIMIT 1;
"""

# Pattern 1.2: Multi-Project with ORG_SUMMARY
# Use Case: "Compare all projects", "org-wide bug status"
# Test: 11 rows (10 projects + ORG_SUMMARY), 439 total, 386ms
# Recommendation: ⭐ PRIMARY multi-project query
STATIC_QUERY_JIRA_DEFAULT_MULTI = """
SELECT * FROM (
  SELECT SPLIT_PART(app_identifier,':',4) as project,
         COUNT(*) as total_bugs,
         COUNT(*) FILTER (WHERE LOWER(priority) = 'blocker') as blocker,
         COUNT(*) FILTER (WHERE LOWER(priority) = 'critical') as critical,
         COUNT(*) FILTER (WHERE LOWER(priority) = 'major') as major,
         COUNT(*) FILTER (WHERE LOWER(priority) IN ('high','highest')) as high,
         COUNT(*) FILTER (WHERE LOWER(priority) = 'medium') as medium,
         COUNT(*) FILTER (WHERE LOWER(priority) IN ('low','lowest','trivial','minor')) as low,
         COUNT(*) FILTER (WHERE LOWER(priority) = 'unprioritized' OR priority IS NULL) as unprioritized,
         COUNT(*) FILTER (WHERE LOWER(bug_detected_environment) = 'prod') as prod_bugs,
         COUNT(*) FILTER (WHERE LOWER(bug_detected_environment) = 'qa') as qa_bugs,
         COUNT(*) FILTER (WHERE LOWER(bug_detected_environment) = 'uat') as uat_bugs,
         ROUND(AVG(EXTRACT(DAY FROM (CURRENT_DATE - source_created_at::timestamp))), 0) as avg_age_days,
         MAX(EXTRACT(DAY FROM (CURRENT_DATE - source_created_at::timestamp))) as oldest_bug_days,
         COUNT(*) FILTER (WHERE source_created_at::date >= CURRENT_DATE - INTERVAL '7 days') as created_last_7d,
         NULL::TEXT as status,
         0 as is_summary
  FROM public.functional_quality_metrics
  WHERE source='JIRA' AND {project_filter} AND status<>'Done'
    AND issue_type IN('Bug','Defect','Bug Sub-task')
    AND source_created_at >= CURRENT_DATE - INTERVAL '30 days'
    AND LOWER(bug_detected_environment) IN ('qa', 'uat', 'prod', 'stage')
  GROUP BY app_identifier

  UNION ALL

  SELECT 'ORG_SUMMARY' as project,
         COUNT(*) as total_bugs,
         COUNT(*) FILTER (WHERE LOWER(priority) = 'blocker') as blocker,
         COUNT(*) FILTER (WHERE LOWER(priority) = 'critical') as critical,
         COUNT(*) FILTER (WHERE LOWER(priority) = 'major') as major,
         COUNT(*) FILTER (WHERE LOWER(priority) IN ('high','highest')) as high,
         COUNT(*) FILTER (WHERE LOWER(priority) = 'medium') as medium,
         COUNT(*) FILTER (WHERE LOWER(priority) IN ('low','lowest','trivial','minor')) as low,
         COUNT(*) FILTER (WHERE LOWER(priority) = 'unprioritized' OR priority IS NULL) as unprioritized,
         COUNT(*) FILTER (WHERE LOWER(bug_detected_environment) = 'prod') as prod_bugs,
         COUNT(*) FILTER (WHERE LOWER(bug_detected_environment) = 'qa') as qa_bugs,
         COUNT(*) FILTER (WHERE LOWER(bug_detected_environment) = 'uat') as uat_bugs,
         ROUND(AVG(EXTRACT(DAY FROM (CURRENT_DATE - source_created_at::timestamp))), 0) as avg_age_days,
         MAX(EXTRACT(DAY FROM (CURRENT_DATE - source_created_at::timestamp))) as oldest_bug_days,
         COUNT(*) FILTER (WHERE source_created_at::date >= CURRENT_DATE - INTERVAL '7 days') as created_last_7d,
         CASE
           WHEN COUNT(*) FILTER (WHERE LOWER(priority) IN ('blocker','critical')) > 0 THEN 'Red'
           WHEN COUNT(*) FILTER (WHERE LOWER(priority) IN ('major','high','highest')) >= 3 THEN 'Yellow'
           ELSE 'Green'
         END as status,
         1 as is_summary
  FROM public.functional_quality_metrics
  WHERE source='JIRA' AND {project_filter} AND status<>'Done'
    AND issue_type IN('Bug','Defect','Bug Sub-task')
    AND source_created_at >= CURRENT_DATE - INTERVAL '30 days'
    AND LOWER(bug_detected_environment) IN ('qa', 'uat', 'prod', 'stage')
) sub
ORDER BY is_summary, total_bugs DESC
LIMIT {project_limit};
"""

# =============================================================================
# MODE 4: trend (Historical Analysis)
# =============================================================================

# Pattern 4.1: Weekly Trend Last 12 Weeks (Single Project)
# Use Case: "Bug trend for SFDC last 12 weeks", "weekly analysis"
# Test: SFDC - 5 weeks of data, 1-9 bugs/week, 376ms
# Recommendation: ⭐ PRIMARY trend single-project
STATIC_QUERY_JIRA_TREND_SINGLE = """
SELECT DATE_TRUNC('week', source_created_at)::date as week_start,
       COUNT(*) as bugs_created,
       COUNT(*) FILTER (WHERE LOWER(priority) = 'blocker') as blocker,
       COUNT(*) FILTER (WHERE LOWER(priority) = 'critical') as critical,
       COUNT(*) FILTER (WHERE LOWER(priority) = 'major') as major,
       COUNT(*) FILTER (WHERE LOWER(priority) IN ('high','highest')) as high,
       COUNT(*) FILTER (WHERE LOWER(priority) = 'medium') as medium,
       COUNT(*) FILTER (WHERE LOWER(priority) IN ('low','lowest','trivial','minor')) as low,
       COUNT(*) FILTER (WHERE LOWER(priority) = 'unprioritized' OR priority IS NULL) as unprioritized,
       COUNT(*) FILTER (WHERE LOWER(bug_detected_environment) = 'prod') as prod_bugs,
       COUNT(*) FILTER (WHERE LOWER(bug_detected_environment) = 'qa') as qa_bugs,
       COUNT(*) FILTER (WHERE LOWER(bug_detected_environment) = 'uat') as uat_bugs,
       ROUND(AVG(EXTRACT(DAY FROM (CURRENT_DATE - source_created_at::timestamp))), 0) as avg_age_days
FROM public.functional_quality_metrics
WHERE source='JIRA'
  AND {project_filter}
  AND status<>'Done'
  AND issue_type IN('Bug','Defect','Bug Sub-task')
  AND source_created_at >= CURRENT_DATE - INTERVAL '12 weeks'
GROUP BY week_start
ORDER BY week_start DESC
LIMIT 12;
"""

# Pattern 4.2: Multi-Project Weekly Trend
# Use Case: "Org-wide bug trend last 12 weeks"
# Test: 8 weeks of data, 1-13 bugs/week, 361ms
# Recommendation: ⭐ PRIMARY trend multi-project
STATIC_QUERY_JIRA_TREND_MULTI = """
SELECT DATE_TRUNC('week',source_created_at)::date as week_start,
       COUNT(*) as bugs_created,
       COUNT(*) FILTER (WHERE LOWER(priority) = 'blocker') as blocker,
       COUNT(*) FILTER (WHERE LOWER(priority) = 'critical') as critical,
       COUNT(*) FILTER (WHERE LOWER(priority) = 'major') as major,
       COUNT(*) FILTER (WHERE LOWER(priority) IN ('high','highest')) as high,
       COUNT(*) FILTER (WHERE LOWER(priority) = 'medium') as medium,
       COUNT(*) FILTER (WHERE LOWER(priority) IN ('low','lowest','trivial','minor')) as low,
       COUNT(*) FILTER (WHERE LOWER(priority) = 'unprioritized' OR priority IS NULL) as unprioritized,
       COUNT(*) FILTER (WHERE LOWER(bug_detected_environment) = 'prod') as prod_bugs,
       COUNT(*) FILTER (WHERE LOWER(bug_detected_environment) = 'qa') as qa_bugs,
       COUNT(*) FILTER (WHERE LOWER(bug_detected_environment) = 'uat') as uat_bugs,
       ROUND(AVG(EXTRACT(DAY FROM (CURRENT_DATE - source_created_at::timestamp))), 0) as avg_age_days,
       COUNT(DISTINCT app_identifier) as num_projects
FROM public.functional_quality_metrics
WHERE source='JIRA' AND {project_filter} AND status<>'Done'
  AND issue_type IN('Bug','Defect','Bug Sub-task')
  AND source_created_at >= CURRENT_DATE - INTERVAL '12 weeks'
GROUP BY week_start
ORDER BY week_start DESC
LIMIT 12;
"""

# =============================================================================
# MODE 5: sprint_health (Sprint Metrics)
# =============================================================================

# Pattern 5: SPRINT Comprehensive (Single Team - 6 CTEs, OPTIMIZED)
# Use Case: "Current sprint for CMDM", "Team CDI velocity", "Sprint health"
# Test: CDI (cmdm) - 32 rows (was 79), 200-300ms | AE (aem corp) - 31 rows (was 69), 250ms
# Optimization: Pivoted categories_by_sprint (60→12 rows), removed work_categories_all (5 rows), velocity 12 sprints
# Recommendation: ⭐ PRIMARY sprint query (handles 90% of requests via fast path)
# Validated: ✅ CDI, AE, SFDC teams with real data
STATIC_QUERY_SPRINT_COMPREHENSIVE = """
WITH
team_info AS (
  SELECT aa.application_name, aa.jira_team_name as team_name,
         COALESCE(jt.team_description, aa.team_description) as team_description
  FROM actual_applications aa
  LEFT JOIN jira_teams jt ON aa.jira_team_name = jt.team_name
  WHERE (LOWER(aa.application_name) = {app_name} OR LOWER(aa.jira_team_name) = {app_name})
     OR LOWER(aa.application_name) LIKE {app_name_partial} ESCAPE '!'
  LIMIT 1
),
velocity_data AS (
  SELECT sprint_name, COALESCE(final_commitment, 0)::numeric as final_commitment,
         COALESCE(completed_work, 0)::numeric as completed_work,
         COALESCE(velocity_change_pct, 0)::numeric as velocity_change_pct,
         completed_pct::numeric as completed_pct,  -- FIX: Preserve NULL for Kanban teams (no COALESCE)
         ROW_NUMBER() OVER (ORDER BY velocity_id DESC) as recency
  FROM sprint_velocity_metrics
  WHERE jira_team_name = (SELECT team_name FROM team_info)
  ORDER BY velocity_id DESC LIMIT 12
),
current_sprint AS (
  SELECT sprint_name, final_commitment, completed_work, velocity_change_pct, completed_pct
  FROM velocity_data WHERE recency = 1
),
work_categories_current AS (
  SELECT 'current' as timeframe, category_code, category_description,
         COALESCE(story_count, 0) as story_count, COALESCE(total_points, 0)::numeric as total_points,
         COALESCE(resolved_points, 0)::numeric as resolved_points, NULL::text as sprint_name_detail
  FROM sprint_categorization
  WHERE jira_team_name = (SELECT team_name FROM team_info)
    AND sprint_name = (SELECT sprint_name FROM current_sprint)
  ORDER BY total_points DESC
),
categories_by_sprint AS (
  SELECT
    sprint_name,
    MAX(CASE WHEN category_code = 'F' THEN total_points ELSE 0 END) as feature_pts,
    MAX(CASE WHEN category_code = 'U' THEN total_points ELSE 0 END) as upgrade_pts,
    MAX(CASE WHEN category_code = 'E' THEN total_points ELSE 0 END) as enhancement_pts,
    MAX(CASE WHEN category_code = 'D' THEN total_points ELSE 0 END) as defect_pts,
    MAX(CASE WHEN category_code = 'Q' THEN total_points ELSE 0 END) as quality_pts,
    SUM(total_points) as total_pts,
    SUM(resolved_points) as resolved_pts,
    ROUND((SUM(resolved_points)::numeric / NULLIF(SUM(total_points), 0)) * 100, 1) as completion_pct
  FROM sprint_categorization
  WHERE jira_team_name = (SELECT team_name FROM team_info)
  GROUP BY sprint_name
  ORDER BY sprint_name DESC
  LIMIT 12
),
team_ranking AS (
  WITH team_completion AS (
    SELECT jira_team_name, AVG(completed_pct) as avg_completion_pct, AVG(completed_work) as avg_velocity
    FROM sprint_velocity_metrics
    WHERE final_commitment > 0  -- Exclude Kanban teams (0 commitment → NULL completion %)
    GROUP BY 1
  ),
  ranked_teams AS (
    SELECT jira_team_name, avg_completion_pct, avg_velocity,
           RANK() OVER (ORDER BY avg_completion_pct DESC) as rank, COUNT(*) OVER () as total_teams
    FROM team_completion
  )
  SELECT jira_team_name, rank, total_teams, avg_velocity, avg_completion_pct
  FROM ranked_teams WHERE jira_team_name = (SELECT team_name FROM team_info)
)
SELECT 'team_info' as data_type, application_name as val1, team_name as val2, team_description as val3,
       NULL::text as val4, NULL::text as val5, NULL::text as val6, NULL::text as val7 FROM team_info
UNION ALL
SELECT 'current_sprint', sprint_name, final_commitment::text, completed_work::text,
       completed_pct::text, velocity_change_pct::text, NULL, NULL FROM current_sprint
UNION ALL
SELECT 'velocity_trend', sprint_name, final_commitment::text, completed_work::text,
       velocity_change_pct::text, completed_pct::text, recency::text, NULL FROM velocity_data
UNION ALL
SELECT timeframe, category_code, category_description, story_count::text,
       total_points::text, resolved_points::text, NULL, NULL FROM work_categories_current
UNION ALL
SELECT 'per_sprint' as data_type, sprint_name, feature_pts::text, upgrade_pts::text,
       enhancement_pts::text, defect_pts::text, quality_pts::text, total_pts::text FROM categories_by_sprint
UNION ALL
SELECT 'ranking', jira_team_name, rank::text, total_teams::text,
       avg_velocity::text, avg_completion_pct::text, NULL, NULL FROM team_ranking;
"""

# Pattern 5B: SPRINT Multi-Team Comparison (OPTIMIZED)
# Use Case: "Compare CMDM vs NWRI sprint", "SFDC; CDI velocity"
# Test: 5 teams - 160 rows (was 395), 250-350ms | 2 teams - 64 rows (was 140)
# Optimization: Pivoted categories_by_sprint (300→60 rows for 5 teams), removed work_categories_all
# Recommendation: For comparison mode (semicolon-separated projects)
# Validated: ✅ CDI (cmdm), DSB (nwri), SFDC teams with real data
STATIC_QUERY_SPRINT_MULTI_TEAM = """
WITH
team_info AS (
  SELECT DISTINCT ON (aa.jira_team_name)
    aa.application_name,
    aa.jira_team_name as team_name,
    COALESCE(jt.team_description, aa.team_description) as team_description,
    CASE {case_when_clauses} END as project_name
  FROM actual_applications aa
  LEFT JOIN jira_teams jt ON aa.jira_team_name = jt.team_name
  WHERE ({where_clause})
),
velocity_data AS (
  SELECT
    ti.project_name, ti.team_name, ti.team_description,
    svm.sprint_name,
    COALESCE(svm.final_commitment, 0)::numeric as final_commitment,
    COALESCE(svm.completed_work, 0)::numeric as completed_work,
    COALESCE(svm.velocity_change_pct, 0)::numeric as velocity_change_pct,
    svm.completed_pct::numeric as completed_pct,
    ROW_NUMBER() OVER (PARTITION BY ti.project_name ORDER BY svm.velocity_id DESC) as recency
  FROM sprint_velocity_metrics svm
  INNER JOIN team_info ti ON svm.jira_team_name = ti.team_name
),
current_sprint AS (
  SELECT
    project_name, team_name, team_description,
    sprint_name, final_commitment, completed_work,
    velocity_change_pct, completed_pct, recency,
    -- FIX #5: Add status determination in SQL (matches SonarQube)
    CASE
      WHEN completed_pct IS NULL THEN 'Unknown'  -- Kanban teams
      WHEN completed_pct >= 95 THEN 'Green'
      WHEN completed_pct >= 80 THEN 'Yellow'
      ELSE 'Red'
    END as status
  FROM velocity_data
  WHERE recency = 1
),
work_categories_current AS (
  SELECT
    ti.project_name, 'current' as timeframe,
    sc.category_code, sc.category_description,
    COALESCE(sc.story_count, 0) as story_count,
    COALESCE(sc.total_points, 0)::numeric as total_points,
    COALESCE(sc.resolved_points, 0)::numeric as resolved_points,
    NULL::text as sprint_name_detail
  FROM sprint_categorization sc
  INNER JOIN team_info ti ON sc.jira_team_name = ti.team_name
  INNER JOIN current_sprint cs ON sc.sprint_name = cs.sprint_name AND ti.team_name = cs.team_name
),
categories_by_sprint AS (
  SELECT
    ti.project_name,
    sc.sprint_name,
    MAX(CASE WHEN sc.category_code = 'F' THEN sc.total_points ELSE 0 END) as feature_pts,
    MAX(CASE WHEN sc.category_code = 'U' THEN sc.total_points ELSE 0 END) as upgrade_pts,
    MAX(CASE WHEN sc.category_code = 'E' THEN sc.total_points ELSE 0 END) as enhancement_pts,
    MAX(CASE WHEN sc.category_code = 'D' THEN sc.total_points ELSE 0 END) as defect_pts,
    MAX(CASE WHEN sc.category_code = 'Q' THEN sc.total_points ELSE 0 END) as quality_pts,
    SUM(sc.total_points) as total_pts,
    SUM(sc.resolved_points) as resolved_pts
  FROM sprint_categorization sc
  INNER JOIN team_info ti ON sc.jira_team_name = ti.team_name
  GROUP BY ti.project_name, sc.sprint_name
  ORDER BY ti.project_name, sc.sprint_name DESC
),
team_ranking AS (
  WITH team_completion AS (
    SELECT jira_team_name, AVG(completed_pct) as avg_completion_pct, AVG(completed_work) as avg_velocity
    FROM sprint_velocity_metrics
    WHERE final_commitment > 0
    GROUP BY jira_team_name
  ),
  ranked_teams AS (
    SELECT jira_team_name, avg_completion_pct, avg_velocity,
           RANK() OVER (ORDER BY avg_completion_pct DESC) as rank,
           COUNT(*) OVER () as total_teams
    FROM team_completion
  )
  SELECT * FROM ranked_teams
)
SELECT 'team_info' as data_type, project_name, team_name as val2, team_description as val3,
       NULL::text as val4, NULL::text as val5, NULL::text as val6, NULL::text as val7
FROM team_info
UNION ALL
SELECT 'current_sprint', project_name, sprint_name, final_commitment::text,
       completed_work::text, completed_pct::text, velocity_change_pct::text, status
FROM current_sprint
UNION ALL
SELECT 'velocity_trend', project_name, sprint_name, final_commitment::text,
       completed_work::text, velocity_change_pct::text, completed_pct::text, recency::text
FROM velocity_data WHERE recency <= 12
UNION ALL
SELECT timeframe, project_name, category_code, category_description,
       story_count::text, total_points::text, resolved_points::text, NULL
FROM work_categories_current
UNION ALL
SELECT 'per_sprint' as data_type, project_name, sprint_name, feature_pts::text,
       upgrade_pts::text, enhancement_pts::text, defect_pts::text, quality_pts::text
FROM categories_by_sprint
UNION ALL
SELECT 'ranking', ti.project_name, tr.jira_team_name, tr.rank::text,
       tr.total_teams::text, tr.avg_velocity::text, tr.avg_completion_pct::text, NULL
FROM team_ranking tr
INNER JOIN team_info ti ON tr.jira_team_name = ti.team_name
ORDER BY 2, 1;
"""
# Note: ORDER BY uses column positions: 2=project_name, 1=data_type
# This orders by project first, then by data_type string (alphabetical)

# DEPRECATED: Old single-app pattern (kept for reference only)
# STATIC_QUERY_JIRA_SPRINT_SINGLE = "..."

# =============================================================================
# MODE 7: issue_detail (Individual Issues)
# =============================================================================

# Pattern 7.1: Critical Issue List (Single Project)
# Use Case: "List critical bugs in SFDC", "show blocker issues"
# Test: 9 critical issues with full details, 391ms
# Recommendation: ⭐ PRIMARY issue detail single-project
STATIC_QUERY_JIRA_ISSUE_DETAIL_SINGLE = """
SELECT issue_key,
       summary,
       priority,
       status,
       bug_detected_environment,
       source_created_at::date as created,
       EXTRACT(DAY FROM (CURRENT_DATE - source_created_at::timestamp)) as age_days
FROM public.functional_quality_metrics
WHERE source='JIRA'
  AND {project_filter}
  AND status<>'Done'
  AND issue_type IN('Bug','Defect','Bug Sub-task')
  AND source_created_at >= CURRENT_DATE - INTERVAL '30 days'
  AND LOWER(bug_detected_environment) IN ('qa', 'uat', 'prod', 'stage')
ORDER BY source_created_at DESC
LIMIT 20;
"""

# Pattern 7.2: Multi-Project Issue List (UPDATED 2026-02-20: Added 90-day date filter)
# Use Case: "List all critical bugs", "show critical issues across projects"
# Test: 75 rows for 3 projects (BFCCRM: 3, DWUS: 32, SFDC: 40) - per-project limit of 40
# 90-day filter matches JIRA_DATA_FRESHNESS_THRESHOLD_DAYS (line 30)
# Recommendation: ⭐ PRIMARY issue detail multi-project
# Performance: ~200ms (ROW_NUMBER() is efficient)
STATIC_QUERY_JIRA_ISSUE_DETAIL_MULTI = """
WITH ranked AS (
  SELECT
    SUBSTRING(app_identifier FROM 'project:([A-Z0-9]+)') as project,
    issue_key,
    summary,
    priority,
    status,
    bug_detected_environment,
    TO_CHAR(source_created_at, 'YYYY-MM-DD') as created,
    EXTRACT(DAY FROM AGE(NOW(), source_created_at))::int as age_days,
    ROW_NUMBER() OVER (
      PARTITION BY SUBSTRING(app_identifier FROM 'project:([A-Z0-9]+)')
      ORDER BY source_created_at DESC
    ) as rn
  FROM public.functional_quality_metrics
  WHERE source = 'JIRA'
    AND {project_filter}
    AND status <> 'Done'
    AND issue_type IN ('Bug', 'Defect', 'Bug Sub-task')
    AND LOWER(bug_detected_environment) IN ('qa', 'prod')
    AND source_created_at >= CURRENT_DATE - INTERVAL '90 days'
)
SELECT project, issue_key, summary, priority, status, bug_detected_environment, created, age_days
FROM ranked
WHERE rn <= {limit_per_project}  -- Adaptive: 40 for ≤3 projects, 20 for 4-6, 15 for 7+
ORDER BY project, created DESC;
"""


# =============================================================================
# Mode Detection & Pattern Selection
# =============================================================================

def detect_query_mode(user_query: str) -> str:
    """
    Simplified mode detection: JIRA vs SPRINT (binary choice).

    Sprint mode: Queries about sprint health, velocity, story completion, agile metrics
    JIRA mode: All other queries (bugs, defects, functional quality) - DEFAULT

    Args:
        user_query: Natural language question

    Returns:
        'jira' or 'sprint'
    """
    query_lower = user_query.lower()

    # Sprint mode keywords (explicit sprint/agile context)
    sprint_keywords = MODE_KEYWORDS.get('sprint', [])

    if any(keyword in query_lower for keyword in sprint_keywords):
        logger.debug(f"✅ Detected 'sprint' mode from keyword match in: {user_query[:50]}")
        return 'sprint'

    # Default to JIRA mode (all bug/defect queries)
    logger.debug(f"✅ Detected 'jira' mode (default) for: {user_query[:50]}")
    return 'jira'


def is_trend_query(user_query: str) -> bool:
    """
    Detect if user wants time-series/trend analysis within JIRA mode.

    TREND queries use DATE_TRUNC('week') grouping instead of project-level grouping.

    Args:
        user_query: Natural language question

    Returns:
        True if trend keywords found, False otherwise

    Examples:
        - "Bug trend last 12 weeks" → True
        - "Weekly defect analysis" → True
        - "Show bugs in CPTK" → False
    """
    query_lower = user_query.lower()

    return any(keyword in query_lower for keyword in TREND_KEYWORDS)


# =============================================================================
# Static SQL Builder Functions
# =============================================================================

def build_where_clause_for_projects(jira_project_keys: List[str]) -> str:
    """
    Build WHERE clause for project filtering using LIKE pattern matching.

    Args:
        jira_project_keys: List of Jira project keys (e.g., ["CDI", "SFDC"])

    Returns:
        SQL WHERE clause string (e.g., "LOWER(app_identifier) LIKE '%:project:cdi%'")
    """
    if not jira_project_keys:
        return "1=1"  # Match all

    # Escape and build LIKE patterns
    conditions = []
    for key in jira_project_keys:
        if not key or not key.strip():  # Skip empty keys
            continue
        escaped_key = escape_like_wildcards(key.lower())
        # FIX BUG-1: Add ESCAPE clause for PostgreSQL wildcard escaping
        conditions.append(f"LOWER(app_identifier) LIKE '%:project:{escaped_key}%' ESCAPE '!'")

    if not conditions:
        return "1=1"  # All keys were empty

    return "(" + " OR ".join(conditions) + ")"



# =============================================================================
# Multi-Team Sprint Query Builder (Following SonarQube Pattern)
# =============================================================================

def detect_multi_team_sprint(app_names: str) -> tuple[bool, list[str]]:
    """
    Detect if query is for multiple teams (semicolon-separated).

    Args:
        app_names: "cmdm; nwri" or "cmdm" or list joined by ";"

    Returns:
        (is_multi, [project_names])

    Examples:
        >>> detect_multi_team_sprint("cmdm; nwri")
        (True, ["cmdm", "nwri"])
        >>> detect_multi_team_sprint("cmdm")
        (False, ["cmdm"])
    """
    if not app_names or ';' not in str(app_names):
        return (False, [str(app_names).strip()] if app_names else [])

    projects = [p.strip() for p in str(app_names).split(';') if p.strip()]

    # FIX #2: Filter NULL/None/empty (matches SonarQube sonar_config.py:1052)
    projects = [p for p in projects if p and str(p).lower() not in ('null', 'none', '')]

    if not projects:
        return (False, [str(app_names).strip()] if app_names else [])

    return (len(projects) > 1, projects)


def build_multi_team_sprint_query(project_names: list[str]) -> str:
    """
    Build multi-team sprint query with dynamic WHERE and CASE WHEN clauses.

    Follows SonarQube pattern:
    - WHERE clause with OR conditions for each project
    - CASE WHEN to map app_name → friendly project_name
    - PARTITION BY project_name for per-team metrics
    - Results grouped by project_name

    Args:
        project_names: ["cmdm", "nwri", "sfdc"]

    Returns:
        Formatted SQL query string

    Example:
        >>> build_multi_team_sprint_query(["cmdm", "nwri"])
        # Generates WHERE (LOWER(aa.application_name) = 'cmdm' OR ...)
        # Generates CASE WHEN LOWER(...) = 'cmdm' THEN 'CMDM' ...
    """
    # FIX #3: Validate minimum 2 projects (matches SonarQube)
    if not project_names or len(project_names) < 2:
        raise ValueError(
            f"Multi-team query requires at least 2 projects, got {len(project_names)}: {project_names}"
        )

    where_conditions = []
    case_when_clauses = []

    for project in project_names:
        # Normalize app name
        app_name_lower = project.lower().strip()

        # FIX #1: For = comparison, escape single quotes only (not LIKE wildcards)
        escaped_app = app_name_lower.replace("'", "''")

        # WHERE clause: Accept BOTH application_name OR jira_team_name (handles all input formats)
        where_conditions.append(
            f"(LOWER(aa.application_name) = '{escaped_app}' OR LOWER(aa.jira_team_name) = '{escaped_app}')"
        )

        # CASE WHEN clause: Check BOTH columns for mapping
        case_when_clauses.append(
            f"WHEN (LOWER(aa.application_name) = '{escaped_app}' OR LOWER(aa.jira_team_name) = '{escaped_app}') THEN '{project.upper()}'"
        )

    where_clause = " OR ".join(where_conditions)
    case_when_str = "\n      ".join(case_when_clauses)

    # Format query with dynamic clauses
    return STATIC_QUERY_SPRINT_MULTI_TEAM.format(
        where_clause=where_clause,
        case_when_clauses=case_when_str
    )


# =============================================================================
# Status Determination Logic (EXACT jira_api.py:469-486 replication)
# =============================================================================

def determine_status_color(priority_counts: Dict[str, int]) -> str:
    """
    Determine Red/Yellow/Green status for JIRA bugs based on priority counts.

    EXACT REPLICATION of jira_api.py:469-486 logic.

    Args:
        priority_counts: Dictionary mapping priority to count
                        (e.g., {'blocker': 0, 'critical': 9, 'major': 23})

    Returns:
        'Red', 'Yellow', or 'Green'

    Logic:
        - Red: 1+ Blocker OR 1+ Critical
        - Yellow: 3+ Major OR 3+ High (but no Blocker/Critical)
        - Green: All other cases
    """
    # Normalize keys to lowercase for consistency
    priority_lower = {k.lower(): v for k, v in priority_counts.items()}

    blocker = int(priority_lower.get('blocker', 0))
    critical = int(priority_lower.get('critical', 0))
    major = int(priority_lower.get('major', 0))
    high = int(priority_lower.get('high', 0)) + int(priority_lower.get('highest', 0))  # Include 'highest' to match SQL

    # Red: Any Blocker OR Critical
    if blocker > 0 or critical > 0:
        return "Red"

    # Yellow: 3+ Major OR 3+ High (including 'highest')
    elif major >= YELLOW_THRESHOLD_MAJOR or high >= YELLOW_THRESHOLD_HIGH:
        return "Yellow"

    # Green: All other cases
    return "Green"


def determine_sprint_status_color(completion_pct: Optional[float], team_name: str = None) -> str:
    """
    Determine Red/Yellow/Green status for SPRINT based on completion percentage.

    EXACT REPLICATION of sprint_report_generator.py:194-203 logic.

    Args:
        completion_pct: Sprint completion percentage (0-100) or None
        team_name: Team name (optional, for Kanban check)

    Returns:
        'Green', 'Yellow', 'Red', or 'Unknown'

    Logic (from sprint_report_generator.py):
        - Unknown: NULL completion (Kanban teams with 0 commitment)
        - Green: ≥95% completion (Excellent execution)
        - Yellow: 80-94% completion (Good performance)
        - Red: <80% completion (Needs improvement)
    """
    # Check if Kanban team (case-insensitive comparison)
    if team_name and team_name.upper() in KANBAN_TEAMS:
        return "Unknown"

    # Handle NULL completion percentage (Kanban teams without explicit check)
    if completion_pct is None:
        return "Unknown"

    # Apply sprint completion thresholds
    if completion_pct >= SPRINT_GREEN_THRESHOLD:  # ≥95%
        return "Green"
    elif completion_pct >= SPRINT_YELLOW_THRESHOLD:  # 80-94%
        return "Yellow"
    else:  # <80%
        return "Red"
