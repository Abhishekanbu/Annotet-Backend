#!/usr/bin/env python3
"""
Dynamic configuration loader for Snyk SQL Agent

Loads app names, synonyms, and Snyk identifiers from project_mapping.json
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
        "cmdm", "fatpipe", "message bridge", "crm", "tso", "sso", "teachables",
        "bookfairs", "sfdc", "aso", "nwri", "classroom"
    ],
    "VULNERABILITY_DISCOVERY": [
        "how many", "total", "count", "list", "show", "all",
        "what", "which", "vulnerabilities", "issues", "bugs", "flaws",
        "exists", "found", "discovered"
    ],
    "SEVERITY_ANALYSIS": [
        "critical", "high", "medium", "low", "severity", "serious",
        "dangerous", "risky", "safe", "score", "cvss", "rating"
    ],
    "TIME_BASED": [
        "last", "past", "days", "weeks", "months", "today",
        "yesterday", "daily", "weekly", "monthly", "trend",
        "over time", "time series", "historical", "discovered",
        "found", "first seen", "last seen"
    ],
    "PACKAGE_ANALYSIS": [
        "package", "dependency", "library", "module", "npm",
        "maven", "pip", "gem", "composer", "version",
        "installed", "uses", "depends on"
    ],
    "CVE_CWE_TRACKING": [
        "cve", "cwe", "vulnerability code", "vulnerability id",
        "nvd", "national vulnerability database", "common weakness",
        "common vulnerabilities", "exploit", "attack"
    ],
    "FIXABILITY_ANALYSIS": [
        "fixable", "patchable", "upgradable", "fix available",
        "patch available", "upgrade available", "remediation",
        "resolution", "can fix", "can patch", "can upgrade"
    ],
    "COMPARISON": [
        "compare", "comparison", "vs", "versus", "difference",
        "better", "worse", "more", "less", "between"
    ],
    "TOP_K": [
        "top", "worst", "best", "most", "least", "highest",
        "lowest", "first", "bottom", "ranked", "ranking"
    ],
    "AGGREGATION": [
        "average", "mean", "avg", "sum", "total", "max",
        "min", "maximum", "minimum", "statistics", "stats",
        "summary", "breakdown", "distribution"
    ]
}

SEVERITY_KEYWORDS = {
    "CRITICAL": [
        "critical", "severe", "blocker", "urgent", "emergency",
        "catastrophic", "extremely dangerous"
    ],
    "HIGH": [
        "high", "major", "serious", "important", "significant",
        "dangerous", "risky"
    ],
    "MEDIUM": [
        "medium", "moderate", "intermediate", "normal",
        "standard", "average"
    ],
    "LOW": [
        "low", "minor", "trivial", "small", "negligible",
        "informational", "info"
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
LLM_MAX_TOKENS = 8000       # Maximum tokens for SQL query response
LLM_TIMEOUT_SECONDS = 45    # API call timeout (increased from 30s for Gemini latency)

# Models that don't support temperature parameter (e.g., GPT-5 family)
MODELS_WITHOUT_TEMPERATURE = ["gpt-5"]  # Prefix match: gpt-5, gpt-5-turbo, etc.

# Provider-specific endpoints
GEMINI_LOCATION = "us-central1"         # Vertex AI region
GEMINI_API_VERSION = "v1"               # Vertex AI API version

# ============================================================================
# Severity Thresholds (Color Coding)
# ============================================================================
# These thresholds determine status colors based on vulnerability severity.
# Used across snyk_api.py, snyk_adapter.py, and server_snyk.py.
#
# Rationale (matches snyk_api.py color coding for consistency):
# - Red (Critical): Has CRITICAL severity vulnerabilities = Immediate action required
# - Yellow (Warning): Has HIGH severity vulnerabilities (no CRITICAL) = Needs attention
# - Green (Healthy): No CRITICAL or HIGH severity = Acceptable security posture

SEVERITY_STATUS_COLORS = {
    "CRITICAL": "Red",    # Critical vulnerabilities = Red status
    "HIGH": "Yellow",     # High vulnerabilities (no critical) = Yellow status
    "MEDIUM": "Green",    # Only medium/low vulnerabilities = Green status
    "LOW": "Green"        # Only low vulnerabilities = Green status
}

# NOTE: PROMPT_SYNONYMS_TEXT was removed in refactoring (2025-11-28)
# Synonym handling is now done via snyk_query_library.json examples and LLM's built-in understanding
# The prompts in the SQL agents embed domain-specific patterns directly

# ============================================================================
# Dynamic Configuration (Loaded from project_mapping.json)
# ============================================================================

def load_snyk_config_from_project_mapping(project_mapping_path: str = None) -> Dict:
    """
    Load Snyk-specific configuration from project_mapping.json

    NOTE: We only load KNOWN_APP_NAMES for fuzzy matching.
    Project IDs are resolved DYNAMICALLY per request via check_for_project_name_mapping().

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
        raise FileNotFoundError(
            f"project_mapping.json not found at: {project_mapping_path}\n"
            f"Ensure file exists in src/data/ directory"
        )

    with open(project_mapping_path, 'r', encoding='utf-8') as f:
        project_mapping = json.load(f)

    # Build KNOWN_APP_NAMES from project_mapping.json (for fuzzy matching only)
    known_app_names = {}

    for project_key, project_data in project_mapping.items():
        # Extract synonyms (user-friendly names)
        synonyms = project_data.get('synonyms', [])
        if synonyms:
            # Use first synonym as canonical name, rest as alternatives
            canonical = synonyms[0].replace('/', '_').replace('-', '_').lower()
            known_app_names[canonical] = synonyms

    return {
        'KNOWN_APP_NAMES': known_app_names
    }

