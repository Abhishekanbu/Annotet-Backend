"""
SonarQube SQL Agent Configuration

Provides static SQL queries and routing logic for code quality metrics.
Follows the proven Datadog/Snyk pattern with:
- Smart router for phrase-based query detection
- Static SQL queries for 4 modes (issues, vulnerabilities, ratings, default)
- EXACT suffix LIKE pattern matching for app_identifier (format: instance:{uuid}:project:{key})
  Pattern: '%:project:{key}' ensures only exact project matches, preventing cross-project false positives
- Deduplication via SPLIT_PART(app_identifier, ':project:', 2) to return ONE row per project key
  (handles multiple UUID snapshots per project)
- Thresholds matching client cardRatingConfig.ts
- Dynamic KNOWN_APP_NAMES loaded from project_mapping.json (same as Snyk)
"""

import os
import json
import re
import logging
from typing import List, Dict, Optional, Tuple, Any

logger = logging.getLogger(__name__)


# =============================================================================
# SQL LIKE WILDCARD ESCAPING - Prevent wildcard injection in LIKE patterns
# =============================================================================

def escape_like_wildcards(value: str, escape_char: str = '!') -> str:
    """
    Escape SQL LIKE wildcard characters for safe pattern matching.

    Uses custom escape character (default '!') to avoid PostgreSQL backslash escaping issues.

    Args:
        value: The string to escape
        escape_char: Character to use for escaping (default '!')

    Returns:
        Escaped string safe for use in LIKE patterns with ESCAPE clause

    Example:
        escape_like_wildcards("test_app%", '!') -> "test!_app!%"
        Use in SQL: LIKE 'pattern' ESCAPE '!'
    """
    if not value:
        return value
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

def load_sonar_config_from_project_mapping(project_mapping_path: str = None) -> Dict:
    """
    Load SonarQube-specific configuration from project_mapping.json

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
        # Only include projects that have sonarqube mapping
        sonar_keys = project_data.get('sonarqube')
        if not sonar_keys:
            continue

        # Extract synonyms (user-friendly names)
        synonyms = project_data.get('synonyms', [])
        if synonyms:
            # Use first synonym as canonical name, rest as alternatives
            canonical = synonyms[0].replace('/', '_').replace('-', '_').lower()
            known_app_names[canonical] = synonyms

    logger.debug(f"Loaded {len(known_app_names)} SonarQube app names from project_mapping.json")
    return {
        'KNOWN_APP_NAMES': known_app_names
    }


# =============================================================================
# Initialize on Import
# =============================================================================

# Load dynamic config (will be used by SQL Agent for fuzzy matching only)
_dynamic_config = load_sonar_config_from_project_mapping()
KNOWN_APP_NAMES = _dynamic_config['KNOWN_APP_NAMES']

# NOTE: Project keys are NOT statically loaded.
# They are resolved DYNAMICALLY per request via:
#   check_for_project_name_mapping(project_name, "sonarqube")
# This returns the specific SonarQube project keys for that project only.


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


# Statistics
def print_config_stats():
    """Log configuration statistics"""
    logger.info("=" * 80)
    logger.info("📊 SONARQUBE SQL AGENT - CONFIGURATION STATISTICS")
    logger.info("=" * 80)
    logger.info(f"Total SonarQube apps with synonyms: {len(KNOWN_APP_NAMES)}")
    logger.info(f"Total app name synonyms: {sum(len(syns) for syns in KNOWN_APP_NAMES.values())}")
    logger.info("")
    logger.info("NOTE: SonarQube project keys are resolved DYNAMICALLY per request")
    logger.info("      via check_for_project_name_mapping() for each query.")
    logger.info("")

# =============================================================================
# ROUTER FUNCTION - Phrase-based detection (same pattern as Datadog/Snyk)
# =============================================================================

def is_simple_multi_project_query(user_query: str) -> bool:
    """
    Determine if a MULTI-PROJECT query can use static SQL (no LLM needed).
    Routes multi-project comparison queries like "compare CMDM vs SFDC code quality"
    through static SQL path when no date filters are present.

    Returns:
        True = Multi-project query can use static SQL (~50-200ms)
        False = Needs LLM path (complex query, date filters, ranking, etc.)
    """
    query_lower = user_query.lower()

    # ============================================
    # STEP 1: EXCLUSION PATTERNS - Return False for complex queries
    # ============================================

    # Time-based patterns (require LLM)
    time_patterns = [
        r'last\s+\d+\s+days?',
        r'past\s+\d+\s+days?',
        r'last\s+\d+\s+weeks?',
        r'past\s+\d+\s+weeks?',
        r'last\s+\d+\s+months?',
        r'past\s+\d+\s+months?',
        r'since\s+\w+',
        r'\d+\s+days?\s+ago',
        r'this\s+week',
        r'this\s+month',
        r'yesterday',
        r'today',
    ]

    for pattern in time_patterns:
        if re.search(pattern, query_lower):
            logger.debug(f"[MULTI-PROJECT] Time pattern detected: {pattern} - using LLM")
            return False

    # Time keywords
    time_keywords = ['trend', 'historical', 'daily', 'weekly', 'monthly', 'quarterly',
                     'history', 'over time', 'change', 'delta', 'growth', 'decline']
    for kw in time_keywords:
        if kw in query_lower:
            logger.debug(f"[MULTI-PROJECT] Time keyword detected: {kw} - using LLM")
            return False

    # Ranking patterns without specific projects (need LLM)
    ranking_patterns = [
        r'top\s+\d+',
        r'bottom\s+\d+',
        r'best\s+\d+',
        r'worst\s+\d+',
        r'\branking\b',
        r'\brank\b',
    ]
    for pattern in ranking_patterns:
        if re.search(pattern, query_lower):
            logger.debug(f"[MULTI-PROJECT] Ranking pattern detected: {pattern} - using LLM")
            return False

    # ============================================
    # STEP 2: MULTI-PROJECT PATTERNS - Return True if matched
    # ============================================

    multi_project_patterns = [
        r'\bvs\.?\b',                      # "CMDM vs SFDC"
        r'\bversus\b',                     # "CMDM versus SFDC"
        r'compare\s+\w+',                  # "compare CMDM"
        r'between\s+\w+\s+and\s+\w+',      # "between CMDM and SFDC"
        r'\w+\s*[;]\s*\w+',                # "CMDM; SFDC" (semicolon separated)
    ]

    for pattern in multi_project_patterns:
        if re.search(pattern, query_lower):
            logger.info(f"[MULTI-PROJECT] Static-eligible pattern detected: {pattern}")
            return True

    # Pattern: "X and Y code quality/bugs/coverage" - projects BEFORE keyword
    # Must have projects followed by quality keyword
    quality_keywords = ['code quality', 'quality', 'bugs', 'code smells', 'coverage',
                        'reliability', 'security', 'maintainability', 'metrics', 'status']
    for kw in quality_keywords:
        pattern = rf'\w+\s+and\s+\w+\s+{kw}'
        if re.search(pattern, query_lower):
            logger.info(f"[MULTI-PROJECT] Static-eligible 'X and Y {kw}' pattern detected")
            return True

    # Not a multi-project pattern
    return False


def is_simple_query(user_query: str) -> bool:
    """
    Determine if query can use static SQL (no LLM needed).
    Uses phrase-based detection for accuracy.

    Returns:
        True = Use static query (fast path, ~300ms)
        False = Use LLM query generation (flexible path, 30-90s)
    """
    query_lower = user_query.lower()

    # ============================================
    # COMPLEX PATTERNS (require LLM) - return False
    # ============================================

    # 1. Time-based phrases
    time_patterns = [
        r'last\s+\d+\s+days?',      # "last 7 days"
        r'past\s+\d+\s+days?',      # "past 7 days"
        r'last\s+\d+\s+weeks?',     # "last 2 weeks"
        r'past\s+\d+\s+weeks?',
        r'last\s+\d+\s+months?',
        r'past\s+\d+\s+months?',
        r'since\s+\w+',             # "since January"
        r'\d+\s+days?\s+ago',       # "30 days ago"
        r'this\s+week',
        r'this\s+month',
        r'yesterday',
        r'today',
        r'recent',
        r'history',
        r'trend',
        r'over\s+time',
    ]

    # 2. Comparison patterns
    # NOTE: 'comparison' word removed - handled by is_simple_multi_project_query()
    # Simple queries like "code quality comparison between X and Y" should use static path
    comparison_patterns = [
        r'\bvs\b',                   # "CPTK vs CMDM"
        r'\bversus\b',
        r'compare\s+\w+',           # "compare CPTK"
        # r'comparison',  # REMOVED - let multi-project router handle comparison queries
        r'difference\s+between',
        r'which\s+(has|is)\s+(better|worse|more|less|higher|lower)',
        r'better\s+than',
        r'worse\s+than',
    ]

    # 3. Ranking patterns
    ranking_patterns = [
        r'top\s+\d+',               # "top 10 projects"
        r'bottom\s+\d+',
        r'best\s+\d+',
        r'worst\s+\d+',
        r'most\s+\w+',              # "most buggy"
        r'least\s+\w+',
        r'highest\s+\w+',
        r'lowest\s+\w+',
        r'rank',
        r'ranking',
    ]

    # 4. Threshold patterns
    threshold_patterns = [
        r'more\s+than\s+\d+',       # "more than 10 bugs"
        r'less\s+than\s+\d+',
        r'greater\s+than',
        r'fewer\s+than',
        r'above\s+\d+',
        r'below\s+\d+',
        r'at\s+least\s+\d+',
        r'exceeds?\s+\d+',
        r'under\s+\d+',
        r'over\s+\d+',
    ]

    # 5. Severity filter patterns (SonarQube-specific)
    filter_patterns = [
        r'only\s+critical',         # "only critical bugs"
        r'only\s+blocker',
        r'only\s+major',
        r'only\s+minor',
        r'filter\s+by',
        r'severity\s+(is|=)',
        r'exclude\s+\w+',
    ]

    # 6. Aggregation patterns
    aggregation_patterns = [
        r'average',
        r'sum\s+of',
        r'total\s+across',
        r'aggregate',
        r'group\s+by',
        r'per\s+project',
        r'breakdown',
        r'distribution',
        r'percentile',
    ]

    # 7. Multiple projects (comma or semicolon separated with more than 2)
    # Check if more than 2 projects mentioned
    project_separators = re.findall(r'\w+\s*[,;]\s*\w+', query_lower)
    if len(project_separators) > 1:  # More than 2 projects = complex
        return False

    # 8. Complex keywords
    complex_keywords = [
        'trend', 'history', 'rank', 'ranking', 'percentile',
        'over time', 'change', 'delta', 'growth', 'decline',
        'improve', 'degrade', 'increase', 'decrease'
    ]

    # Check all patterns
    all_patterns = (
        time_patterns + comparison_patterns + ranking_patterns +
        threshold_patterns + filter_patterns + aggregation_patterns
    )

    for pattern in all_patterns:
        if re.search(pattern, query_lower):
            logger.debug(f"Complex pattern detected: {pattern}")
            return False  # Complex query - use LLM

    for keyword in complex_keywords:
        if keyword in query_lower:
            logger.debug(f"Complex keyword detected: {keyword}")
            return False  # Complex query - use LLM

    # ============================================
    # SIMPLE PATTERNS (use static SQL) - return True
    # ============================================
    # - "show bugs for CPTK"
    # - "code quality of CMDM"
    # - "how many code smells"
    # - "current status"
    # - "all metrics"
    # - "reliability rating"
    # - "coverage percentage"
    # - "what is the coverage"
    # - "security vulnerabilities in SFDC"

    logger.debug("Simple query detected - using static SQL")
    return True  # Simple query - use static SQL


# =============================================================================
# STATIC SQL QUERIES - One per mode
# =============================================================================

# Uses EXACT suffix LIKE pattern because app_identifier format is:
# instance:{uuid}:project:{project_key}
# Pattern: '%:project:{project_key}' ensures EXACT match (not partial like '%schl-rco%')
#
# Deduplication: PARTITION BY SPLIT_PART(app_identifier, ':project:', 2)
# This ensures ONE row per project key even when multiple UUID snapshots exist
# Example: Both 'instance:uuid-A:project:schl-rco' and 'instance:uuid-B:project:schl-rco'
# are deduplicated to a single row with the latest recorded_at

STATIC_QUERY_SONAR_DEFAULT = """
WITH latest AS (
    SELECT app_identifier, metric_type, metric_value,
        ROW_NUMBER() OVER (
            PARTITION BY SPLIT_PART(app_identifier, ':project:', 2), metric_type
            ORDER BY recorded_at DESC
        ) as rn
    FROM public.code_quality_metrics
    WHERE source = 'SONARQUBE' AND ({app_identifier_filter})
),
metrics_pivot AS (
    SELECT
        app_identifier,
        MAX(CASE WHEN metric_type = 'bugs' THEN metric_value END) as bugs,
        MAX(CASE WHEN metric_type = 'code_smells' THEN metric_value END) as code_smells,
        MAX(CASE WHEN metric_type = 'reliability_rating' THEN metric_value END) as reliability_rating,
        MAX(CASE WHEN metric_type = 'security_rating' THEN metric_value END) as security_rating,
        MAX(CASE WHEN metric_type = 'sqale_rating' THEN metric_value END) as maintainability_rating,
        COALESCE(MAX(CASE WHEN metric_type = 'coverage' THEN metric_value END), 0) as coverage,
        MAX(CASE WHEN metric_type = 'duplicated_lines_density' THEN metric_value END) as duplicated_lines_density,
        MAX(CASE WHEN metric_type = 'ncloc' THEN metric_value END) as ncloc,
        MAX(CASE WHEN metric_type = 'sqale_index' THEN metric_value END) as sqale_index
    FROM latest WHERE rn = 1
    GROUP BY app_identifier
)
SELECT
    app_identifier,
    bugs,
    code_smells,
    reliability_rating,
    security_rating,
    maintainability_rating,
    coverage,
    duplicated_lines_density,
    ncloc,
    sqale_index
FROM metrics_pivot;
"""

STATIC_QUERY_SONAR_ISSUES = """
WITH latest AS (
    SELECT
        app_identifier,
        metric_type,
        metric_value,
        ROW_NUMBER() OVER (
            PARTITION BY SPLIT_PART(app_identifier, ':project:', 2), metric_type
            ORDER BY recorded_at DESC
        ) as rn
    FROM public.code_quality_metrics
    WHERE source = 'SONARQUBE'
      AND metric_type IN ('bugs', 'code_smells', 'vulnerabilities', 'ncloc',
                          'reliability_rating', 'sqale_rating', 'sqale_index')
      AND ({app_identifier_filter})
)
SELECT
    app_identifier,
    -- Issue Counts
    MAX(CASE WHEN metric_type = 'bugs' THEN metric_value END) as bugs,
    MAX(CASE WHEN metric_type = 'code_smells' THEN metric_value END) as code_smells,
    MAX(CASE WHEN metric_type = 'vulnerabilities' THEN metric_value END) as vulnerabilities,
    -- Ratings
    MAX(CASE WHEN metric_type = 'reliability_rating' THEN metric_value END) as reliability_rating,
    MAX(CASE WHEN metric_type = 'sqale_rating' THEN metric_value END) as maintainability_rating,
    -- Context
    MAX(CASE WHEN metric_type = 'ncloc' THEN metric_value END) as ncloc,
    MAX(CASE WHEN metric_type = 'sqale_index' THEN metric_value END) as sqale_index,
    -- Calculated: Bug density per 1K lines (for normalized comparison)
    ROUND((
        COALESCE(MAX(CASE WHEN metric_type = 'bugs' THEN metric_value END), 0)::numeric /
        NULLIF(MAX(CASE WHEN metric_type = 'ncloc' THEN metric_value END), 0) * 1000
    )::numeric, 2) as bugs_per_1k_loc
FROM latest
WHERE rn = 1
GROUP BY app_identifier;
"""

STATIC_QUERY_SONAR_RATINGS = """
WITH latest AS (
    SELECT
        app_identifier,
        metric_type,
        metric_value,
        ROW_NUMBER() OVER (
            PARTITION BY SPLIT_PART(app_identifier, ':project:', 2), metric_type
            ORDER BY recorded_at DESC
        ) as rn
    FROM public.code_quality_metrics
    WHERE source = 'SONARQUBE'
      AND metric_type IN ('reliability_rating', 'security_rating', 'sqale_rating',
                          'coverage', 'lines_to_cover', 'uncovered_lines',
                          'duplicated_lines_density', 'duplicated_blocks',
                          'ncloc', 'sqale_index')
      AND ({app_identifier_filter})
)
SELECT
    app_identifier,
    -- Ratings (1-5 scale, converted to A-E in adapter)
    MAX(CASE WHEN metric_type = 'reliability_rating' THEN metric_value END) as reliability_rating,
    MAX(CASE WHEN metric_type = 'security_rating' THEN metric_value END) as security_rating,
    MAX(CASE WHEN metric_type = 'sqale_rating' THEN metric_value END) as maintainability_rating,
    -- Coverage Details (provides context for coverage %)
    COALESCE(MAX(CASE WHEN metric_type = 'coverage' THEN metric_value END), 0) as coverage,
    MAX(CASE WHEN metric_type = 'lines_to_cover' THEN metric_value END) as lines_to_cover,
    MAX(CASE WHEN metric_type = 'uncovered_lines' THEN metric_value END) as uncovered_lines,
    -- Duplication Details
    MAX(CASE WHEN metric_type = 'duplicated_lines_density' THEN metric_value END) as duplicated_lines_density,
    MAX(CASE WHEN metric_type = 'duplicated_blocks' THEN metric_value END) as duplicated_blocks,
    -- Context
    MAX(CASE WHEN metric_type = 'ncloc' THEN metric_value END) as ncloc,
    MAX(CASE WHEN metric_type = 'sqale_index' THEN metric_value END) as sqale_index