# ============================================================================
# Initialize on Import
# ============================================================================

# Load dynamic config (will be used by SQL Agent for fuzzy matching only)
_dynamic_config = load_snyk_config_from_project_mapping()
KNOWN_APP_NAMES = _dynamic_config['KNOWN_APP_NAMES']

# NOTE: Project IDs and Org IDs are NOT statically loaded.
# They are resolved DYNAMICALLY per request via:
#   check_for_project_name_mapping(project_name, "snyk")
# This returns the specific Snyk project IDs for that project only.

# ============================================================================
# Severity Threshold Configuration (for color coding in adapter)
# ============================================================================
# These thresholds determine table color coding in the UI:
# - RED: Result contains CRITICAL severity vulnerabilities
# - YELLOW: Result contains HIGH severity vulnerabilities (but no CRITICAL)
# - GREEN: No CRITICAL or HIGH severity vulnerabilities

SEVERITY_THRESHOLD_RED = ['CRITICAL']  # Red color if these severities present
SEVERITY_THRESHOLD_YELLOW = ['HIGH']   # Yellow color if these severities present (but no CRITICAL)
# GREEN is implicit: No CRITICAL or HIGH

# Statistics
def print_config_stats():
    """Log configuration statistics"""
    logger.info("=" * 80)
    logger.info("📊 SNYK SQL AGENT - CONFIGURATION STATISTICS")
    logger.info("=" * 80)
    logger.info(f"Total Snyk apps with synonyms: {len(KNOWN_APP_NAMES)}")
    logger.info(f"Total app name synonyms: {sum(len(syns) for syns in KNOWN_APP_NAMES.values())}")
    logger.info("")
    logger.info("NOTE: Snyk project IDs are resolved DYNAMICALLY per request")
    logger.info("      via check_for_project_name_mapping() for each query.")
    logger.info("")

# ============================================================================
# Smart Router - Simple Query Detection
# ============================================================================