FROM latest
WHERE rn = 1
GROUP BY app_identifier;
"""

STATIC_QUERY_SONAR_VULNS = """
WITH latest_metrics AS (
    SELECT
        app_identifier,
        metric_type,
        metric_value,
        ROW_NUMBER() OVER (
            PARTITION BY SPLIT_PART(app_identifier, ':project:', 2), metric_type
            ORDER BY recorded_at DESC
        ) as rn
    FROM public.code_quality_metrics
    WHERE source = 'SONARQUBE'
      AND metric_type IN ('vulnerabilities', 'bugs', 'security_rating', 'reliability_rating',
                          'sqale_rating', 'ncloc', 'sqale_index')
      AND ({app_identifier_filter})
),
metrics_pivot AS (
    SELECT
        app_identifier,
        MAX(CASE WHEN metric_type = 'vulnerabilities' THEN metric_value END) as vulnerabilities,
        MAX(CASE WHEN metric_type = 'security_rating' THEN metric_value END) as security_rating,
        MAX(CASE WHEN metric_type = 'bugs' THEN metric_value END) as bugs,
        MAX(CASE WHEN metric_type = 'reliability_rating' THEN metric_value END) as reliability_rating,
        MAX(CASE WHEN metric_type = 'sqale_rating' THEN metric_value END) as maintainability_rating,
        MAX(CASE WHEN metric_type = 'ncloc' THEN metric_value END) as ncloc,
        MAX(CASE WHEN metric_type = 'sqale_index' THEN metric_value END) as sqale_index
    FROM latest_metrics
    WHERE rn = 1
    GROUP BY app_identifier
),
severity_breakdown AS (
    -- Severity breakdown from code_vulnerabilities table for consistent output with multi-project
    SELECT
        app_identifier,
        COUNT(*) as total_issues,
        COUNT(*) FILTER (WHERE severity = 'CRITICAL') as critical_issues,
        COUNT(*) FILTER (WHERE severity = 'HIGH') as high_issues,
        COUNT(*) FILTER (WHERE severity = 'MEDIUM') as medium_issues,
        COUNT(*) FILTER (WHERE severity = 'LOW') as low_issues,
        STRING_AGG(DISTINCT title, '; ' ORDER BY title)
            FILTER (WHERE severity IN ('CRITICAL', 'HIGH'))
            as top_issue_types
    FROM public.code_vulnerabilities
    WHERE source = 'SONARQUBE' AND ({app_identifier_filter})
    GROUP BY app_identifier
)
SELECT
    m.app_identifier,
    -- Security Focus (from code_quality_metrics)
    m.vulnerabilities,
    m.security_rating,
    -- Severity Breakdown (from code_vulnerabilities, consistent with multi-project)
    COALESCE(s.total_issues, 0) as total_issues,
    COALESCE(s.critical_issues, 0) as critical_issues,
    COALESCE(s.high_issues, 0) as high_issues,
    COALESCE(s.medium_issues, 0) as medium_issues,
    COALESCE(s.low_issues, 0) as low_issues,
    s.top_issue_types,
    -- Related Issues (for context)
    m.bugs,
    m.reliability_rating,
    m.maintainability_rating,
    -- Context
    m.ncloc,
    m.sqale_index,
    -- Calculated: Vulnerability density per 1K lines (for normalized comparison)
    ROUND((
        COALESCE(m.vulnerabilities, 0)::numeric /
        NULLIF(m.ncloc, 0) * 1000
    )::numeric, 2) as vulns_per_1k_loc
FROM metrics_pivot m
LEFT JOIN severity_breakdown s ON m.app_identifier = s.app_identifier;
"""

# Map mode to query (single-project static queries)
# Multi-project queries are selected dynamically in build_static_sonar_multi_query() based on mode
STATIC_QUERIES = {
    'default': STATIC_QUERY_SONAR_DEFAULT,
    'issues': STATIC_QUERY_SONAR_ISSUES,
    'ratings': STATIC_QUERY_SONAR_RATINGS,
    'vulnerabilities': STATIC_QUERY_SONAR_VULNS,
}


# =============================================================================
# MODE-SPECIFIC MULTI-PROJECT QUERIES
# =============================================================================
# Each mode gets dedicated multi-project query following Snyk pattern:
# - ORG_SUMMARY row (rank=0) with aggregated metrics per project
# - Top 10 services per project ranked by mode-specific key metric
# - CASE WHEN project grouping instead of get_worst_status() function
# - Full COALESCE handling for sparse metrics
# =============================================================================

STATIC_QUERY_SONAR_DEFAULT_MULTI = """
WITH latest AS (
    SELECT app_identifier, metric_type, metric_value,
        ROW_NUMBER() OVER (
            PARTITION BY SPLIT_PART(app_identifier, ':project:', 2), metric_type
            ORDER BY recorded_at DESC
        ) as rn
    FROM public.code_quality_metrics
    WHERE source = 'SONARQUBE' AND ({where_clause})
),
service_detail AS (
    SELECT
        CASE {case_when_clauses} END AS project_name,
        app_identifier,
        -- Issue Counts (with COALESCE for NULL handling)
        COALESCE(MAX(CASE WHEN metric_type = 'bugs' THEN metric_value END), 0) as bugs,
        COALESCE(MAX(CASE WHEN metric_type = 'code_smells' THEN metric_value END), 0) as code_smells,
        -- Ratings (1-5 scale)
        COALESCE(MAX(CASE WHEN metric_type = 'reliability_rating' THEN metric_value END), 1) as reliability_rating,
        COALESCE(MAX(CASE WHEN metric_type = 'security_rating' THEN metric_value END), 1) as security_rating,
        COALESCE(MAX(CASE WHEN metric_type = 'sqale_rating' THEN metric_value END), 1) as maintainability_rating,
        -- Coverage & Duplication
        COALESCE(MAX(CASE WHEN metric_type = 'coverage' THEN metric_value END), 0) as coverage,
        COALESCE(MAX(CASE WHEN metric_type = 'duplicated_lines_density' THEN metric_value END), 0) as duplicated_lines_density,
        -- Size & Debt
        COALESCE(MAX(CASE WHEN metric_type = 'ncloc' THEN metric_value END), 0) as ncloc,
        COALESCE(MAX(CASE WHEN metric_type = 'sqale_index' THEN metric_value END), 0) as sqale_index_minutes,
        -- Density Calculations
        ROUND((
            COALESCE(MAX(CASE WHEN metric_type = 'bugs' THEN metric_value END), 0)::numeric /
            NULLIF(MAX(CASE WHEN metric_type = 'ncloc' THEN metric_value END), 0) * 1000
        )::numeric, 2) as bugs_per_1k_lines,
        ROUND((
            COALESCE(MAX(CASE WHEN metric_type = 'code_smells' THEN metric_value END), 0)::numeric /
            NULLIF(MAX(CASE WHEN metric_type = 'ncloc' THEN metric_value END), 0) * 1000
        )::numeric, 2) as code_smells_per_1k_lines,
        -- Ranking for top 10 selection (worst bugs first)
        ROW_NUMBER() OVER (
            PARTITION BY CASE {case_when_clauses} END
            ORDER BY COALESCE(MAX(CASE WHEN metric_type = 'bugs' THEN metric_value END), 0) DESC NULLS LAST
        ) as rank,
        -- Status: Coverage + Ratings-based (no vulnerability data)
        -- Red: Coverage < 50% OR Reliability/Maintainability D/E (>=4)
        -- Yellow: Coverage < 80% OR Reliability/Maintainability B/C (2-3) - matches legacy API
        -- Green: Coverage >= 80% AND all ratings A (=1)
        CASE
            WHEN COALESCE(MAX(CASE WHEN metric_type = 'coverage' THEN metric_value END), 0) < 50 THEN 'Red'
            WHEN GREATEST(
                COALESCE(MAX(CASE WHEN metric_type = 'reliability_rating' THEN metric_value END), 1),
                COALESCE(MAX(CASE WHEN metric_type = 'sqale_rating' THEN metric_value END), 1)
            ) >= 4 THEN 'Red'
            WHEN COALESCE(MAX(CASE WHEN metric_type = 'coverage' THEN metric_value END), 0) < 80 THEN 'Yellow'
            WHEN GREATEST(
                COALESCE(MAX(CASE WHEN metric_type = 'reliability_rating' THEN metric_value END), 1),
                COALESCE(MAX(CASE WHEN metric_type = 'sqale_rating' THEN metric_value END), 1)
            ) BETWEEN 2 AND 3 THEN 'Yellow'
            ELSE 'Green'
        END AS status
    FROM latest
    WHERE rn = 1
    GROUP BY project_name, app_identifier
),
top_services AS (
    SELECT * FROM service_detail WHERE rank <= 10
),
org_summary AS (
    SELECT
        project_name,
        'ORG_SUMMARY' as app_identifier,
        SUM(bugs) as bugs,
        SUM(code_smells) as code_smells,
        ROUND(AVG(reliability_rating)::numeric, 1) as reliability_rating,
        ROUND(AVG(security_rating)::numeric, 1) as security_rating,
        ROUND(AVG(maintainability_rating)::numeric, 1) as maintainability_rating,
        ROUND(AVG(coverage)::numeric, 1) as coverage,
        ROUND(AVG(duplicated_lines_density)::numeric, 1) as duplicated_lines_density,
        SUM(ncloc) as ncloc,
        SUM(sqale_index_minutes) as sqale_index_minutes,
        ROUND(AVG(bugs_per_1k_lines)::numeric, 2) as bugs_per_1k_lines,
        ROUND(AVG(code_smells_per_1k_lines)::numeric, 2) as code_smells_per_1k_lines,
        0 as rank,
        -- Status: Coverage + Ratings-based org status (matches legacy API)
        -- Red: Any project has critical coverage or rating issue (D/E)
        -- Yellow: Average coverage below threshold or any B/C rating
        -- Green: All A ratings and coverage >= 80%
        CASE
            WHEN AVG(coverage) < 50 THEN 'Red'
            WHEN MAX(reliability_rating) >= 4 OR MAX(maintainability_rating) >= 4 THEN 'Red'
            WHEN AVG(coverage) < 80 THEN 'Yellow'
            WHEN MAX(reliability_rating) >= 2 OR MAX(maintainability_rating) >= 2 THEN 'Yellow'
            ELSE 'Green'
        END as status
    FROM service_detail
    GROUP BY project_name
),
combined AS (
    SELECT * FROM top_services
    UNION ALL
    SELECT * FROM org_summary
)
SELECT * FROM combined
ORDER BY project_name,
         CASE WHEN app_identifier = 'ORG_SUMMARY' THEN 0 ELSE 1 END,
         rank NULLS LAST;
"""

STATIC_QUERY_SONAR_ISSUES_MULTI = """
WITH latest AS (
    SELECT app_identifier, metric_type, metric_value,
        ROW_NUMBER() OVER (
            PARTITION BY SPLIT_PART(app_identifier, ':project:', 2), metric_type
            ORDER BY recorded_at DESC
        ) as rn
    FROM public.code_quality_metrics
    WHERE source = 'SONARQUBE'
      AND metric_type IN ('bugs', 'code_smells', 'ncloc', 'reliability_rating', 'sqale_rating', 'sqale_index')
      AND ({where_clause})
),
service_detail AS (
    SELECT
        CASE {case_when_clauses} END AS project_name,
        app_identifier,
        -- Issue counts
        COALESCE(MAX(CASE WHEN metric_type = 'bugs' THEN metric_value END), 0) as bugs,
        COALESCE(MAX(CASE WHEN metric_type = 'code_smells' THEN metric_value END), 0) as code_smells,
        -- Ratings
        COALESCE(MAX(CASE WHEN metric_type = 'reliability_rating' THEN metric_value END), 1) as reliability_rating,
        COALESCE(MAX(CASE WHEN metric_type = 'sqale_rating' THEN metric_value END), 1) as maintainability_rating,
        -- Size
        COALESCE(MAX(CASE WHEN metric_type = 'ncloc' THEN metric_value END), 0) as ncloc,
        -- Technical debt
        COALESCE(MAX(CASE WHEN metric_type = 'sqale_index' THEN metric_value END), 0) as sqale_index_minutes,
        ROUND((COALESCE(MAX(CASE WHEN metric_type = 'sqale_index' THEN metric_value END), 0)::numeric / 60)::numeric, 1) as sqale_index_hours,
        ROUND((COALESCE(MAX(CASE WHEN metric_type = 'sqale_index' THEN metric_value END), 0)::numeric / 1440)::numeric, 2) as sqale_index_days,
        -- Density calculations
        ROUND((
            COALESCE(MAX(CASE WHEN metric_type = 'bugs' THEN metric_value END), 0)::numeric /
            NULLIF(MAX(CASE WHEN metric_type = 'ncloc' THEN metric_value END), 0) * 1000
        )::numeric, 2) as bugs_per_1k_lines,
        ROUND((
            COALESCE(MAX(CASE WHEN metric_type = 'code_smells' THEN metric_value END), 0)::numeric /
            NULLIF(MAX(CASE WHEN metric_type = 'ncloc' THEN metric_value END), 0) * 1000
        )::numeric, 2) as code_smells_per_1k_lines,
        -- Ranking by bugs DESC (worst first)
        ROW_NUMBER() OVER (
            PARTITION BY CASE {case_when_clauses} END
            ORDER BY COALESCE(MAX(CASE WHEN metric_type = 'bugs' THEN metric_value END), 0) DESC NULLS LAST
        ) as rank,
        -- Status (based on reliability and maintainability ratings) - matches legacy API
        -- Rating thresholds: A=1 (Green), B=2 (Yellow), C=3 (Yellow), D=4 (Red), E=5 (Red)
        CASE
            WHEN GREATEST(
                COALESCE(MAX(CASE WHEN metric_type = 'reliability_rating' THEN metric_value END), 1),
                COALESCE(MAX(CASE WHEN metric_type = 'sqale_rating' THEN metric_value END), 1)
            ) >= 4 THEN 'Red'
            WHEN GREATEST(
                COALESCE(MAX(CASE WHEN metric_type = 'reliability_rating' THEN metric_value END), 1),
                COALESCE(MAX(CASE WHEN metric_type = 'sqale_rating' THEN metric_value END), 1)
            ) BETWEEN 2 AND 3 THEN 'Yellow'
            ELSE 'Green'
        END AS status
    FROM latest WHERE rn = 1
    GROUP BY project_name, app_identifier
),
top_services AS (
    SELECT * FROM service_detail WHERE rank <= 10
),
org_summary AS (
    SELECT
        project_name,
        'ORG_SUMMARY' as app_identifier,
        SUM(bugs) as bugs,
        SUM(code_smells) as code_smells,
        ROUND(AVG(reliability_rating)::numeric, 1) as reliability_rating,
        ROUND(AVG(maintainability_rating)::numeric, 1) as maintainability_rating,
        SUM(ncloc) as ncloc,
        SUM(sqale_index_minutes) as sqale_index_minutes,
        ROUND(AVG(sqale_index_hours)::numeric, 1) as sqale_index_hours,
        ROUND(AVG(sqale_index_days)::numeric, 2) as sqale_index_days,
        ROUND(AVG(bugs_per_1k_lines)::numeric, 2) as bugs_per_1k_lines,
        ROUND(AVG(code_smells_per_1k_lines)::numeric, 2) as code_smells_per_1k_lines,
        0 as rank,
        CASE
            WHEN 'Red' = ANY(array_agg(status)) THEN 'Red'
            WHEN 'Yellow' = ANY(array_agg(status)) THEN 'Yellow'
            ELSE 'Green'
        END as status
    FROM service_detail
    GROUP BY project_name
),
combined AS (
    SELECT * FROM top_services
    UNION ALL
    SELECT * FROM org_summary
)
SELECT * FROM combined
ORDER BY project_name,
         CASE WHEN app_identifier = 'ORG_SUMMARY' THEN 0 ELSE 1 END,
         rank NULLS LAST;