def is_simple_query(user_query: str) -> bool:
    """
    Determine if query can use static SQL (no LLM needed).
    Uses phrase-based detection for accuracy.

    Simple queries (return True - use static SQL):
    - "vulnerabilities in CPTK"
    - "security issues for CMDM"
    - "how many critical bugs in SFDC"
    - "snyk status for Bookfairs"
    - "current vulnerability count"

    Complex queries (return False - use LLM):
    - "vulnerabilities discovered last 30 days" → time-based
    - "compare CPTK vs CMDM vulnerabilities" → comparison
    - "top 10 most vulnerable packages" → ranking
    - "projects with more than 5 critical issues" → threshold
    - "CVE-2024-1234 affected projects" → specific CVE lookup
    - "fixable vulnerabilities" → requires is_fixable filter
    - "vulnerabilities by package" → aggregation by package

    Returns:
        True = Use static query (fast path)
        False = Use LLM query generation (flexible path)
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
        r'since\s+\w+',             # "since January"
        r'\d+\s+days?\s+ago',       # "30 days ago"
        r'this\s+week',
        r'this\s+month',
        r'this\s+year',
        r'discovered\s+in',         # "discovered in last X"
        r'found\s+in\s+last',       # "found in last X days"
        r'recent\s+vulnerabilities',  # "recent vulnerabilities"
        r'new\s+vulnerabilities',    # "new vulnerabilities"
        r'newly\s+(?:discovered|found)',  # "newly discovered"
    ]

    # 2. Comparison patterns
    comparison_patterns = [
        r'\bvs\b',                   # "CPTK vs CMDM"
        r'\bversus\b',
        r'compare\s+\w+',           # "compare CPTK"
        r'between\s+\w+\s+and\s+\w+',  # "between CPTK and CMDM"
    ]

    # 3. Ranking patterns
    ranking_patterns = [
        r'top\s+\d+',               # "top 10 projects"
        r'bottom\s+\d+',
        r'best\s+\d+',
        r'worst\s+\d+',
        r'most\s+\w+',              # "most vulnerable"
        r'least\s+\w+',
        r'highest\s+\d*',
        r'lowest\s+\d*',
    ]

    # 4. Threshold patterns
    threshold_patterns = [
        r'more\s+than\s+\d+',       # "more than 10 issues"
        r'less\s+than\s+\d+',
        r'greater\s+than',
        r'fewer\s+than',
        r'above\s+\d+',
        r'below\s+\d+',
        r'exceeds?\s+\d+',
        r'over\s+\d+\s+(?:cvss|score)',  # "over 7.0 cvss"
        r'cvss\s*(?:>|>=|<|<=)\s*\d+',   # "cvss > 7"
    ]

    # 5. Fixability/remediation patterns (require is_fixable filter)
    fixability_patterns = [
        r'fixable',                 # "fixable vulnerabilities"
        r'patchable',               # "patchable issues"
        r'upgradable',
        r'remediable',
        r'fix\s+available',
        r'patch\s+available',
        r'can\s+(?:be\s+)?fix',
        r'has\s+(?:a\s+)?fix',
    ]

    # 6. Package/dependency analysis patterns
    package_patterns = [
        r'by\s+package',            # "vulnerabilities by package"
        r'per\s+package',
        r'group\s+by',
        r'breakdown\s+by',
        r'which\s+packages?',       # "which packages have vulnerabilities"
        r'what\s+packages?',
        r'affected\s+packages?',
    ]

    # 7. Specific CVE/CWE lookup patterns
    cve_patterns = [
        r'cve-\d{4}-\d+',           # "CVE-2024-1234"
        r'cwe-\d+',                 # "CWE-79"
        r'exploit\w*',              # "exploitable", "exploit maturity"
    ]

    # 8. Multiple projects (comma or semicolon separated)
    if re.search(r'\w+\s*[,;]\s*\w+', query_lower):
        return False  # Complex - multiple projects

    # 9. Complex keywords that always need LLM
    complex_keywords = [
        'trend', 'trends', 'trending',
        'history', 'historical',
        'rank', 'ranking', 'ranked',
        'percentile',
        'daily', 'weekly', 'monthly', 'yearly',
        'distribution',
        'aging', 'aged', 'old',     # "aging vulnerabilities", "vulnerabilities older than"
        'stale',
        'remediation',
        'resolution',
    ]

    # Check all patterns
    all_patterns = (
        time_patterns +
        comparison_patterns +
        ranking_patterns +
        threshold_patterns +
        fixability_patterns +
        package_patterns +
        cve_patterns
    )

    for pattern in all_patterns:
        if re.search(pattern, query_lower):
            return False  # Complex query - use LLM

    for keyword in complex_keywords:
        if keyword in query_lower:
            return False  # Complex query - use LLM

    # ============================================
    # SIMPLE PATTERNS (use static SQL) - return True
    # ============================================
    # - "vulnerabilities in CPTK"
    # - "security issues for CMDM"
    # - "how many critical bugs"
    # - "current vulnerability count"
    # - "snyk status"
    # - "show vulnerabilities"
    # - "total vulnerabilities"

    return True  # Simple query - use static SQL


def is_simple_multi_project_query(user_query: str) -> bool:
    """
    Determine if query is a multi-project comparison that can use static SQL.

    Multi-project static queries (return True - use static SQL):
    - "compare CMDM vs SFDC vulnerabilities"
    - "SFDC; CMDM; CPTK security status"
    - "vulnerabilities in CMDM and SFDC"
    - "CMDM, SFDC vulnerabilities"

    Complex multi-project queries (return False - use LLM):
    - "compare CMDM vs SFDC last 7 days" → has date filter
    - "CMDM vs SFDC vulnerability trend" → time-based
    - "compare all 10 projects" → too many projects (>5)
    - "top 10 vulnerable projects" → ranking without specific projects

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
        r'\w+\s+and\s+\w+\s+(?:vulnerabilities?|security|issues?)',  # "CMDM and SFDC vulnerabilities"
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
        'discovered in', 'found in last',
        'recent', 'new', 'newly',
    ]

    for keyword in time_keywords:
        if keyword in query_lower:
            return False  # Time-based query - use LLM

    # ============================================
    # STEP 4: EXCLUSION - Ranking without specific projects
    # ============================================
    ranking_patterns = [
        r'top\s+\d+',                       # "top 10 vulnerable projects"
        r'bottom\s+\d+',
        r'worst\s+\d+',
        r'best\s+\d+',
        r'most\s+vulnerable\s+projects?',   # ranking, not comparison
        r'least\s+vulnerable\s+projects?',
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
        skip_words = {'compare', 'vulnerabilities', 'vulnerability', 'security', 'issues',
                      'status', 'show', 'get', 'what', 'are', 'the', 'for', 'in', 'of',
                      'between', 'how', 'many', 'all', 'is', ''}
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
# Static SQL Query Templates
# ============================================================================

# Returns all severity counts: CRITICAL, HIGH, MEDIUM, and LOW
# Column naming MUST match EXACTLY what LLM returns (snyk_query_library.json)
# LLM uses: critical_count, high_count, medium_count, low_count, total_vulnerabilities
STATIC_QUERY_SNYK = """
SELECT
  cv_outer.app_identifier,

  -- Severity Counts
  COUNT(*) AS total_vulnerabilities,
  COUNT(*) FILTER (WHERE cv_outer.severity = 'CRITICAL') AS critical_count,
  COUNT(*) FILTER (WHERE cv_outer.severity = 'HIGH') AS high_count,
  COUNT(*) FILTER (WHERE cv_outer.severity = 'MEDIUM') AS medium_count,

  -- CVSS Scores
  ROUND(MAX(cv_outer.cvss_score)::NUMERIC, 1) AS max_cvss_score,
  ROUND(AVG(cv_outer.cvss_score)::NUMERIC, 1) AS avg_cvss_score,

  -- Patchability & Fixability
  COUNT(*) FILTER (WHERE cv_outer.is_patchable = true) AS patchable_count,
  COUNT(*) FILTER (WHERE cv_outer.is_fixable = false) AS unfixable_count,

  -- Exploit Maturity
  COUNT(*) FILTER (WHERE cv_outer.exploit_maturity = 'mature') AS mature_exploit_count,
  COUNT(*) FILTER (WHERE cv_outer.exploit_maturity = 'proof-of-concept') AS poc_exploit_count,
  COUNT(*) FILTER (WHERE cv_outer.exploit_maturity = 'no-known-exploit') AS no_exploit_count,

  -- Dates
  MIN(cv_outer.first_discovered_at)::DATE AS oldest_vuln_date,
  MAX(cv_outer.last_seen_at)::DATE AS latest_last_seen,

  -- Packages (existing)
  STRING_AGG(DISTINCT cv_outer.package_name, ', ' ORDER BY cv_outer.package_name) FILTER (WHERE cv_outer.package_name IS NOT NULL) AS top_vulnerable_packages,

  -- NEW: CVE/CWE Tracking (Flatten arrays via correlated subquery)
  (
    SELECT STRING_AGG(DISTINCT cve, ', ' ORDER BY cve)
    FROM (
      SELECT unnest(cv_inner.cve_ids) AS cve
      FROM public.code_vulnerabilities cv_inner
      WHERE cv_inner.source = 'SNYK'
        AND cv_inner.status = 'OPEN'
        AND cv_inner.is_fixable = true
        AND cv_inner.severity IN ('CRITICAL', 'HIGH', 'MEDIUM')
        AND LOWER(cv_inner.app_identifier) = ANY({app_ids}::text[])
        AND cv_inner.app_identifier = cv_outer.app_identifier
    ) unnested_cves
    WHERE cve IS NOT NULL
  ) AS cve_list,
  (
    SELECT STRING_AGG(DISTINCT cwe, ', ' ORDER BY cwe)
    FROM (
      SELECT unnest(cv_inner.cwe_ids) AS cwe
      FROM public.code_vulnerabilities cv_inner
      WHERE cv_inner.source = 'SNYK'
        AND cv_inner.status = 'OPEN'
        AND cv_inner.is_fixable = true
        AND cv_inner.severity IN ('CRITICAL', 'HIGH', 'MEDIUM')
        AND LOWER(cv_inner.app_identifier) = ANY({app_ids}::text[])
        AND cv_inner.app_identifier = cv_outer.app_identifier
    ) unnested_cwes
    WHERE cwe IS NOT NULL
  ) AS cwe_list,

  -- NEW: Vulnerability Titles (top 5 most common)
  STRING_AGG(DISTINCT cv_outer.title, ' | ' ORDER BY cv_outer.title) FILTER (WHERE cv_outer.title IS NOT NULL) AS top_vulnerability_titles,

  -- NEW: Version Information
  STRING_AGG(DISTINCT cv_outer.package_version, ', ') FILTER (WHERE cv_outer.package_version IS NOT NULL) AS vulnerable_versions,
  (
    SELECT STRING_AGG(DISTINCT ver, ', ' ORDER BY ver)
    FROM (
      SELECT unnest(cv_inner.fixed_in_versions) AS ver
      FROM public.code_vulnerabilities cv_inner
      WHERE cv_inner.source = 'SNYK'
        AND cv_inner.status = 'OPEN'
        AND cv_inner.is_fixable = true
        AND cv_inner.severity IN ('CRITICAL', 'HIGH', 'MEDIUM')
        AND LOWER(cv_inner.app_identifier) = ANY({app_ids}::text[])
        AND cv_inner.app_identifier = cv_outer.app_identifier
    ) unnested_versions
    WHERE ver IS NOT NULL
  ) AS fixed_versions

FROM public.code_vulnerabilities cv_outer
WHERE cv_outer.source = 'SNYK'
  AND cv_outer.status = 'OPEN'
  AND cv_outer.is_fixable = true
  AND cv_outer.severity IN ('CRITICAL', 'HIGH', 'MEDIUM')
  AND LOWER(cv_outer.app_identifier) = ANY({app_ids}::text[])
GROUP BY cv_outer.app_identifier
ORDER BY total_vulnerabilities DESC
LIMIT 200;
"""


def build_static_snyk_query(app_identifiers: List[str]) -> str:
    """
    Build static Snyk query with injected app identifiers.

    Args:
        app_identifiers: List of Snyk app identifiers
            (e.g., ['organization:xxx:project:yyy'])

    Returns:
        Executable SQL query string

    Note:
        - Returns all severities: CRITICAL, HIGH, MEDIUM, and LOW
        - Includes CVSS metadata for risk assessment
    """
    # Format IDs for PostgreSQL array
    app_array = "ARRAY[" + ", ".join([f"'{aid.lower()}'" for aid in app_identifiers]) + "]" if app_identifiers else "ARRAY[]"

    return STATIC_QUERY_SNYK.format(app_ids=app_array)


# ============================================================================
# Multi-Project Static SQL Query Template
# ============================================================================
# Used for comparison queries like "compare CMDM vs SFDC vulnerabilities"
# Uses org_id pattern matching for efficient filtering of projects with many sub-projects

STATIC_QUERY_SNYK_MULTI_PROJECT = """
WITH project_data AS (
  SELECT
    CASE {case_when_clauses} END AS org_name,
    cv_outer.app_identifier AS project_id,
    COUNT(*) AS total_vulnerabilities,
    COUNT(*) FILTER (WHERE cv_outer.severity = 'CRITICAL') AS critical_count,
    COUNT(*) FILTER (WHERE cv_outer.severity = 'HIGH') AS high_count,
    COUNT(*) FILTER (WHERE cv_outer.severity = 'MEDIUM') AS medium_count,
    MAX(cv_outer.last_seen_at)::DATE AS latest_last_seen,

    -- NEW: CVE/CWE Tracking (Correlated subqueries for robust array flattening)
    (
      SELECT STRING_AGG(DISTINCT cve, ', ' ORDER BY cve)
      FROM (
        SELECT unnest(cv_inner.cve_ids) AS cve
        FROM public.code_vulnerabilities cv_inner
        WHERE cv_inner.source = 'SNYK'
          AND cv_inner.status = 'OPEN'
          AND cv_inner.is_fixable = true
          AND cv_inner.severity IN ('CRITICAL', 'HIGH', 'MEDIUM')
          AND ({where_clause})
          AND cv_inner.app_identifier = cv_outer.app_identifier
      ) unnested_cves
      WHERE cve IS NOT NULL
    ) AS cve_list,
    (
      SELECT STRING_AGG(DISTINCT cwe, ', ' ORDER BY cwe)
      FROM (
        SELECT unnest(cv_inner.cwe_ids) AS cwe
        FROM public.code_vulnerabilities cv_inner
        WHERE cv_inner.source = 'SNYK'
          AND cv_inner.status = 'OPEN'
          AND cv_inner.is_fixable = true
          AND cv_inner.severity IN ('CRITICAL', 'HIGH', 'MEDIUM')
          AND ({where_clause})
          AND cv_inner.app_identifier = cv_outer.app_identifier
      ) unnested_cwes
      WHERE cwe IS NOT NULL
    ) AS cwe_list,

    -- NEW: Top Packages
    STRING_AGG(DISTINCT cv_outer.package_name, ', ' ORDER BY cv_outer.package_name) FILTER (WHERE cv_outer.package_name IS NOT NULL) AS top_packages,

    -- NEW: CVSS Scores
    ROUND(MAX(cv_outer.cvss_score)::NUMERIC, 1) AS max_cvss_score,
    ROUND(AVG(cv_outer.cvss_score)::NUMERIC, 1) AS avg_cvss_score,

    CASE
      WHEN COUNT(*) FILTER (WHERE cv_outer.severity = 'CRITICAL') > 0 THEN 'Red'
      WHEN COUNT(*) FILTER (WHERE cv_outer.severity = 'HIGH') > 0 THEN 'Yellow'
      ELSE 'Green'
    END AS status
  FROM public.code_vulnerabilities cv_outer
  WHERE cv_outer.source = 'SNYK'
    AND cv_outer.status = 'OPEN'
    AND cv_outer.is_fixable = true
    AND cv_outer.severity IN ('CRITICAL', 'HIGH', 'MEDIUM')
    AND ({where_clause})
  GROUP BY org_name, cv_outer.app_identifier
),
ranked_projects AS (
  SELECT
    *,
    ROW_NUMBER() OVER (PARTITION BY org_name ORDER BY total_vulnerabilities DESC) AS rank
  FROM project_data
),
top_10_per_org AS (
  SELECT * FROM ranked_projects WHERE rank <= 10
),
org_summary AS (
  SELECT
    org_name,
    'ORG_SUMMARY' AS project_id,
    SUM(total_vulnerabilities) AS total_vulnerabilities,
    SUM(critical_count) AS critical_count,
    SUM(high_count) AS high_count,
    SUM(medium_count) AS medium_count,
    NULL::DATE AS latest_last_seen,
    NULL::TEXT AS cve_list,
    NULL::TEXT AS cwe_list,
    NULL::TEXT AS top_packages,
    NULL::NUMERIC AS max_cvss_score,
    NULL::NUMERIC AS avg_cvss_score,
    CASE
      WHEN SUM(critical_count) > 0 THEN 'Red'
      WHEN SUM(high_count) > 0 THEN 'Yellow'
      ELSE 'Green'
    END AS status,
    COUNT(DISTINCT project_id) AS project_count,
    NULL::BIGINT AS rank
  FROM project_data
  GROUP BY org_name
),
combined_data AS (
  SELECT org_name, project_id, total_vulnerabilities, critical_count, high_count,
         medium_count, latest_last_seen, cve_list, cwe_list, top_packages,
         max_cvss_score, avg_cvss_score, status, rank, NULL::BIGINT AS project_count
  FROM top_10_per_org
  UNION ALL
  SELECT org_name, project_id, total_vulnerabilities, critical_count, high_count,
         medium_count, latest_last_seen, cve_list, cwe_list, top_packages,
         max_cvss_score, avg_cvss_score, status, project_count, rank
  FROM org_summary
)
SELECT * FROM (
  SELECT org_name AS project_name, project_id, total_vulnerabilities, critical_count, high_count,
         medium_count, latest_last_seen, cve_list, cwe_list, top_packages,
         max_cvss_score, avg_cvss_score, status, rank, project_count
  FROM combined_data
  WHERE org_name IS NOT NULL
  UNION ALL
  SELECT project_name, 'ZERO_VALUE' AS project_id, 0 AS total_vulnerabilities, 0 AS critical_count, 0 AS high_count,
         0 AS medium_count, NULL AS latest_last_seen, NULL AS cve_list, NULL AS cwe_list, NULL AS top_packages,
         NULL AS max_cvss_score, NULL AS avg_cvss_score, 'Green' AS status, NULL AS rank, 0 AS project_count
  FROM (VALUES {zero_value_projects}) AS missing(project_name)
  WHERE project_name NOT IN (SELECT org_name FROM combined_data WHERE org_name IS NOT NULL)
) final_result
ORDER BY
  project_name,
  CASE WHEN project_id = 'ORG_SUMMARY' THEN 1 ELSE 0 END,
  total_vulnerabilities DESC NULLS LAST;
"""


def build_static_snyk_multi_query(project_configs: List[Dict]) -> str:
    """
    Build static Snyk multi-project comparison query.

    Uses org_id pattern matching (LIKE '%org_id%') instead of listing all
    individual project IDs, which is more efficient for projects with many
    sub-projects (e.g., SFDC has 70+ sub-projects).

    Args:
        project_configs: List of project configuration dicts, each containing:
            - name: Display name for the project (e.g., "CMDM", "SFDC")
            - org_ids: List of organization IDs from Snyk (extracted from app_identifier)

        Example:
            [
                {"name": "CMDM", "org_ids": ["9ff8b71b-..."]},
                {"name": "SFDC", "org_ids": ["57ccce9b-..."]}
            ]

    Returns:
        Executable SQL query string with per-project breakdown and status

    Note:
        - Uses CASE WHEN with LIKE patterns for org_id matching
        - Includes zero-value rows for projects with no vulnerabilities
        - Returns status color (Red/Yellow/Green) per project
    """
    if not project_configs or len(project_configs) < 2:
        raise ValueError("Multi-project query requires at least 2 projects")

    # Build CASE WHEN clauses for project identification
    case_clauses = []
    where_conditions = []
    zero_values = []

    for config in project_configs:
        project_name = config.get('name', 'UNKNOWN')
        org_ids = config.get('org_ids', [])

        if not org_ids:
            logger.warning(f"No org_ids found for project {project_name}, skipping")
            continue

        # Build LIKE patterns for each org_id
        # Using first 8 chars of org_id is usually sufficient for uniqueness
        like_patterns = []
        for org_id in org_ids:
            # Use the full org_id for precise matching
            like_patterns.append(f"LOWER(app_identifier) LIKE '%{org_id.lower()}%'")

        if like_patterns:
            combined_pattern = " OR ".join(like_patterns)
            case_clauses.append(f"WHEN ({combined_pattern}) THEN '{project_name}'")
            where_conditions.append(f"({combined_pattern})")
            zero_values.append(f"('{project_name}')")

    if len(case_clauses) < 2:
        raise ValueError("Need at least 2 valid projects with org_ids for comparison")

    # Assemble the final query
    case_when_clauses = "\n      ".join(case_clauses)
    where_clause = " OR ".join(where_conditions)
    zero_value_projects = ", ".join(zero_values)

    return STATIC_QUERY_SNYK_MULTI_PROJECT.format(
        case_when_clauses=case_when_clauses,
        where_clause=where_clause,
        zero_value_projects=zero_value_projects
    )


def get_security_status(counts: dict) -> dict:
    """
    Status determination for Snyk vulnerability counts.

    Thresholds:
    - Red: critical_count > 0 (Any CRITICAL vulnerability requires immediate attention)
    - Yellow: high_count > 0 (Any HIGH severity should be addressed)
    - Green: Only MEDIUM/LOW or none (Healthy dependency posture)
    - Unknown: No Snyk configuration found

    Note: Column naming matches LLM query library (snyk_query_library.json):
    - critical_count = CRITICAL severity count
    - high_count = HIGH severity count
    Also supports adapter's normalized keys (critical, high)
    """
    # Support both LLM format (critical_count) and adapter format (critical)
    total_critical = counts.get('critical_count', 0) or counts.get('critical', 0)
    total_high = counts.get('high_count', 0) or counts.get('high', 0)

    if total_critical > 0:
        return {
            "status": "Red",
            "explanation": f"Critical: {total_critical} critical vulnerabilities require immediate attention"
        }
    elif total_high > 0:
        return {
            "status": "Yellow",
            "explanation": f"Warning: {total_high} high severity vulnerabilities detected"
        }
    else:
        return {
            "status": "Green",
            "explanation": "Excellent: No critical or high severity vulnerabilities detected"
        }


if __name__ == '__main__':
    logging.basicConfig(level=logging.INFO, format='%(message)s')
    print_config_stats()
    logger.info("\nSample Known App Names:")
    for i, (canonical, synonyms) in enumerate(list(KNOWN_APP_NAMES.items())[:5]):
        logger.info(f"  {canonical}: {truncate_list(synonyms)}")