"""

STATIC_QUERY_SONAR_RATINGS_MULTI = """
WITH latest AS (
    SELECT app_identifier, metric_type, metric_value,
        ROW_NUMBER() OVER (
            PARTITION BY SPLIT_PART(app_identifier, ':project:', 2), metric_type
            ORDER BY recorded_at DESC
        ) as rn
    FROM public.code_quality_metrics
    WHERE source = 'SONARQUBE'
      AND metric_type IN ('reliability_rating', 'security_rating', 'sqale_rating',
                          'coverage', 'duplicated_lines_density', 'duplicated_blocks',
                          'duplicated_lines', 'lines_to_cover', 'uncovered_lines', 'ncloc')
      AND ({where_clause})
),
service_detail AS (
    SELECT
        CASE {case_when_clauses} END AS project_name,
        app_identifier,
        -- Ratings (1-5 scale = A-E grades)
        COALESCE(MAX(CASE WHEN metric_type = 'reliability_rating' THEN metric_value END), 1) as reliability_rating,
        COALESCE(MAX(CASE WHEN metric_type = 'security_rating' THEN metric_value END), 1) as security_rating,
        COALESCE(MAX(CASE WHEN metric_type = 'sqale_rating' THEN metric_value END), 1) as maintainability_rating,
        -- Coverage metrics
        COALESCE(MAX(CASE WHEN metric_type = 'coverage' THEN metric_value END), 0) as coverage,
        COALESCE(MAX(CASE WHEN metric_type = 'lines_to_cover' THEN metric_value END), 0) as lines_to_cover,
        COALESCE(MAX(CASE WHEN metric_type = 'uncovered_lines' THEN metric_value END), 0) as uncovered_lines,
        -- Duplication metrics
        COALESCE(MAX(CASE WHEN metric_type = 'duplicated_lines_density' THEN metric_value END), 0) as duplicated_lines_density,
        COALESCE(MAX(CASE WHEN metric_type = 'duplicated_blocks' THEN metric_value END), 0) as duplicated_blocks,
        COALESCE(MAX(CASE WHEN metric_type = 'duplicated_lines' THEN metric_value END), 0) as duplicated_lines,
        -- Size
        COALESCE(MAX(CASE WHEN metric_type = 'ncloc' THEN metric_value END), 0) as ncloc,
        -- Ranking by reliability_rating DESC (worst first)
        ROW_NUMBER() OVER (
            PARTITION BY CASE {case_when_clauses} END
            ORDER BY COALESCE(MAX(CASE WHEN metric_type = 'reliability_rating' THEN metric_value END), 1) DESC NULLS LAST
        ) as rank,
        -- Status (worst rating wins) - matches legacy API
        -- Rating thresholds: A=1 (Green), B=2 (Yellow), C=3 (Yellow), D=4 (Red), E=5 (Red)
        CASE
            WHEN GREATEST(
                COALESCE(MAX(CASE WHEN metric_type = 'reliability_rating' THEN metric_value END), 1),
                COALESCE(MAX(CASE WHEN metric_type = 'security_rating' THEN metric_value END), 1),
                COALESCE(MAX(CASE WHEN metric_type = 'sqale_rating' THEN metric_value END), 1)
            ) >= 4 THEN 'Red'
            WHEN GREATEST(
                COALESCE(MAX(CASE WHEN metric_type = 'reliability_rating' THEN metric_value END), 1),
                COALESCE(MAX(CASE WHEN metric_type = 'security_rating' THEN metric_value END), 1),
                COALESCE(MAX(CASE WHEN metric_type = 'sqale_rating' THEN metric_value END), 1)
            ) BETWEEN 2 AND 3 THEN 'Yellow'
            ELSE 'Green'
        END AS status
    FROM latest WHERE rn = 1
    GROUP BY project_name, app_identifier
),
top_services AS (
    SELECT * FROM service_detail WHERE rank <= 10
),
org_summary AS (
    SELECT
        project_name,
        'ORG_SUMMARY' as app_identifier,
        ROUND(AVG(reliability_rating)::numeric, 1) as reliability_rating,
        ROUND(AVG(security_rating)::numeric, 1) as security_rating,
        ROUND(AVG(maintainability_rating)::numeric, 1) as maintainability_rating,
        ROUND(AVG(coverage)::numeric, 1) as coverage,
        SUM(lines_to_cover) as lines_to_cover,
        SUM(uncovered_lines) as uncovered_lines,
        ROUND(AVG(duplicated_lines_density)::numeric, 1) as duplicated_lines_density,
        SUM(duplicated_blocks) as duplicated_blocks,
        SUM(duplicated_lines) as duplicated_lines,
        SUM(ncloc) as ncloc,
        0 as rank,
        CASE
            WHEN 'Red' = ANY(array_agg(status)) THEN 'Red'
            WHEN 'Yellow' = ANY(array_agg(status)) THEN 'Yellow'
            ELSE 'Green'
        END as status
    FROM service_detail
    GROUP BY project_name
),
combined AS (
    SELECT * FROM top_services
    UNION ALL
    SELECT * FROM org_summary
)
SELECT * FROM combined
ORDER BY project_name,
         CASE WHEN app_identifier = 'ORG_SUMMARY' THEN 0 ELSE 1 END,
         rank NULLS LAST;
"""

STATIC_QUERY_SONAR_VULNS_MULTI = """
WITH service_issues AS (
    SELECT
        CASE {case_when_clauses} END AS project_name,
        app_identifier,
        COUNT(*) as total_issues,
        COUNT(*) FILTER (WHERE severity = 'CRITICAL') as critical_issues,
        COUNT(*) FILTER (WHERE severity = 'HIGH') as high_issues,
        COUNT(*) FILTER (WHERE severity = 'MEDIUM') as medium_issues,
        COUNT(*) FILTER (WHERE severity = 'LOW') as low_issues,
        -- Top issue types (most common)
        STRING_AGG(DISTINCT title, '; ' ORDER BY title)
            FILTER (WHERE severity IN ('CRITICAL', 'HIGH'))
            as top_issue_types,
        -- Ranking by total_issues DESC (worst first)
        ROW_NUMBER() OVER (
            PARTITION BY CASE {case_when_clauses} END
            ORDER BY COUNT(*) DESC
        ) as rank,
        -- Status based on severity counts (CRITICAL > 0 = Red, HIGH > 0 = Yellow)
        CASE
            WHEN COUNT(*) FILTER (WHERE severity = 'CRITICAL') > 0 THEN 'Red'
            WHEN COUNT(*) FILTER (WHERE severity = 'HIGH') > 0 THEN 'Yellow'
            ELSE 'Green'
        END as status
    FROM public.code_vulnerabilities
    WHERE source = 'SONARQUBE' AND ({where_clause})
    GROUP BY project_name, app_identifier
),
top_services AS (
    SELECT * FROM service_issues WHERE rank <= 10
),
org_summary AS (
    SELECT
        project_name,
        'ORG_SUMMARY' as app_identifier,
        SUM(total_issues) as total_issues,
        SUM(critical_issues) as critical_issues,
        SUM(high_issues) as high_issues,
        SUM(medium_issues) as medium_issues,
        SUM(low_issues) as low_issues,
        -- Get top issue types summary (first 3)
        STRING_AGG(DISTINCT SPLIT_PART(top_issue_types, '; ', 1), '; ')
            as top_issue_types,
        0 as rank,
        -- Status: Red if any Red, Yellow if any Yellow, else Green
        CASE
            WHEN 'Red' = ANY(array_agg(status)) THEN 'Red'
            WHEN 'Yellow' = ANY(array_agg(status)) THEN 'Yellow'
            ELSE 'Green'
        END as status
    FROM service_issues
    GROUP BY project_name
),
combined AS (
    SELECT * FROM top_services
    UNION ALL
    SELECT * FROM org_summary
)
SELECT * FROM combined
ORDER BY project_name,
         CASE WHEN app_identifier = 'ORG_SUMMARY' THEN 0 ELSE 1 END,
         rank NULLS LAST;
"""

# Mode-specific multi-project query mapping (used internally by build_static_sonar_multi_query)
_MULTI_PROJECT_QUERIES = {
    'default': STATIC_QUERY_SONAR_DEFAULT_MULTI,
    'issues': STATIC_QUERY_SONAR_ISSUES_MULTI,
    'ratings': STATIC_QUERY_SONAR_RATINGS_MULTI,
    'vulnerabilities': STATIC_QUERY_SONAR_VULNS_MULTI,
}


def build_static_sonar_multi_query(
    project_configs: List[Dict],
    mode: str = 'default'
) -> Tuple[str, List[str]]:
    """
    Build multi-project comparison SQL for SonarQube.

    Uses LIKE pattern matching on app_identifier for project grouping.
    SonarQube app_identifier format: instance:{uuid}:project:{project_key}

    Args:
        project_configs: List of project configuration dicts, each containing:
            - name: Display name for the project (e.g., "CMDM", "SFDC")
            - keys: List of SonarQube project keys
        mode: Query mode ('default', 'issues', 'ratings', 'vulnerabilities')
              Automatically selects the appropriate multi-project template

        Example:
            [
                {"name": "CMDM", "keys": ["cmdm-service", "cmdm-api"]},
                {"name": "SFDC", "keys": ["crm.bf-integration", "crm.bf-api"]}
            ]

    Returns:
        Tuple of (SQL query string, list of project names)

    Note:
        - Automatically selects mode-specific template from _MULTI_PROJECT_QUERIES
        - Uses CASE WHEN with LIKE patterns for key matching
        - SUM for count metrics (bugs, code_smells, vulnerabilities, ncloc)
        - AVG for rating metrics (reliability_rating, security_rating, etc.)
        - Returns status color (Red/Yellow/Green) per project based on reliability_rating
    """
    if not project_configs or len(project_configs) < 2:
        raise ValueError("Multi-project query requires at least 2 projects")

    where_parts = []
    case_clauses = []
    project_names = []

    for config in project_configs:
        project_name = config.get('name', 'UNKNOWN').upper().replace(' ', '_')
        project_names.append(project_name)
        keys = config.get('keys', [])

        if not keys:
            logger.warning(f"No keys found for project {project_name}, skipping")
            continue

        # Build LIKE patterns for each key
        # Use EXACT suffix match: app_identifier ends with ':project:{key}'
        # FIX C3: Escape LIKE wildcards (%, _) and single quotes to prevent injection
        # FIX: Use EXACT suffix pattern to prevent cross-project matches
        like_patterns = []
        for key in keys:
            if key and str(key).lower() not in ('null', 'none', ''):
                # Extract pattern from key - escape for safe LIKE pattern matching
                pattern = escape_like_wildcards(str(key).strip())
                # FIX: Use '!' as escape character (PostgreSQL requires exactly 1 char)
                like_patterns.append(f"LOWER(app_identifier) LIKE '%:project:{pattern.lower()}' ESCAPE '!'")

        if like_patterns:
            combined = ' OR '.join(like_patterns)
            where_parts.append(f"({combined})")
            case_clauses.append(f"WHEN ({combined}) THEN '{project_name}'")

    if not where_parts or len(where_parts) < 2:
        raise ValueError("Multi-project query requires at least 2 projects with valid keys")

    where_clause = ' OR '.join(where_parts)
    case_when_clauses = '\n            '.join(case_clauses)

    # Select query template based on mode (automatic template selection)
    query_template = _MULTI_PROJECT_QUERIES.get(mode)
    if not query_template:
        logger.warning(f"No multi-project query for mode={mode}, using default")
        query_template = _MULTI_PROJECT_QUERIES['default']

    sql = query_template.format(
        where_clause=where_clause,
        case_when_clauses=case_when_clauses
    )

    logger.info(f"Built SonarQube multi-project query for mode={mode}, projects={project_names}")

    return sql, project_names


# =============================================================================
# QUERY BUILDER - Constructs SQL with proper ID filtering
# =============================================================================

def build_static_sonar_query(
    project_keys: List[str],
    mode: str = 'default'
) -> Tuple[str, List[str]]:
    """
    Build static SQL query for SonarQube metrics.

    Uses LIKE pattern because:
    - DB app_identifier: instance:{uuid}:project:{key}
    - Mapping has just: {key}

    Args:
        project_keys: List of SonarQube project keys from mapping
                     (e.g., ['com.demo.crm.bf:crm-cptk-proxy'])
        mode: Query mode - 'default', 'issues', 'ratings', 'vulnerabilities'

    Returns:
        Tuple of (formatted SQL query, list of project keys used)
    """
    if not project_keys:
        logger.warning("No project keys provided for SonarQube query")
        return "", []

    # Build LIKE conditions for each project key
    # FIX C3: Escape LIKE wildcards (%, _) and single quotes to prevent injection
    # FIX: Use EXACT suffix pattern to prevent cross-project matches
    like_conditions = []
    used_keys = []

    for key in project_keys:
        if key is None:
            continue
        key_clean = str(key).strip()
        if key_clean and key_clean.lower() not in ('null', 'none', ''):
            # Escape LIKE wildcards and single quotes for safe pattern matching
            key_escaped = escape_like_wildcards(key_clean)
            like_conditions.append(f"app_identifier LIKE '%:project:{key_escaped}'")
            used_keys.append(key_clean)

    if not like_conditions:
        logger.warning("No valid project keys after filtering")
        return "", []

    # Join with OR
    app_identifier_filter = " OR ".join(like_conditions)

    # Get query template for mode
    query_template = STATIC_QUERIES.get(mode, STATIC_QUERY_SONAR_DEFAULT)

    # Format query
    formatted_query = query_template.format(app_identifier_filter=app_identifier_filter)

    logger.debug(f"Built SonarQube query for {len(used_keys)} project keys, mode={mode}")

    return formatted_query, used_keys


# =============================================================================
# RATING CONVERSION - 1-5 to A-E
# =============================================================================

def convert_rating_to_grade(rating_value: Optional[float]) -> str:
    """
    Convert SonarQube numeric rating (1-5) to letter grade (A-E).

    SonarQube uses:
    - 1 = A (Best)
    - 2 = B
    - 3 = C
    - 4 = D
    - 5 = E (Worst)

    Returns "Unknown" if rating is None or invalid.
    """
    if rating_value is None:
        return "Unknown"

    try:
        rating_int = int(float(rating_value))
        grades = {1: 'A', 2: 'B', 3: 'C', 4: 'D', 5: 'E'}
        return grades.get(rating_int, 'Unknown')
    except (ValueError, TypeError):
        return "Unknown"


def convert_grade_to_rating(grade: str) -> Optional[int]:
    """
    Convert letter grade (A-E) to SonarQube numeric rating (1-5).

    Returns None if grade is invalid.
    """
    grades = {'A': 1, 'B': 2, 'C': 3, 'D': 4, 'E': 5}
    return grades.get(grade.upper() if grade else None)


# =============================================================================
# THRESHOLDS - MUST MATCH CLIENT cardRatingConfig.ts EXACTLY
# =============================================================================

# From client: CODE_RELIABILITY and CODE_MAINTAINABILITY
RATING_THRESHOLDS = {
    'A': 'Green',    # GOOD (client: ["A"])
    'B': 'Yellow',   # NEEDS_IMPROVEMENT (client: ["B", "C"])
    'C': 'Yellow',   # NEEDS_IMPROVEMENT
    'D': 'Red',      # POOR (client: ["D", "E"])
    'E': 'Red',      # POOR
    'Unknown': 'Unknown',
}

# From client: CODE_COVERAGE - Updated to match legacy sonar_api.py thresholds
# Legacy API (sonar_api.py:383-392): >= 80% = Green, 50-79% = Yellow, < 50% = Red
COVERAGE_THRESHOLDS = {
    'good_min': 80,   # >= 80% = Green (matches legacy sonar_api.py:387)
    'poor_max': 50,   # < 50% = Red (matches legacy sonar_api.py:389)
    # 50% - 79.9% = Yellow (NEEDS_IMPROVEMENT)
}

# From client: DUPLICATED_LINES = { GOOD_MAX: 3, POOR_MIN: 5 }
DUPLICATED_LINES_THRESHOLDS = {
    'good_max': 3,    # <= 3% = Green (client: GOOD_MAX)
    'poor_min': 5,    # > 5% = Red (client: POOR_MIN)
    # 3% - 5% = Yellow (NEEDS_IMPROVEMENT)
}

# From client: OVERALL_QUALITY_RATING (stricter than individual ratings)
OVERALL_QUALITY_THRESHOLDS = {
    'A': 'Green',    # GOOD (client: ["A"])
    'B': 'Yellow',   # NEEDS_IMPROVEMENT (client: ["B"])
    'C': 'Red',      # POOR (client: ["C", "D", "E"])
    'D': 'Red',      # POOR
    'E': 'Red',      # POOR
    'Unknown': 'Unknown',
}


# =============================================================================
# STATUS DETERMINATION - Color coding based on metrics
# =============================================================================

def determine_status_color(metric_totals: Dict) -> str:
    """
    Determine status color based on coverage, then ratings, then bugs as fallback.

    FIXES (2026-02-04):
    - Return "Unknown" when NO data exists (not "Green")
    - Treat 0% coverage as Red (< 50% threshold)
    - Distinguish NULL coverage from 0% coverage via has_coverage_data flag

    For DEFAULT mode (code quality metrics without vulnerability data):

    Priority Rules (applied in order):
    1. No data check:
       - No real data exists → Unknown

    2. Coverage-based (when coverage data available):
       - Coverage < 50% → Red (including 0%)
       - Coverage < 80% → Yellow

    3. Rating-based (reliability and maintainability) - MATCHES LEGACY API:
       - D/E (>=4) → Red
       - B/C (2-3) → Yellow
       - A (=1) → Green

    4. Bug count fallback (when no coverage or rating data):
       - bugs > 10 → Red
       - bugs > 0 → Yellow
       - else → Green

    Status Thresholds (matches legacy sonar_api.py):
    | Metric | Green | Yellow | Red |
    |--------|-------|--------|-----|
    | Coverage | >= 80% | 50-79% | < 50% |
    | Reliability Rating | A (1) | B,C (2-3) | D,E (4-5) |
    | Maintainability Rating | A (1) | B,C (2-3) | D,E (4-5) |

    Args:
        metric_totals: Dict with keys like 'bugs', 'code_smells', 'coverage',
                       'coverage_avg', 'reliability_rating', 'maintainability_rating',
                       'has_coverage_data' (bool flag for coverage existence)

    Returns:
        'Red', 'Yellow', 'Green', or 'Unknown'
    """
    # Normalize keys to lowercase
    metrics_lower = {k.lower(): v for k, v in metric_totals.items()}

    # Safe conversion helpers
    def safe_float(val):
        try:
            return float(val) if val is not None else 0
        except (ValueError, TypeError):
            return 0

    def safe_int(val):
        try:
            return int(float(val)) if val is not None else 0
        except (ValueError, TypeError):
            return 0

    # =========================================================================
    # FIX 1: Check has_coverage_data flag (set by _extract_metric_totals)
    # =========================================================================
    has_coverage_data = metrics_lower.get('has_coverage_data', False)

    # Get raw values to check if data exists
    coverage_raw = metrics_lower.get('coverage') or metrics_lower.get('coverage_avg')
    reliability_rating_raw = metrics_lower.get('reliability_rating') or metrics_lower.get('reliability_rating_avg')
    maintainability_rating_raw = metrics_lower.get('maintainability_rating') or metrics_lower.get('maintainability_rating_avg')
    bugs_raw = metrics_lower.get('bugs')

    # =========================================================================
    # FIX 2: Return "Unknown" if NO real data exists
    # =========================================================================
    # Real data exists if:
    # - has_coverage_data flag is True (coverage was explicitly tracked)
    # - coverage_raw is not None (FIX BUG-2: Include 0% as valid data, not default)
    # - ratings are non-zero (0 rating is not a valid SonarQube rating)
    # - bugs count is non-zero (actual bug data)
    has_any_data = (
        has_coverage_data or
        (coverage_raw is not None) or  # FIX BUG-2: 0% coverage is real data, not default
        (reliability_rating_raw is not None and reliability_rating_raw != 0) or
        (maintainability_rating_raw is not None and maintainability_rating_raw != 0) or
        (bugs_raw is not None and bugs_raw != 0)
    )

    if not has_any_data:
        return "Unknown"  # FIX: Was returning "Green" for all-zero/no-data cases

    # Convert to usable values
    coverage = safe_float(coverage_raw) if coverage_raw is not None else 0
    reliability_rating = safe_int(reliability_rating_raw) if reliability_rating_raw is not None else 0
    maintainability_rating = safe_int(maintainability_rating_raw) if maintainability_rating_raw is not None else 0
    bugs = safe_int(bugs_raw) if bugs_raw is not None else 0

    # =========================================================================
    # FIX 3: Check coverage ONLY if coverage data exists (includes 0%)
    # =========================================================================
    if has_coverage_data or coverage_raw is not None:
        if coverage < 50:  # 0% is now correctly caught!
            return "Red"

    # Priority 2: Rating-based (worst of reliability and maintainability)
    worst_rating = max(reliability_rating, maintainability_rating)
    if worst_rating >= 4:  # D or E
        return "Red"

    # Priority 3: Coverage Yellow zone (only if coverage data exists)
    if (has_coverage_data or coverage_raw is not None) and coverage < 80:
        return "Yellow"

    # Priority 4: Rating Yellow zone (B or C = 2 or 3) - matches legacy API
    if worst_rating in [2, 3]:
        return "Yellow"

    # Priority 5: Rating Green (A only = 1) - matches legacy API
    if worst_rating == 1:
        return "Green"

    # Priority 6: Bug count fallback (when no coverage or rating data)
    if bugs > 10:
        return "Red"
    if bugs > 0:
        return "Yellow"

    # Green: No significant issues
    return "Green"


# =============================================================================
# RANKING QUERY DETECTION - For allowing queries without project mapping
# =============================================================================

def is_ranking_query(user_query: str) -> bool:
    """
    Detect if query is a ranking/comparison query (can run without project mapping).

    Returns True for queries like:
    - "top 10 projects with most bugs"
    - "worst code quality projects"
    - "projects with highest duplication"
    - "show all projects"

    Args:
        user_query: User's natural language query

    Returns:
        True if ranking/comparison query, False otherwise
    """
    query_lower = user_query.lower()

    ranking_patterns = [
        r'\btop\s+\d+',  # "top 10", "top 5"
        r'\bworst\b',    # "worst projects"
        r'\bbest\b',     # "best projects"
        r'\bhighest\b',  # "highest bugs"
        r'\blowest\b',   # "lowest coverage"
        r'\bmost\b',     # "most vulnerable"
        r'\bleast\b',    # "least bugs"
        r'\ball\s+projects',  # "all projects"
        r'\bshow\s+all',      # "show all"
        r'\blist\s+all',      # "list all"
        r'\bcompare\s+all',   # "compare all"
    ]

    return any(re.search(pattern, query_lower) for pattern in ranking_patterns)


# =============================================================================
# CATEGORY KEYWORDS - For TF-IDF matching in query library
# =============================================================================

CATEGORY_KEYWORDS = {
    'basic_count': [
        'count', 'how many', 'total', 'number of', 'show', 'list', 'get'
    ],
    'bugs_analysis': [
        'bugs', 'bug', 'defect', 'defects', 'error', 'errors', 'issue', 'issues'
    ],
    'code_smells': [
        'code smell', 'code smells', 'smell', 'smells', 'maintainability issue',
        'technical debt', 'debt'
    ],
    'vulnerabilities': [
        'vulnerability', 'vulnerabilities', 'security issue', 'security issues',
        'security', 'secure', 'unsafe', 'exploit'
    ],
    'coverage_analysis': [
        'coverage', 'test coverage', 'code coverage', 'unit test', 'testing',
        'covered', 'uncovered', 'lines to cover'
    ],
    'reliability_rating': [
        'reliability', 'reliability rating', 'reliable', 'bug rating'
    ],
    'security_rating': [
        'security rating', 'security grade', 'vulnerability rating'
    ],
    'maintainability_rating': [
        'maintainability', 'maintainability rating', 'sqale', 'technical debt rating',
        'maintainable', 'maintainability posture'
    ],
    'duplication': [
        'duplication', 'duplicated', 'duplicate', 'duplicated lines', 'code duplication',
        'copy paste', 'redundant'
    ],
    'overall_quality': [
        'quality', 'code quality', 'overall', 'all metrics', 'status', 'posture',
        'health', 'summary'
    ],
}

# Severity/Rating keywords for query classification
SEVERITY_KEYWORDS = {
    'critical': ['critical', 'blocker', 'severe', 'urgent', 'emergency'],
    'high': ['high', 'major', 'important', 'significant'],
    'medium': ['medium', 'moderate', 'normal'],
    'low': ['low', 'minor', 'trivial', 'info', 'informational'],
}

# Rating grade keywords
RATING_KEYWORDS = {
    'good': ['A', 'excellent', 'good', 'great', 'best', 'green'],
    'moderate': ['B', 'C', 'moderate', 'average', 'okay', 'yellow'],
    'poor': ['D', 'E', 'poor', 'bad', 'worst', 'red', 'failing'],
}


# =============================================================================
# MODE DETECTION - Determine query mode from user question
# =============================================================================

def detect_mode_from_query(user_query: str) -> str:
    """
    Detect the appropriate mode based on user query keywords.

    Returns one of: 'issues', 'vulnerabilities', 'ratings', 'default'
    """
    query_lower = user_query.lower()

    # Check for vulnerabilities mode
    vuln_keywords = ['vulnerability', 'vulnerabilities', 'security issue', 'security vulnerability']
    for kw in vuln_keywords:
        if kw in query_lower:
            return 'vulnerabilities'

    # Check for issues mode (bugs, code smells)
    issues_keywords = ['bug', 'bugs', 'code smell', 'code smells', 'defect', 'technical debt']
    for kw in issues_keywords:
        if kw in query_lower:
            return 'issues'

    # Check for ratings mode
    # FIX H9: Use complete words instead of 'duplicat' prefix to avoid false positives
    ratings_keywords = [
        'rating', 'ratings', 'coverage', 'maintainability', 'reliability rating',
        'security rating', 'grade', 'duplicated', 'duplication', 'duplicate lines'
    ]
    for kw in ratings_keywords:
        if kw in query_lower:
            return 'ratings'

    # Default: return all metrics
    return 'default'


# =============================================================================
# PROJECT KEY EXTRACTION - Extract keys from project mapping
# =============================================================================

def extract_sonar_project_keys(project_mapping: Dict) -> List[str]:
    """
    Extract SonarQube project keys from project mapping.

    Supports TWO formats:

    Format 1 (flat - from server_sonar.py):
    {
        "sonarqube": "key1,key2,key3",  # Comma-separated keys at top level
        "resolved_projects": ["NWRI"]
    }

    Format 2 (nested - legacy):
    {
        "project_name": {
            "sonarqube": "key1,key2,key3"  # Comma-separated keys
        }
    }

    Returns list of individual project keys.
    """
    keys = []

    if not project_mapping:
        return keys

    # Format 1: Flat structure with "sonarqube" key at top level
    if 'sonarqube' in project_mapping:
        sonar_keys = project_mapping.get('sonarqube')
        if sonar_keys:
            # Handle both string and list formats
            if isinstance(sonar_keys, str):
                for key in sonar_keys.split(','):
                    key_clean = key.strip()
                    if key_clean and key_clean.lower() not in ('null', 'none', ''):
                        keys.append(key_clean)
            elif isinstance(sonar_keys, list):
                for key in sonar_keys:
                    key_clean = str(key).strip()
                    if key_clean and key_clean.lower() not in ('null', 'none', ''):
                        keys.append(key_clean)
        return keys

    # Format 2: Nested structure (legacy)
    for project_name, mappings in project_mapping.items():
        if isinstance(mappings, dict):
            sonar_keys = mappings.get('sonarqube')
            if sonar_keys:
                # Split by comma and clean each key
                for key in str(sonar_keys).split(','):
                    key_clean = key.strip()
                    if key_clean and key_clean.lower() not in ('null', 'none', ''):
                        keys.append(key_clean)

    return keys


# =============================================================================
# UTILITY FUNCTIONS
# =============================================================================

def format_metric_value(value: Optional[float], metric_type: str) -> str:
    """
    Format metric value for display based on metric type.
    """
    if value is None:
        return "N/A"

    try:
        val = float(value)

        # Ratings: convert to grade
        if metric_type in ('reliability_rating', 'security_rating', 'maintainability_rating', 'sqale_rating'):
            return convert_rating_to_grade(val)

        # Percentages
        if metric_type in ('coverage', 'duplicated_lines_density'):
            return f"{val:.1f}%"

        # Counts
        if metric_type in ('bugs', 'code_smells', 'vulnerabilities', 'ncloc'):
            return f"{int(val):,}"

        # Technical debt (sqale_index is in minutes)
        if metric_type == 'sqale_index':
            hours = val / 60
            if hours >= 24:
                days = hours / 8  # Assuming 8-hour workday
                return f"{days:.1f} days"
            return f"{hours:.1f} hours"

        # Default: return as-is with 2 decimal places
        return f"{val:.2f}"

    except (ValueError, TypeError):
        return str(value)


def get_metric_display_name(metric_type: str) -> str:
    """
    Get human-readable display name for metric type.

    Includes all columns from:
    - code_quality_metrics table (bugs, code_smells, ratings, coverage, etc.)
    - code_vulnerabilities table (critical_issues, high_issues, etc.)
    """
    display_names = {
        # Standard code_quality_metrics fields
        'bugs': 'Bugs',
        'code_smells': 'Code Smells',
        'vulnerabilities': 'Vulnerabilities',
        'reliability_rating': 'Reliability Rating',
        'security_rating': 'Security Rating',
        'maintainability_rating': 'Maintainability Rating',
        'sqale_rating': 'Maintainability Rating',
        'coverage': 'Code Coverage',
        'duplicated_lines_density': 'Duplicated Lines %',
        'ncloc': 'Lines of Code',
        'sqale_index': 'Technical Debt',
        'sqale_index_minutes': 'Technical Debt (min)',
        'sqale_index_hours': 'Technical Debt (hrs)',
        'sqale_index_days': 'Technical Debt (days)',
        'lines_to_cover': 'Lines to Cover',
        'uncovered_lines': 'Uncovered Lines',
        'duplicated_blocks': 'Duplicated Blocks',
        'duplicated_lines': 'Duplicated Lines Count',

        # Vulnerability severity breakdown (from code_vulnerabilities table)
        'total_issues': 'Total Issues',
        'critical_issues': 'Critical Issues',
        'high_issues': 'High Issues',
        'medium_issues': 'Medium Issues',
        'low_issues': 'Low Issues',
        'top_issue_types': 'Top Issue Types',

        # Calculated density metrics
        'bugs_per_1k_loc': 'Bug Density (per 1K LOC)',
        'vulns_per_1k_loc': 'Vuln Density (per 1K LOC)',
        'bugs_per_1k_lines': 'Bug Density (per 1K LOC)',
        'code_smells_per_1k_lines': 'Smell Density (per 1K LOC)',

        # Project identification
        'project_name': 'Project',
        'app_identifier': 'App Identifier',

        # Status/ranking (usually skipped but included for completeness)
        'status': 'Status',
        'rank': 'Rank',
    }
    return display_names.get(metric_type, metric_type.replace('_', ' ').title())


# =============================================================================
# METADATA EXTRACTION - For cache validation (matches Snyk implementation)
# =============================================================================

def extract_metadata_from_question(
    user_question: str,
    project_mapping: Dict
) -> Dict[str, Any]:
    """
    Extract projects and time_period from user question for metadata validation.

    Args:
        user_question: Natural language query from user
        project_mapping: Full project mapping dictionary

    Returns:
        {
            "projects": ["CMDM", "customer mdm", "com.demo.mdm.cmdm"],
            "time_period": "last 7 days"  # or None
        }
    """
    import re

    projects = []
    time_period = None

    # Project extraction with fuzzy matching
    if not project_mapping:
        return {"projects": [], "time_period": None}

    for project_key, data in project_mapping.items():
        if not isinstance(data, dict):
            continue

        # Get synonyms for this project
        synonyms = data.get("synonyms", [])
        if isinstance(synonyms, str):
            synonyms = [synonyms]

        # Get SonarQube keys for this project
        sonar_keys = data.get("sonarqube", "")
        if isinstance(sonar_keys, str):
            sonar_keys = [k.strip() for k in sonar_keys.split(",") if k.strip()]
        else:
            sonar_keys = []

        # Check if any synonym matches the query
        for synonym in synonyms:
            if synonym and synonym.lower() in user_question.lower():
                # Add project key
                projects.append(project_key)
                # Add all synonyms for matching flexibility
                projects.extend(synonyms)
                # Add SonarQube keys for database matching
                projects.extend(sonar_keys)
                break

    # Deduplicate and filter empty strings
    projects = list(set([p for p in projects if p and str(p).strip()]))

    # Time pattern extraction with regex
    time_patterns = [
        (r'last\s+(\d+)\s+days?', lambda m: f"last {m.group(1)} days"),
        (r'past\s+(\d+)\s+days?', lambda m: f"past {m.group(1)} days"),
        (r'last\s+(\d+)\s+weeks?', lambda m: f"last {m.group(1)} weeks"),
        (r'past\s+(\d+)\s+weeks?', lambda m: f"past {m.group(1)} weeks"),
        (r'last\s+(\d+)\s+months?', lambda m: f"last {m.group(1)} months"),
        (r'past\s+(\d+)\s+months?', lambda m: f"past {m.group(1)} months"),
        (r'last\s+week', lambda m: "last week"),
        (r'this\s+week', lambda m: "this week"),
        (r'last\s+month', lambda m: "last month"),
        (r'this\s+month', lambda m: "this month"),
        (r'yesterday', lambda m: "yesterday"),
        (r'today', lambda m: "today"),
    ]

    for pattern, formatter in time_patterns:
        match = re.search(pattern, user_question.lower())
        if match:
            time_period = formatter(match)
            break

    logger.info(f"[METADATA] Extracted from query: projects={len(projects)}, time_period={time_period}")

    return {
        "projects": projects,
        "time_period": time_period
    }
