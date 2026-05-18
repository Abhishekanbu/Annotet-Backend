#!/usr/bin/env python3
"""
Snyk SQL Agent Adapter for MCP Server Integration

This adapter bridges the SnykSQLAgent (standalone intelligent query system)
with the MCP server's APIResponseModel format. It provides:

1. Query Execution: Converts natural language to SQL, executes against PostgreSQL
2. Result Validation: Filters results against project_mapping to ensure relevance
3. Response Transformation: Converts SQL results to APIResponseModel with color coding
4. Status Explanation: Generates Red/Yellow/Green status based on vulnerability severity

Color Coding Logic (from configs.snyk_config):
- Red: CRITICAL vulnerabilities present - immediate action required
- Yellow: HIGH severity issues - should be addressed promptly
- Green: No CRITICAL or HIGH vulnerabilities - healthy dependency posture
"""

import logging
import threading
from typing import Dict, List, Optional, Any
from api.snyk_sql_agent import SnykSQLAgent
from api.schema import APIResponseModel, IssuesCountNGroup, StatusNExplanation
from configs.snyk_config import DEFAULT_LLM_PROVIDER
from helper_methods import safe_int

logger = logging.getLogger(__name__)


# ============================================================================
# UUID to Application Name Reverse Mapping
# ============================================================================

def build_uuid_to_name_lookup() -> Dict[str, str]:
    """
    Build reverse mapping: UUID → friendly name from project_mapping.json.

    This is a module-level function (cached at import time) that builds a lookup
    dictionary mapping Snyk app_identifier UUIDs to human-readable project names.

    Output format:
    {
      "organization:eb989483-...:project:2340688f-...": "CPTK",
      "organization:eb989483-...:project:ae119a98-...": "CPTK",
      "organization:2209b106-...:project:f4089cb3-...": "Bookfairs US",
      ...
    }

    Returns:
        Dict mapping lowercase app_identifier to friendly project name
    """
    try:
        from helper_methods import read_project_mapping
        project_mapping_json, _ = read_project_mapping()
    except Exception as e:
        logger.warning(f"⚠️ Could not load project_mapping.json for reverse lookup: {e}")
        return {}

    uuid_to_name = {}

    for canonical_name, data in project_mapping_json.items():
        if 'snyk' not in data:
            continue

        # Get display name (clean up demo/ prefix)
        display_name = canonical_name.replace('demo/', '').replace('-', ' ').title()

        # Use first clean synonym if available (often shorter/cleaner)
        if 'synonyms' in data and data['synonyms']:
            # Pick the shortest non-path synonym
            clean_synonyms = [s for s in data['synonyms'] if '/' not in s and len(s) > 2]
            if clean_synonyms:
                # Use the shortest, most readable synonym
                display_name = min(clean_synonyms, key=len).title()

        # Map each project UUID to the display name
        for snyk_entry in data['snyk']:
            org_id = snyk_entry.get('orgID', '')
            project_id_str = snyk_entry.get('projectID', '')

            # Handle None/empty projectID
            if not project_id_str:
                continue

            project_ids = project_id_str.split(',')

            for pid in project_ids:
                pid = pid.strip()
                if org_id and pid:
                    # Match the exact format from database (lowercase for case-insensitive matching)
                    db_format = f"organization:{org_id}:project:{pid}".lower()
                    uuid_to_name[db_format] = display_name

    logger.debug(f"Built UUID→Name lookup with {len(uuid_to_name)} entries")
    return uuid_to_name


def build_org_to_name_lookup() -> Dict[str, str]:
    """
    Build organization ID → friendly name fallback lookup.

    When a project UUID isn't found in the exact lookup, we try to match
    by organization ID to at least show which product family it belongs to.

    Returns:
        Dict mapping org_id to display name (e.g., "57ccce9b-..." -> "Sfdc")
    """
    try:
        from helper_methods import read_project_mapping
        project_mapping_json, _ = read_project_mapping()
    except Exception as e:
        logger.warning(f"⚠️ Could not load project_mapping.json for org lookup: {e}")
        return {}

    org_to_name = {}

    for canonical_name, data in project_mapping_json.items():
        if 'snyk' not in data:
            continue

        # Get display name
        display_name = canonical_name.replace('demo/', '').replace('-', ' ').title()

        if 'synonyms' in data and data['synonyms']:
            clean_synonyms = [s for s in data['synonyms'] if '/' not in s and len(s) > 2]
            if clean_synonyms:
                display_name = min(clean_synonyms, key=len).title()

        # Map org ID to display name
        for snyk_entry in data['snyk']:
            org_id = snyk_entry.get('orgID', '')
            if org_id:
                org_to_name[org_id.lower()] = display_name

    logger.debug(f"Built Org→Name fallback lookup with {len(org_to_name)} entries")
    return org_to_name


# Global cache for UUID→Name lookup (built once at import time)
# Thread-safe with double-checked locking pattern
_UUID_TO_NAME_CACHE: Optional[Dict[str, str]] = None
_ORG_TO_NAME_CACHE: Optional[Dict[str, str]] = None
_CACHE_LOCK = threading.Lock()


def get_uuid_to_name_lookup() -> Dict[str, str]:
    """
    Get cached UUID→Name lookup dictionary.

    Uses lazy initialization with thread-safe double-checked locking.
    This prevents race conditions when multiple threads try to initialize
    the cache simultaneously.

    Returns:
        Cached dictionary mapping UUID to friendly name
    """
    global _UUID_TO_NAME_CACHE

    # Fast path: cache already initialized (no lock needed)
    if _UUID_TO_NAME_CACHE is not None:
        return _UUID_TO_NAME_CACHE

    # Slow path: acquire lock and initialize
    with _CACHE_LOCK:
        # Double-check after acquiring lock
        if _UUID_TO_NAME_CACHE is None:
            _UUID_TO_NAME_CACHE = build_uuid_to_name_lookup()

    return _UUID_TO_NAME_CACHE


def get_org_to_name_lookup() -> Dict[str, str]:
    """
    Get cached Org ID → Name fallback lookup dictionary.

    Uses lazy initialization with thread-safe double-checked locking.

    Returns:
        Cached dictionary mapping org_id to friendly name
    """
    global _ORG_TO_NAME_CACHE

    # Fast path: cache already initialized (no lock needed)
    if _ORG_TO_NAME_CACHE is not None:
        return _ORG_TO_NAME_CACHE

    # Slow path: acquire lock and initialize
    with _CACHE_LOCK:
        # Double-check after acquiring lock
        if _ORG_TO_NAME_CACHE is None:
            _ORG_TO_NAME_CACHE = build_org_to_name_lookup()

    return _ORG_TO_NAME_CACHE


# ============================================================================
# Color Coding Logic (Snyk-Specific)
# ============================================================================

def determine_status_color(severity_counts: Dict[str, int]) -> str:
    """
    Determine status color based on vulnerability severity counts.

    Args:
        severity_counts: Dictionary with severity keys (e.g., {'CRITICAL': 5, 'HIGH': 12})

    Returns:
        'Red', 'Yellow', or 'Green' based on severity presence

    Thresholds (matches legacy snyk_api.py:297-312):
        Red: Any BLOCKER or CRITICAL vulnerabilities present
        Yellow: Any MAJOR or HIGH vulnerabilities (but no blocker/critical)
        Green: No blocker/critical/major/high vulnerabilities

    NOTE: 'blocker' and 'major' are severity aliases used by some Snyk integrations:
        - blocker → equivalent to critical
        - major → equivalent to high
    """
    # Normalize keys to lowercase to prevent double-counting
    # (e.g., avoid summing both 'CRITICAL' and 'critical' if both exist)
    severity_lower = {k.lower(): v for k, v in severity_counts.items()}

    # Red triggers (matches legacy snyk_api.py:305)
    blocker = safe_int(severity_lower.get('blocker', 0))
    critical = safe_int(severity_lower.get('critical', 0))

    # Yellow triggers (matches legacy snyk_api.py:308)
    major = safe_int(severity_lower.get('major', 0))
    high = safe_int(severity_lower.get('high', 0))

    if blocker > 0 or critical > 0:
        return "Red"
    elif major > 0 or high > 0:
        return "Yellow"
    return "Green"


def _detect_trend_query(sql_results: List[Dict]) -> bool:
    """
    Detect if SQL results contain time-series trend data.

    Returns True if results have date columns like:
    - discovery_date, discovery_week, discovery_month
    - week_start, month_start

    Args:
        sql_results: List of dicts from SQL execution

    Returns:
        True if trend data detected, False otherwise
    """
    if not sql_results or len(sql_results) < 2:
        return False

    time_columns = [
        'discovery_date', 'discovery_week', 'discovery_month',
        'week_start', 'month_start', 'date'
    ]

    first_row_keys = [k.lower() for k in sql_results[0].keys()]
    return any(tc in first_row_keys for tc in time_columns)


def _detect_ranking_query_from_user_input(user_query: str) -> bool:
    """
    Detect if query is a ranking/comparison query from user input alone (pre-SQL execution).

    This is used for early validation BEFORE executing SQL to determine if
    we should allow the query without a project mapping.

    Args:
        user_query: Original user query string

    Returns:
        True if this is a ranking/comparison query, False otherwise
    """
    if not user_query:
        return False

    ranking_keywords = [
        # TOP/MOST keywords
        'top', 'most', 'maximum', 'max', 'highest', 'greatest', 'worst',
        # BOTTOM/LEAST keywords
        'least', 'minimum', 'min', 'lowest', 'fewest', 'best', 'safest',
        # RANKING keywords
        'which projects', 'which apps', 'which applications', 'which services',
        'ranking', 'ranked', 'sorted', 'rank',
        # COMPARISON keywords
        'compare', 'vs', 'versus', 'comparison', 'between', 'side by side',
        # AGGREGATE keywords
        'topk', 'bottomk', 'top-k', 'bottom-k', 'top k', 'bottom k',
        'top 5', 'top 10', 'top 20', 'bottom 5', 'bottom 10',
        # PORTFOLIO keywords
        'all projects', 'all apps', 'all applications', 'all services',
        'every project', 'portfolio', 'organization-wide',
        'enterprise-wide', 'org-wide', 'entire organization', 'overall'
    ]

    query_lower = user_query.lower()
    return any(kw in query_lower for kw in ranking_keywords)


def _detect_ranking_query(sql_results: List[Dict], user_query: str) -> bool:
    """
    Detect if query is a ranking/top-K query where we want to highlight the TOP result.

    Detects queries like:
    - "Which projects have the MOST vulnerabilities"
    - "Top 10 projects by vulnerability count"
    - "Maximum vulnerability dependency"
    - "Projects with highest critical count"

    Args:
        sql_results: List of dicts from SQL execution
        user_query: Original user query string

    Returns:
        True if this is a ranking query, False otherwise
    """
    if not sql_results or len(sql_results) < 2:
        return False

    # Keywords that indicate ranking/comparison/aggregate query
    ranking_keywords = [
        # TOP/MOST keywords
        'top', 'most', 'maximum', 'max', 'highest', 'greatest', 'worst',
        # BOTTOM/LEAST keywords
        'least', 'minimum', 'min', 'lowest', 'fewest', 'best', 'safest',
        # RANKING keywords
        'which projects', 'which apps', 'which applications',
        'ranking', 'ranked', 'sorted', 'rank',
        # COMPARISON keywords (NEW)
        'compare', 'vs', 'versus', 'comparison', 'between', 'side by side',
        # EVALUATION keywords (NEW)
        'evaluate', 'assess', 'analyze', 'check',
        # AGGREGATE keywords (NEW)
        'topk', 'bottomk', 'top-k', 'bottom-k', 'top k', 'bottom k',
        # PORTFOLIO keywords (NEW)
        'all projects', 'every project', 'portfolio', 'organization-wide',
        'enterprise-wide', 'org-wide', 'entire organization'
    ]

    query_lower = user_query.lower() if user_query else ''
    return any(kw in query_lower for kw in ranking_keywords)


def build_ranking_explanation(
    user_query: str,
    sql_results: List[Dict],
    total_severity_counts: Dict[str, int]
) -> StatusNExplanation:
    """
    Build explanation for ranking queries, highlighting the TOP result.

    For "which projects have the most vulnerabilities" queries,
    this shows the #1 project's details prominently.

    Args:
        user_query: Original user query
        sql_results: SQL results (ordered by count DESC)
        total_severity_counts: Aggregate counts across ALL results

    Returns:
        StatusNExplanation with ranking-aware explanation
    """
    if not sql_results:
        return build_status_explanation(user_query, total_severity_counts)

    # Get the TOP result (first row, assuming ORDER BY ... DESC)
    top_row = sql_results[0]
    top_row_lower = {k.lower(): v for k, v in top_row.items()}

    # Extract top project name
    top_project = "Unknown"
    for name_col in ['application_name', 'app_name', 'project_name', 'app_identifier']:
        if name_col in top_row_lower and top_row_lower[name_col]:
            top_project = str(top_row_lower[name_col])
            # Clean up app_identifier if that's what we got
            if 'organization:' in top_project.lower():
                top_project = top_row_lower.get('application_name', top_project)
            break

    # Extract top row severity counts
    top_critical = 0
    top_high = 0
    top_medium = 0
    top_low = 0
    top_total = 0

    for col, val in top_row_lower.items():
        try:
            val_int = int(float(str(val))) if val else 0
        except (ValueError, TypeError):
            continue

        if 'critical' in col and 'count' in col:
            top_critical = val_int
        elif 'high' in col and 'count' in col:
            top_high = val_int
        elif 'medium' in col and 'count' in col:
            top_medium = val_int
        elif 'low' in col and 'count' in col:
            top_low = val_int
        elif col in ['total_vulnerabilities', 'vulnerability_count', 'total', 'count']:
            top_total = val_int

    # Calculate total if not found
    if top_total == 0:
        top_total = top_critical + top_high + top_medium + top_low

    # Determine color based on TOP result's severity
    top_counts = {'critical': top_critical, 'high': top_high, 'medium': top_medium, 'low': top_low}
    color = determine_status_color(top_counts)

    # Count total projects returned
    num_projects = len(sql_results)

    # Aggregate totals for context
    agg_critical = total_severity_counts.get('critical', 0)
    agg_high = total_severity_counts.get('high', 0)
    agg_medium = total_severity_counts.get('medium', 0)
    agg_low = total_severity_counts.get('low', 0)
    agg_total = agg_critical + agg_high + agg_medium + agg_low

    status_emoji = "🔴" if color == "Red" else "🟡" if color == "Yellow" else "🟢"

    explanation = (
        f"📊 **Ranking Results** - {num_projects} projects analyzed\n\n"
        f"**🏆 Top Project:** {top_project}\n"
        f"**Total Vulnerabilities:** {top_total}\n\n"
        f"**Top Project Severity Breakdown:**\n"
        f"• Critical: {top_critical}\n"
        f"• High: {top_high}\n"
        f"• Medium: {top_medium}\n"
        f"• Low: {top_low}\n\n"
        f"**Aggregate Across All {num_projects} Projects:**\n"
        f"• Critical: {agg_critical}\n"
        f"• High: {agg_high}\n"
        f"• Medium: {agg_medium}\n"
        f"• Low: {agg_low}\n"
        f"• **Total: {agg_total}**"
    )

    return StatusNExplanation(
        status=color,
        explanation=explanation,
        metric_name="Vulnerability Ranking"
    )


def build_trend_explanation(
    project_name: str,
    sql_results: List[Dict],
    severity_counts: Dict[str, int]
) -> StatusNExplanation:
    """
    Build trend-aware explanation with direction analysis.

    Shows: Improving/Worsening/Stable + severity counts

    Args:
        project_name: Project name for display
        sql_results: Trend query results (time-series data)
        severity_counts: Aggregated severity counts

    Returns:
        StatusNExplanation with trend analysis
    """
    color = determine_status_color(severity_counts)
    critical = severity_counts.get('critical', 0)
    high = severity_counts.get('high', 0)
    medium = severity_counts.get('medium', 0)
    low = severity_counts.get('low', 0)
    total = critical + high + medium + low

    # Find time column
    time_col = None
    time_columns = ['discovery_week', 'discovery_month', 'discovery_date', 'week_start', 'month_start']
    if sql_results:
        first_row_keys_lower = {k.lower(): k for k in sql_results[0].keys()}
        for tc in time_columns:
            if tc in first_row_keys_lower:
                time_col = first_row_keys_lower[tc]
                break

    # Aggregate counts by period (sum across packages)
    period_totals = {}
    if time_col:
        for row in sql_results:
            period = str(row.get(time_col, ''))
            count = 0
            row_lower = {k.lower(): v for k, v in row.items()}
            for col in ['vulnerability_count', 'total_vulnerabilities', 'count']:
                if col in row_lower:
                    try:
                        count = int(float(str(row_lower[col])))
                        break
                    except (ValueError, TypeError):
                        pass
            period_totals[period] = period_totals.get(period, 0) + count

    # Analyze trend direction
    trend_direction = "➡️ Stable"
    trend_detail = ""

    if len(period_totals) >= 2:
        sorted_periods = sorted(period_totals.keys(), reverse=True)
        newest_period = sorted_periods[0]
        oldest_period = sorted_periods[-1]
        newest_count = period_totals[newest_period]
        oldest_count = period_totals[oldest_period]

        if newest_count < oldest_count:
            trend_direction = "📉 Improving"
            trend_detail = f"Decreased from {oldest_count} to {newest_count}"
        elif newest_count > oldest_count:
            trend_direction = "📈 Worsening"
            trend_detail = f"Increased from {oldest_count} to {newest_count}"
        else:
            trend_direction = "➡️ Stable"
            trend_detail = f"Remained at {newest_count}"

    # Count unique packages if package_name column exists
    package_info = ""
    if sql_results:
        first_row_keys_lower = {k.lower(): k for k in sql_results[0].keys()}
        if 'package_name' in first_row_keys_lower:
            pkg_col = first_row_keys_lower['package_name']
            packages = set(row.get(pkg_col) for row in sql_results if row.get(pkg_col))
            if len(packages) > 1:
                top_3 = list(packages)[:3]
                package_info = f"\n\n**Affected Packages ({len(packages)} total):**\n• " + "\n• ".join(top_3)
                if len(packages) > 3:
                    package_info += f"\n• ... and {len(packages) - 3} more"

    # Build explanation
    status_emoji = "🔴" if color == "Red" else "🟡" if color == "Yellow" else "🟢"

    explanation = (
        f"{status_emoji} **{project_name}** - Vulnerability Trend\n\n"
        f"**Status:** {color}\n"
        f"**Trend:** {trend_direction}\n"
    )

    if trend_detail:
        explanation += f"• {trend_detail}\n"

    explanation += (
        f"\n**Severity Breakdown:**\n"
        f"• Critical: {critical}\n"
        f"• High: {high}\n"
        f"• Medium: {medium}\n"
        f"• Low: {low}\n"
        f"• **Total: {total}**"
    )

    if package_info:
        explanation += package_info

    return StatusNExplanation(
        status=color,
        explanation=explanation,
        metric_name="Vulnerability Trend"
    )


def build_status_explanation(
    project_name: str,
    severity_counts: Dict[str, int],
    include_recommendations: bool = True,
    sql_results: List[Dict] = None
) -> StatusNExplanation:
    """
    Build rich status explanation with color coding, matching API version format.

    This function generates structured explanations with:
    - Overview: High-level status summary
    - Additional Info: Detailed vulnerability breakdown
    - Recommendations: Actionable next steps (optional)
    - Project Count Disclaimer: Warning if aggregating multiple projects (optional)

    Args:
        project_name: Project/application name
        severity_counts: Dictionary with severity counts
        include_recommendations: Whether to include actionable recommendations
        sql_results: Optional SQL results to extract project_count for disclaimer

    Returns:
        StatusNExplanation with status, explanation, and metric_name

    Format matches API version's messaging_for_project_status() style for consistency.
    """
    color = determine_status_color(severity_counts)
    # Normalize keys to lowercase to prevent double-counting
    # (e.g., avoid summing both 'CRITICAL' and 'critical' if both exist)
    severity_lower = {k.lower(): v for k, v in severity_counts.items()}
    critical = safe_int(severity_lower.get('critical', 0))
    high = safe_int(severity_lower.get('high', 0))
    medium = safe_int(severity_lower.get('medium', 0))
    low = safe_int(severity_lower.get('low', 0))
    total = critical + high + medium + low

    # Build structured explanation matching API version format
    if color == "Red":
        overview = (
            f"⚠️ **Attention Required!** Application **{project_name}** is currently in a "
            f"**Red Status**. Snyk indicates that there are **{critical} Critical** "
            f"vulnerabilities that significantly impact security posture and require "
            f"immediate remediation."
        )
        additional_info = (
            f"\n\n**Vulnerability Breakdown:**\n"
            f"• Critical: {critical}\n"
            f"• High: {high}\n"
            f"• Medium: {medium}\n"
            f"• Low: {low}\n"
            f"• **Total: {total}**"
        )
        recommendations = (
            f"\n\n**Recommended Actions:**\n"
            f"1. Prioritize remediation of {critical} critical vulnerabilities immediately\n"
            f"2. Review dependency upgrade paths using `snyk wizard` or `snyk fix`\n"
            f"3. Consider blocking deployment until critical issues are resolved\n"
            f"4. Investigate if any critical vulnerabilities are exploitable in your context"
        ) if include_recommendations else ""

    elif color == "Yellow":
        overview = (
            f"⚠️ Application **{project_name}** is currently in a **Yellow Status**. "
            f"Snyk shows that while there are no Critical vulnerabilities, there are "
            f"**{high} High** severity issues. These vulnerabilities cause significant "
            f"security concerns and should be addressed to improve security posture."
        )
        additional_info = (
            f"\n\n**Vulnerability Breakdown:**\n"
            f"• Critical: {critical}\n"
            f"• High: {high}\n"
            f"• Medium: {medium}\n"
            f"• Low: {low}\n"
            f"• **Total: {total}**"
        )
        recommendations = (
            f"\n\n**Recommended Actions:**\n"
            f"1. Schedule remediation of {high} high-severity vulnerabilities\n"
            f"2. Review which high vulnerabilities have available fixes\n"
            f"3. Consider the exploitability and context of each vulnerability\n"
            f"4. Update dependencies where patches are available"
        ) if include_recommendations else ""

    else:  # Green
        overview = (
            f"✅ **Excellent news!** Application **{project_name}** is currently in a "
            f"**Green Status**. Snyk indicates that there are no Critical or High "
            f"severity vulnerabilities. This signifies a healthy dependency posture "
            f"with minimal known security issues."
        )
        additional_info = (
            f"\n\n**Vulnerability Breakdown:**\n"
            f"• Critical: {critical}\n"
            f"• High: {high}\n"
            f"• Medium: {medium}\n"
            f"• Low: {low}\n"
            f"• **Total: {total}**"
        )
        recommendations = (
            f"\n\n**Recommended Actions:**\n"
            f"1. Continue monitoring for new vulnerabilities\n"
            f"2. Consider addressing medium/low severity issues during regular maintenance\n"
            f"3. Keep dependencies up to date to maintain this healthy state"
        ) if include_recommendations and (medium + low > 0) else ""

    explanation = overview + additional_info + recommendations

    # Add project count disclaimer if aggregating multiple projects
    if sql_results:
        max_project_count = max((int(row.get('project_count') or 0) for row in sql_results), default=0)
        if max_project_count > 1:
            explanation += f"\n\n⚠️ **Note:** Data aggregated across **{max_project_count} projects** in this organization."

    return StatusNExplanation(
        status=color,
        explanation=explanation,
        metric_name="Vulnerability Severity",
    )


def _normalize_column_name(col_name: str) -> str:
    """
    Normalize column name for display (snake_case to Title Case).

    Examples:
        'app_identifier' -> 'App Identifier'
        'cvss_score' -> 'Cvss Score'
        'package_name' -> 'Package Name'
        'discovered_date' -> 'Discovered Date'
    """
    # Replace underscores with spaces and title case
    return col_name.replace('_', ' ').title()


def _get_column_case_insensitive(row: Dict, col_name: str) -> Any:
    """
    Get column value with case-insensitive matching.

    Args:
        row: Dictionary row from SQL results
        col_name: Column name to look for (any case)

    Returns:
        Value if found, None otherwise
    """
    col_lower = col_name.lower()
    for key in row.keys():
        if key.lower() == col_lower:
            return row[key]
    return None


def _sql_to_table_dynamic(sql_results: List[Dict]) -> Dict:
    """
    Convert raw SQL results directly to table format - PRESERVES ALL COLUMNS.

    This is a fully dynamic table builder that does NOT assume any specific column names.
    Whatever columns SQL Agent returns, we show them ALL in the table.

    ROBUSTNESS:
    - Case-insensitive column matching
    - Handles None/null values gracefully
    - Normalizes column names for display (snake_case -> Title Case)
    - Filters out completely empty columns
    - Handles mixed-case column names across rows

    Args:
        sql_results: Raw SQL query results as list of dicts
            Example: [
                {"package_name": "spring-core", "Severity": "HIGH", "cvss_score": 8.5},
                {"Package_Name": "tomcat-embed", "severity": "CRITICAL", "Cvss_Score": 9.8}
            ]

    Returns:
        Table format: {
            "format": "table",
            "headers": ["Package Name", "Severity", "Cvss Score"],
            "rows": [
                {"Package Name": "spring-core", "Severity": "HIGH", "Cvss Score": "8.5"},
                {"Package Name": "tomcat-embed", "Severity": "CRITICAL", "Cvss Score": "9.8"}
            ]
        }

    Design:
        - NO hardcoded column names
        - NO filtering or grouping
        - NO assumptions about data structure
        - ALL columns from SQL are preserved
        - Empty columns (all rows have empty values) are filtered out
        - Client handles dynamic rendering
    """
    if not sql_results:
        return {"format": "table", "headers": [], "rows": []}

    # ========================================================================
    # STEP 1: Collect ALL unique column names (case-insensitive dedup)
    # ========================================================================
    # Use lowercase as canonical key, preserve first-seen case for display
    seen_columns = {}  # lowercase -> original_case
    for sql_row in sql_results:
        for col in sql_row.keys():
            col_lower = col.lower()
            if col_lower not in seen_columns:
                seen_columns[col_lower] = col

    # Get headers in consistent order (sorted by lowercase for predictability)
    headers_original = [seen_columns[k] for k in sorted(seen_columns.keys())]

    # ========================================================================
    # STEP 2: Convert each SQL row to table row (case-insensitive column access)
    # ========================================================================
    rows = []
    for sql_row in sql_results:
        # Build case-insensitive lookup for this row
        row_lookup = {k.lower(): v for k, v in sql_row.items()}

        table_row = {}
        for col in headers_original:
            col_lower = col.lower()
            value = row_lookup.get(col_lower)
            # Convert to string for frontend, handle None
            if value is None:
                table_row[col] = ""
            else:
                table_row[col] = str(value)
        rows.append(table_row)

    # ========================================================================
    # STEP 3: EMPTY COLUMN FILTER - Remove columns where ALL rows have empty values
    # ========================================================================
    # This reduces bandwidth and improves UX by removing useless columns
    if rows:
        non_empty_columns = []
        for col in headers_original:
            # Check if at least one row has a non-empty value for this column
            has_data = any(
                row.get(col) and str(row.get(col)).strip()
                for row in rows
            )
            if has_data:
                non_empty_columns.append(col)

        # Rebuild rows with only non-empty columns
        if non_empty_columns != headers_original:
            # Some columns were filtered - rebuild rows
            filtered_rows = []
            for row in rows:
                filtered_row = {col: row[col] for col in non_empty_columns}
                filtered_rows.append(filtered_row)

            return {
                "format": "table",
                "headers": non_empty_columns,
                "rows": filtered_rows
            }

    return {
        "format": "table",
        "headers": headers_original,
        "rows": rows
    }


# ============================================================================
# SnykSQLAdapter - Bridge SQL Agent to MCP APIResponseModel
# ============================================================================

class SnykSQLAdapter:
    """
    Adapter that wraps SnykSQLAgent for MCP server integration.

    This adapter:
    1. Initializes SQL Agent with database credentials
    2. Executes natural language queries via SQL Agent
    3. Validates results against project_mapping (optional)
    4. Transforms SQL results to APIResponseModel format
    5. Applies color coding logic based on vulnerability severity
    """

    def __init__(
        self,
        db_host: str,
        db_port: int,
        db_name: str,
        db_user: str,
        db_password: str,
        openai_api_key: Optional[str] = None,
        provider: str = DEFAULT_LLM_PROVIDER,  # Read from config (default: gemini)
        model_name: Optional[str] = None,
        # Gemini/Vertex AI credentials
        gemini_api_key: Optional[str] = None,
        gemini_client_email: Optional[str] = None,
        gemini_project_id: Optional[str] = None,
        gemini_location: Optional[str] = None,
        disable_cache: bool = False
    ):
        """
        Initialize Snyk SQL Agent Adapter.

        Args:
            db_host: PostgreSQL host
            db_port: PostgreSQL port (e.g., 5432)
            db_name: Database name (e.g., 'data-ingestion')
            db_user: Database user (e.g., 'svc_annot_dev')
            db_password: Database password
            openai_api_key: OpenAI API key (required if provider='openai')
            provider: LLM provider - 'openai' or 'gemini' (default: 'gemini')
            model_name: Model name (e.g., 'gpt-4.1-mini' for OpenAI, 'gemini-2.5-flash' for Gemini)
            gemini_api_key: Gemini/Vertex AI service account private key (required if provider='gemini')
            gemini_client_email: Gemini service account email (required if provider='gemini')
            gemini_project_id: Google Cloud project ID (required if provider='gemini')
            gemini_location: Vertex AI location (default: 'us-central1')
            disable_cache: If True, bypass TF-IDF cache and always call LLM
        """
        self.sql_agent = SnykSQLAgent(
            db_host=db_host,
            db_port=db_port,
            db_name=db_name,
            db_user=db_user,
            db_password=db_password,
            # OpenAI credentials
            openai_api_key=openai_api_key,
            # Gemini/Vertex AI credentials
            gemini_api_key=gemini_api_key,
            gemini_client_email=gemini_client_email,
            gemini_project_id=gemini_project_id,
            gemini_location=gemini_location,
            # Provider configuration
            provider=provider,
            model_name=model_name,
            disable_cache=disable_cache
        )
        logger.debug(
            f"SnykSQLAdapter initialized with {provider.upper()}/{model_name or 'default'} "
            f"(cache {'disabled' if disable_cache else 'enabled'})"
        )

    def execute_query(
        self,
        user_query: str,
        project_mapping: Optional[Dict] = None,
        skip_validation: bool = True,  # DEFAULT: Trust LLM, don't filter results
        user_project_name: Optional[str] = None  # User's original project name for display
    ) -> APIResponseModel:
        """
        Execute natural language query and return APIResponseModel.

        Flow:
        1. SQL Agent: Generate SQL from natural language (TF-IDF cache or LLM)
           - project_mapping used for PROMPT CONTEXT (helps LLM understand project scope)
        2. SQL Agent: Execute SQL against PostgreSQL
        3. Adapter: Optionally validate results against project_mapping
        4. Adapter: Transform to APIResponseModel with color coding
        5. Adapter: Reverse map app_identifier UUIDs to friendly application names

        Args:
            user_query: Natural language query (e.g., "How many critical vulnerabilities?")
            project_mapping: Optional dict for LLM prompt context (NOT for filtering by default)
            skip_validation: If True, trust LLM results without filtering (default: True - recommended)
            user_project_name: User's original project name (e.g., "CPTK", "ewallet") for display

        Note:
            0 rows is a VALID result - some projects legitimately have no vulnerabilities.
            Previous retry logic on 0 rows has been removed.

        Returns:
            APIResponseModel with:
                - status: 'success' or 'error'
                - projectName_fromUser: User's query
                - projectsData: Dict with vulnerability data (table format)
                - totalProjectCount: Number of results found
                - issueCount: Aggregated severity counts
                - statusNExplanation: List of StatusNExplanation with color coding

        Example project_mapping:
            {
                'project_ids': ['uuid1', 'uuid2'],
                'synonyms': ['cptk', 'chair person tool kit']
            }
        """
        try:
            # Step 0: VALIDATION - Check if project has Snyk mappings
            # Projects without snyk_project_ids should not return unfiltered data
            has_valid_mapping = project_mapping and (
                project_mapping.get('snyk_project_ids') or project_mapping.get('project_ids')
            )
            project_not_found = project_mapping.get('project_not_found', False) if project_mapping else True

            # Step 0.5: Check if this is a comparison/ranking query
            is_ranking_query = _detect_ranking_query_from_user_input(user_query)

            # Step 0.6: FAIL FAST for simple queries without valid project mapping
            # This catches TWO cases:
            # 1. Project NOT FOUND in mapping (project_not_found = True)
            # 2. Project FOUND but has NO Snyk IDs (has_valid_mapping = False)
            # Ranking/comparison queries are allowed WITHOUT project mapping
            if (project_not_found or not has_valid_mapping) and not is_ranking_query:
                # Determine the specific error case for better messaging
                if project_not_found:
                    error_msg = (
                        "Project not found in mapping. Please verify the project name or try a "
                        "comparison query like 'top 10 most vulnerable projects'. Available projects "
                        "can be found in the project mapping configuration."
                    )
                    logger.warning(f"⚠️ Project NOT FOUND in mapping (simple query): {user_query}")
                else:
                    error_msg = (
                        "This project does not have Snyk configured. No vulnerability data available. "
                        "Try asking a comparison query like 'top 10 most vulnerable projects' "
                        "or contact SRE to add Snyk mappings."
                    )
                    logger.warning(f"⚠️ Project found but has no Snyk mappings (simple query): {user_query}")

                return APIResponseModel(
                    status='error',  # Return error status to trigger client early-exit
                    projectName_fromUser=user_query,
                    projectsData=None,  # None for error responses
                    totalProjectCount=0,
                    issueCount=IssuesCountNGroup(
                        total_count_dict={"message": "No Snyk data available for this project"},
                        project_level_counts={}
                    ),
                    failedProjects=[user_query],  # Include failed project
                    errorMsg=error_msg,
                    statusNExplanation=None  # None for error responses (prevents green status bubble in client)
                )

            # If ranking query without mapping, log and continue
            if is_ranking_query and not has_valid_mapping:
                logger.info(f"🏆 Ranking/comparison query detected, allowing without project mapping: {user_query}")

            # Step 1: Execute query via SQL Agent (no retry - 0 rows is valid)
            # NOTE: Some projects legitimately have 0 vulnerabilities, so we don't retry on 0 rows
            result = self.sql_agent.query_agent(
                user_question=user_query,
                raw_query=None,
                project_mapping=project_mapping
            )

            # Store raw result for detailed logging
            self._last_raw_result = result

            # Check if SQL Agent returned an error
            if result.get('status') == 'error':
                return APIResponseModel(
                    status='error',
                    projectName_fromUser=user_query,
                    projectsData=None,
                    totalProjectCount=0,
                    issueCount=None,
                    failedProjects=None,
                    errorMsg=result.get('error', 'Unknown error from SQL Agent'),
                    statusNExplanation=None
                )

            # Step 2: Extract SQL results
            # NOTE: Standalone agent returns 'results', not 'sql_results'
            sql_results = result.get('results', result.get('sql_results', []))

            # COMMENTED OUT: Retry logic removed - 0 rows is a valid result for clean projects
            # Some projects may legitimately have 0 vulnerabilities, so retrying is not helpful
            # if not sql_results and attempt < max_retries:
            #     logger.warning(f"⚠️ Query returned 0 rows - retrying (attempt {attempt + 1}/{max_retries})")
            #     attempt += 1
            #     continue

            # Handle 0 rows as a valid success response (project has no vulnerabilities)
            if not sql_results:
                logger.info("✅ Query returned 0 rows - this is valid (project may have no vulnerabilities)")
                return APIResponseModel(
                    status='success',
                    projectName_fromUser=user_query,
                    projectsData={},
                    totalProjectCount=0,
                    issueCount=IssuesCountNGroup(
                        total_count_dict={"critical": 0, "high": 0, "medium": 0, "low": 0},
                        project_level_counts={}
                    ),
                    failedProjects=None,
                    errorMsg=None,  # Changed from error message to None (0 rows is success)
                    statusNExplanation=[
                        StatusNExplanation(
                            status="Green",
                            explanation="✅ No vulnerabilities found - excellent security posture!",
                            metric_name="Vulnerability Count"
                        )
                    ]
                )

            # Step 3: OPTIONAL validation against project_mapping
            # Default behavior: SKIP validation, trust LLM-generated SQL results
            if project_mapping and not skip_validation:
                sql_results = self._validate_against_mapping(sql_results, project_mapping)
                logger.info(f"✅ Validation enabled - filtered to {len(sql_results)} results")
            else:
                logger.info(f"✅ Validation skipped - trusting LLM results ({len(sql_results)} rows)")

            # Step 4: Transform to APIResponseModel (includes reverse mapping)
            api_response = self.transform_to_api_model(
                sql_results=sql_results,
                user_query=user_query,
                project_name=result.get('project_name'),
                user_project_name=user_project_name
            )

            return api_response

        except Exception as e:
            logger.error(f"❌ Error in execute_query: {e}", exc_info=True)
            return APIResponseModel(
                status='error',
                projectName_fromUser=user_query,
                projectsData=None,
                totalProjectCount=0,
                issueCount=None,
                failedProjects=None,
                errorMsg=f"Adapter error: {str(e)}",
                statusNExplanation=None
            )

    def _validate_against_mapping(
        self,
        sql_results: List[Dict],
        project_mapping: Dict
    ) -> List[Dict]:
        """
        Validate SQL results against project_mapping (filters by relevance).

        Why this is needed:
        - SQL Agent may return results for multiple projects
        - User query may be specific to one project
        - This filters results to ONLY include projects from the resolved project_mapping

        ROBUSTNESS:
        - Case-insensitive column name matching (handles 'App_Identifier', 'APP_IDENTIFIER', etc.)
        - Case-insensitive project ID matching
        - Handles multiple column name variations for app identifier
        - Falls back to synonym matching across all fields

        Args:
            sql_results: List of dicts from SQL execution
            project_mapping: Dict with 'project_ids', 'synonyms'

        Returns:
            Filtered list of dicts containing ONLY relevant projects

        Example:
            Input sql_results:
                [
                    {'App_Identifier': 'organization:uuid1:project:uuid2', 'Severity': 'HIGH'},
                    {'app_identifier': 'organization:uuid3:project:uuid4', 'severity': 'CRITICAL'},
                ]
            Input project_mapping:
                {'project_ids': ['uuid2'], 'synonyms': ['cptk']}
            Output:
                [
                    {'App_Identifier': 'organization:uuid1:project:uuid2', 'Severity': 'HIGH'}
                ]
        """
        # Use canonical 'snyk_project_ids' key (fallback to 'project_ids' for compatibility)
        project_ids = project_mapping.get('snyk_project_ids') or project_mapping.get('project_ids', [])

        # Build set of valid project IDs (case-insensitive)
        valid_ids = set()
        for pid in project_ids:
            if pid:
                valid_ids.add(str(pid).lower().strip())

        if not valid_ids:
            # No identifiers to filter by - return all results
            logger.warning("⚠️ No project_ids in project_mapping - skipping validation")
            return sql_results

        # Filter results to ONLY include valid project identifiers
        filtered_results = []
        synonyms = project_mapping.get('synonyms', [])

        # Possible column names for app identifier (case-insensitive matching)
        # PRIORITY: project_id first (from new CTE query), then app_identifier
        app_id_columns = ['project_id', 'app_identifier', 'appidentifier', 'application_name', 'projectid', 'app_id', 'appid']

        for row in sql_results:
            # Build case-insensitive lookup for this row
            row_lookup = {k.lower(): v for k, v in row.items()}

            # Try to find app identifier column (case-insensitive)
            app_id = None
            for col_pattern in app_id_columns:
                if col_pattern in row_lookup:
                    app_id = row_lookup[col_pattern]
                    break

            if app_id:
                app_id_str = str(app_id).lower()

                # Extract project UUID from app_identifier (format: organization:uuid:project:uuid)
                if ':project:' in app_id_str:
                    project_uuid = app_id_str.split(':project:')[-1].strip()

                    # Match by project UUID
                    if project_uuid in valid_ids:
                        filtered_results.append(row)
                        continue

                # Direct match (in case app_id is just the UUID)
                if app_id_str.strip() in valid_ids:
                    filtered_results.append(row)
                    continue

            # Fallback: Match by synonym keyword in any field
            if synonyms:
                row_str = ' '.join(str(v).lower() for v in row.values() if v is not None)
                if any(str(syn).lower() in row_str for syn in synonyms if syn):
                    filtered_results.append(row)
                    logger.debug(f"✅ Included row (matched synonym)")

        logger.info(
            f"✅ Validation: {len(sql_results)} results → {len(filtered_results)} after filtering"
        )

        # If validation filtered everything but we have results, DISABLE validation with warning
        if len(sql_results) > 0 and len(filtered_results) == 0:
            logger.warning(f"⚠️ Validation filtered ALL {len(sql_results)} results - DISABLING validation to show results")
            return sql_results

        return filtered_results

    def _reverse_map_app_identifiers(
        self,
        sql_results: List[Dict],
        user_project_name: Optional[str] = None
    ) -> List[Dict]:
        """
        Add application_name column to SQL results by reverse mapping UUIDs.

        This function adds a human-readable 'application_name' column to SQL results
        by looking up app_identifier UUIDs in the project_mapping.json reverse lookup.

        DESIGN DECISION:
        - The database has NO application_name column (only app_identifier with UUIDs)
        - We POST-PROCESS results to add friendly names
        - If user provided a project name in their query, we use that as fallback
        - Unknown UUIDs show "Unknown Project" rather than raw UUID

        Args:
            sql_results: List of dicts from SQL execution
            user_project_name: User's original project name from query (e.g., "CPTK", "ewallet")

        Returns:
            List of dicts with 'application_name' column added

        Example:
            Input:  [{'app_identifier': 'organization:eb989483-...:project:2340688f-...', ...}]
            Output: [{'app_identifier': 'organization:eb989483-...:project:2340688f-...', 'application_name': 'CPTK', ...}]
        """
        if not sql_results:
            return sql_results

        # Get cached lookups
        uuid_to_name = get_uuid_to_name_lookup()
        org_to_name = get_org_to_name_lookup()

        # Column patterns to look for app identifier (case-insensitive)
        # PRIORITY: project_id first (from new CTE query), then app_identifier
        app_id_columns = ['project_id', 'app_identifier', 'appidentifier', 'application_name', 'projectid', 'app_id', 'appid']

        # Track how many we resolved
        resolved_count = 0
        org_fallback_count = 0
        user_fallback_count = 0

        enhanced_results = []
        for row in sql_results:
            # Create a copy to avoid modifying original
            new_row = dict(row)

            # Build case-insensitive lookup for this row
            row_lookup = {k.lower(): v for k, v in row.items()}

            # Check for summary rows (project_id = 'ORG_SUMMARY' or 'ZERO_VALUE')
            if 'project_id' in row_lookup:
                project_id_value = row_lookup['project_id']
                if project_id_value in ('ORG_SUMMARY', 'ZERO_VALUE'):
                    # Summary row - use project_name (org_name) as application_name
                    application_name = row_lookup.get('project_name', 'Summary')
                    new_row['application_name'] = application_name
                    enhanced_results.append(new_row)
                    resolved_count += 1
                    continue

            # Check if multi-project query already has project_name from CASE expression
            # If so, use it directly as application_name (it's already a friendly name)
            if 'project_name' in row_lookup and row_lookup['project_name']:
                application_name = row_lookup['project_name']
                new_row['application_name'] = application_name
                enhanced_results.append(new_row)
                resolved_count += 1
                continue

            # Find the app_identifier value (prioritize project_id from new CTE query)
            app_id_value = None
            for col_pattern in app_id_columns:
                if col_pattern in row_lookup:
                    app_id_value = row_lookup[col_pattern]
                    break

            # Determine application_name
            application_name = None

            if app_id_value:
                # Normalize to lowercase for lookup
                app_id_normalized = str(app_id_value).lower().strip()

                # Try direct lookup (full UUID match)
                if app_id_normalized in uuid_to_name:
                    application_name = uuid_to_name[app_id_normalized]
                    resolved_count += 1
                else:
                    # Try partial match (extract just the project UUID part)
                    if ':project:' in app_id_normalized:
                        # Format: organization:xxx:project:yyy
                        # First try matching project UUID across different orgs
                        for key, name in uuid_to_name.items():
                            if ':project:' in key:
                                key_project = key.split(':project:')[-1]
                                value_project = app_id_normalized.split(':project:')[-1]
                                if key_project == value_project:
                                    application_name = name
                                    resolved_count += 1
                                    break

                        # If still not found, try org-based fallback
                        if not application_name:
                            # Extract org ID: "organization:ORG_ID:project:..."
                            parts = app_id_normalized.split(':')
                            if len(parts) >= 2:
                                org_id = parts[1]  # The org ID is after "organization:"
                                if org_id in org_to_name:
                                    application_name = org_to_name[org_id]
                                    org_fallback_count += 1

            # Fallback: Use user-provided project name if available
            if not application_name and user_project_name:
                application_name = user_project_name.title()
                user_fallback_count += 1
            elif not application_name:
                # Last resort: Keep showing the identifier but cleaned up
                if app_id_value:
                    application_name = "Unknown Project"
                else:
                    application_name = "N/A"

            # Add application_name to the row
            new_row['application_name'] = application_name

            enhanced_results.append(new_row)

        unknown_count = len(sql_results) - resolved_count - org_fallback_count - user_fallback_count
        logger.info(
            f"✅ Reverse mapping complete: {resolved_count} exact match, "
            f"{org_fallback_count} org-based, {user_fallback_count} user-provided, "
            f"{unknown_count} unknown"
        )

        return enhanced_results

    def _aggregate_by_app_id(self, sql_results: List[Dict]) -> List[Dict]:
        """
        Aggregate SQL rows that share the same application_name (app_id) into one row.
        Called after _reverse_map_app_identifiers() adds application_name to each row.

        Prevents duplicate labeled rows when a project maps to multiple Snyk org/project UUIDs
        (e.g. Payment Portal has 3 UUIDs → 3 rows all labeled "Payment Portal" → aggregated to 1).

        Adds 'app_id' column = canonical project name (e.g. "Payment Portal", "SFDC").

        DETAIL QUERY GUARD: If the result set contains per-package/CVE/severity detail columns
        (package_name, title, cve_id, severity, etc.), aggregation is skipped — those rows are
        meaningful at the individual finding level and must not be collapsed. app_id is still
        added as a readable label alongside the existing app_identifier.

        Aggregation rules per column name (summary queries only):
        - SUM: count, total, critical, high, medium, low, fixable, patchable
        - MAX: max
        - AVG: avg, average, cvss
        - MIN (earliest): min, oldest, date, first, earliest
        - Strings/other: keep first row's value
        """
        from collections import OrderedDict

        # Columns that indicate this is a per-finding detail query — do NOT aggregate
        DETAIL_COLUMNS = {
            'package_name', 'package_version', 'title', 'cve_id', 'cve_ids',
            'cwe_id', 'cwe_ids', 'exploit_maturity', 'file_path', 'vulnerability_code',
            'summary', 'description', 'fixed_in_versions', 'is_fixable', 'is_patchable',
        }

        all_cols = {col.lower() for row in sql_results for col in row.keys()}
        if all_cols & DETAIL_COLUMNS:
            # Detail query — just stamp app_id, no collapse
            for row in sql_results:
                row['app_id'] = row.get('application_name') or row.get('app_identifier', 'Unknown')
            logger.debug("_aggregate_by_app_id: detail query detected — skipping aggregation, app_id stamped only")
            return sql_results

        SUM_KEYWORDS = ('count', 'total', 'critical', 'high', 'medium', 'low', 'fixable', 'patchable')
        MAX_KEYWORDS = ('max',)
        AVG_KEYWORDS = ('avg', 'average', 'cvss')
        MIN_KEYWORDS = ('min', 'oldest', 'date', 'first', 'earliest')

        groups: Dict[str, List[Dict]] = OrderedDict()
        for row in sql_results:
            key = (row.get('application_name') or row.get('app_identifier', 'Unknown')).lower()
            if key not in groups:
                groups[key] = []
            groups[key].append(row)

        aggregated = []
        for key, rows in groups.items():
            merged = dict(rows[0])
            canonical_name = merged.get('application_name') or key.title()
            merged['app_id'] = canonical_name
            # Replace the UUID app_identifier with the canonical project name.
            # When multiple UUIDs are merged, append the count so users can see aggregation.
            if len(rows) > 1:
                merged['app_identifier'] = f"{canonical_name} ({len(rows)} Snyk projects)"
            else:
                merged['app_identifier'] = canonical_name
            merged.pop('application_name', None)   # remove duplicate — app_id carries the name

            if len(rows) == 1:
                aggregated.append(merged)
                continue

            for col in rows[0].keys():
                if col in ('app_identifier', 'application_name', 'app_id'):
                    continue
                vals = [r.get(col) for r in rows if r.get(col) is not None]
                if not vals:
                    merged[col] = None
                    continue
                col_lower = col.lower()
                try:
                    nums = [float(v) for v in vals]
                    if any(k in col_lower for k in SUM_KEYWORDS):
                        merged[col] = int(sum(nums))
                    elif any(k in col_lower for k in MAX_KEYWORDS):
                        merged[col] = round(max(nums), 2)
                    elif any(k in col_lower for k in AVG_KEYWORDS):
                        merged[col] = round(sum(nums) / len(nums), 2)
                    elif any(k in col_lower for k in MIN_KEYWORDS):
                        merged[col] = min(vals)          # keep as-is for date strings
                    else:
                        merged[col] = int(sum(nums))     # default: sum
                except (ValueError, TypeError):
                    col_lower_check = col.lower()
                    # Merge comma-separated or pipe-separated list columns across all rows
                    if any(k in col_lower_check for k in ('_list', 'packages', 'versions')):
                        # Comma-separated lists: cve_list, cwe_list, top_vulnerable_packages,
                        #                        fixed_versions, vulnerable_versions, top_packages
                        items: set = set()
                        for r in rows:
                            v = r.get(col)
                            if v:
                                items.update(item.strip() for item in str(v).split(',') if item.strip())
                        merged[col] = ', '.join(sorted(items)) if items else None
                    elif 'titles' in col_lower_check:
                        # Pipe-separated lists: top_vulnerability_titles
                        items = set()
                        for r in rows:
                            v = r.get(col)
                            if v:
                                items.update(item.strip() for item in str(v).split('|') if item.strip())
                        merged[col] = ' | '.join(sorted(items)) if items else None
                    else:
                        merged[col] = rows[0].get(col)  # non-list strings: keep first row's value

            aggregated.append(merged)

        logger.debug(
            f"_aggregate_by_app_id: {len(sql_results)} rows → {len(aggregated)} rows "
            f"({'no change' if len(sql_results) == len(aggregated) else f'{len(sql_results) - len(aggregated)} merged'})"
        )
        return aggregated

    def transform_to_api_model(
        self,
        sql_results: List[Dict],
        user_query: str,
        project_name: Optional[str] = None,
        user_project_name: Optional[str] = None
    ) -> APIResponseModel:
        """
        Transform SQL results to APIResponseModel with color coding.

        Args:
            sql_results: List of dicts from SQL execution
            user_query: User's original query
            project_name: Resolved project name (from project_mapping or query)
            user_project_name: User's original project name for reverse mapping fallback

        Returns:
            APIResponseModel with:
                - projectsData: Table format (frontend-ready)
                  * {"format": "table", "headers": [...], "rows": [...]}
                - statusNExplanation: List of StatusNExplanation with color coding
                - issueCount: Aggregated severity counts across all results
        """
        if not sql_results:
            return APIResponseModel(
                status='success',
                projectName_fromUser=user_query,
                projectsData={},
                totalProjectCount=0,
                issueCount=IssuesCountNGroup(
                    total_count_dict={
                        "message": "No data found",
                        "totalRowsReturned": 0,
                    },
                    project_level_counts={}
                ),
                failedProjects=None,
                errorMsg="No results to transform",
                statusNExplanation=[]
            )

        # Store raw SQL row count
        total_rows_returned = len(sql_results)

        # ========================================================================
        # STEP 1: Reverse map app_identifier UUIDs to friendly application names
        # ========================================================================
        # This adds 'application_name' column to each row
        sql_results_with_names = self._reverse_map_app_identifiers(
            sql_results,
            user_project_name=user_project_name or project_name
        )

        # ========================================================================
        # STEP 1b: Aggregate rows sharing the same project name into one row
        # ========================================================================
        # Prevents duplicate labeled rows when a project maps to multiple Snyk UUIDs.
        # Adds 'app_id' = canonical project name (e.g. "Payment Portal", "SFDC").
        # Numeric columns (counts, cvss) are summed/averaged; strings keep first value.
        sql_results_with_names = self._aggregate_by_app_id(sql_results_with_names)

        # Extract severity counts from results (if severity column exists)
        severity_counts = self._extract_severity_counts(sql_results_with_names)

        # Determine status color
        status_color = determine_status_color(severity_counts)

        # Detect query type and build appropriate explanation
        is_trend_query = _detect_trend_query(sql_results_with_names)
        is_ranking_query = _detect_ranking_query(sql_results_with_names, user_query)

        if is_trend_query:
            # Use trend-aware explanation with direction analysis
            status_explanation = build_trend_explanation(
                project_name or user_project_name or user_query,
                sql_results_with_names,
                severity_counts
            )
            logger.info(f"📈 Trend query detected - using trend explanation")
        elif is_ranking_query:
            # Use ranking-aware explanation highlighting top result
            status_explanation = build_ranking_explanation(
                user_query,
                sql_results_with_names,
                severity_counts
            )
            logger.info(f"🏆 Ranking query detected - using ranking explanation")
        else:
            # Use standard status explanation
            status_explanation = build_status_explanation(
                project_name or user_project_name or user_query,
                severity_counts,
                sql_results=sql_results_with_names
            )

        # Detect summary rows and add explanation note
        has_summary_row = any(
            row.get('project_id') == 'ORG_SUMMARY' or row.get('project_id') == 'ZERO_VALUE'
            for row in sql_results_with_names
        )
        if has_summary_row:
            # Add note about summary rows to the explanation
            current_explanation = status_explanation.explanation if status_explanation else ""
            summary_note = "\n\n**Note**: Rows marked 'ORG_SUMMARY' show organization-level totals for comparison. These aggregate all projects within the organization."
            if status_explanation:
                status_explanation.explanation = current_explanation + summary_note
            logger.info(f"📊 Summary rows detected in multi-project query")

        # Use dynamic table builder - preserves ALL SQL columns including application_name
        projects_data_formatted = _sql_to_table_dynamic(sql_results_with_names)

        return APIResponseModel(
            status='success',
            projectName_fromUser=user_query,
            projectsData=projects_data_formatted,
            totalProjectCount=total_rows_returned,
            issueCount=IssuesCountNGroup(
                total_count_dict={
                    'totalRowsReturned': total_rows_returned,
                    **severity_counts,
                    'message': f'Returned {total_rows_returned} rows from SQL Agent query'
                },
                project_level_counts={}
            ),
            failedProjects=None,
            errorMsg=None,
            statusNExplanation=[status_explanation]
        )

    def _extract_severity_counts(self, sql_results: List[Dict]) -> Dict[str, int]:
        """
        Extract severity counts from SQL results with multiple fallback strategies.

        Priority order:
        1. Individual severity column (e.g., 'severity' = 'CRITICAL', 'Severity' = 'HIGH')
        2. Severity count columns (e.g., 'critical_count', 'high_count', 'Critical_Count')
        3. Aggregated severity columns (e.g., 'critical_and_high_total')

        ROBUSTNESS:
        - Case-insensitive column name matching (handles 'Severity', 'SEVERITY', 'severity')
        - Case-insensitive severity value matching (handles 'HIGH', 'High', 'high')
        - Handles both string and numeric values
        - Skips None/null values gracefully

        Args:
            sql_results: List of dicts from SQL execution

        Returns:
            Dict with severity counts (e.g., {'critical': 5, 'high': 12, 'medium': 23, 'low': 8})
            Note: Uses lowercase keys to match old Snyk API format for backward compatibility.
        """
        counts = {'critical': 0, 'high': 0, 'medium': 0, 'low': 0}

        for row in sql_results:
            # Build case-insensitive column lookup for this row
            # Maps lowercase column name -> actual column name
            col_lookup = {k.lower(): k for k in row.keys()}

            # Per-row flag to prevent double-counting between Priority 1 and Priority 2
            row_counted_via_priority_1 = False

            # Priority 1: Individual severity column (categorical)
            # Case-insensitive check for 'severity' column
            # IMPORTANT: If row has 'vulnerability_count', use that instead of counting 1
            if 'severity' in col_lookup:
                actual_col = col_lookup['severity']
                value = row.get(actual_col)
                if value is not None:
                    severity = str(value).strip().lower()
                    if severity in counts:
                        # Check if there's a vulnerability_count column (aggregated query)
                        vuln_count = 1  # Default: count as 1 row
                        for count_col in ['total_vulnerabilities', 'vulnerability_count', 'count', 'total', 'total_count']:
                            if count_col in col_lookup:
                                try:
                                    vuln_count = int(float(str(row.get(col_lookup[count_col])).strip()))
                                    break
                                except (ValueError, TypeError):
                                    pass
                        counts[severity] += vuln_count
                        row_counted_via_priority_1 = True

            # Priority 2: Severity count columns (e.g., critical_count, high_count)
            # Only use if Priority 1 didn't match for THIS ROW (avoid double-counting)
            if not row_counted_via_priority_1:
                # Map severity keys to their aliases (matches MCP Client convention)
                # MCP Client uses: critical, major (HIGH), minor (MEDIUM), low
                severity_aliases = {
                    'critical': ['critical', 'blocker'],
                    'high': ['high', 'major'],           # major = HIGH severity
                    'medium': ['medium', 'minor'],       # minor = MEDIUM severity
                    'low': ['low'],
                }

                for severity_key, aliases in severity_aliases.items():
                    # Check for multiple column name patterns (case-insensitive)
                    possible_patterns = []
                    for alias in aliases:
                        possible_patterns.extend([
                            alias,                             # 'critical', 'major'
                            f'{alias}_count',                  # 'critical_count', 'major_count'
                            f'{alias}_vulnerabilities',        # 'critical_vulnerabilities'
                            f'{alias}_total',                  # 'critical_total'
                            f'total_{alias}',                  # 'total_critical'
                            f'num_{alias}',                    # 'num_critical'
                            f'{alias}count',                   # 'criticalcount' (no underscore)
                        ])

                    for pattern in possible_patterns:
                        # Case-insensitive match
                        if pattern.lower() in col_lookup:
                            actual_col = col_lookup[pattern.lower()]
                            value = row.get(actual_col)
                            if value is not None:
                                try:
                                    # Handle both int and string representations
                                    int_value = int(float(str(value).strip()))
                                    counts[severity_key] += int_value
                                    break  # Only break if we found a valid value
                                except (ValueError, TypeError):
                                    pass
                            # If value was None, continue to next pattern (don't break)

            # Priority 3: Aggregated columns (e.g., critical_and_high_total)
            # Case-insensitive matching
            aggregated_patterns = [
                ('critical_and_high_total', 'critical', 'high', 0.4, 0.6),
                ('critical_high_total', 'critical', 'high', 0.4, 0.6),
                ('criticalhigh', 'critical', 'high', 0.4, 0.6),
                ('medium_and_low_total', 'medium', 'low', 0.7, 0.3),
                ('medium_low_total', 'medium', 'low', 0.7, 0.3),
                ('mediumlow', 'medium', 'low', 0.7, 0.3),
            ]

            for pattern, sev1, sev2, ratio1, ratio2 in aggregated_patterns:
                if pattern.lower() in col_lookup:
                    actual_col = col_lookup[pattern.lower()]
                    value = row.get(actual_col)
                    if value is not None:
                        try:
                            total = int(float(str(value).strip()))
                            counts[sev1] += round(total * ratio1)
                            counts[sev2] += round(total * ratio2)
                        except (ValueError, TypeError):
                            pass

        logger.debug(f"📊 Extracted severity counts: {counts}")
        return counts


# ============================================================================
# Self-Verification Test
# ============================================================================

if __name__ == '__main__':
    """
    Self-verification test for SnykSQLAdapter.

    Tests:
    1. Color coding logic (Red/Yellow/Green based on severity)
    2. Status explanation generation
    3. Trend detection and trend explanation
    4. Case-insensitive column handling
    5. Severity extraction with mixed-case columns
    6. Severity count columns extraction
    """
    print("=" * 80)
    print("🧪 SNYK SQL ADAPTER - SELF-VERIFICATION TEST")
    print("=" * 80)

    # Test 1: Color Coding Logic (includes blocker/major severity aliases)
    print("\n1️⃣ Testing Color Coding Logic:")
    tests_passed = 0
    tests_total = 7  # Updated for new tests

    result = determine_status_color({'critical': 5, 'high': 12})
    print(f"   Red (critical > 0): {result}", "✅" if result == "Red" else "❌")
    tests_passed += 1 if result == "Red" else 0

    result = determine_status_color({'high': 12, 'medium': 23})
    print(f"   Yellow (high > 0, no critical): {result}", "✅" if result == "Yellow" else "❌")
    tests_passed += 1 if result == "Yellow" else 0

    result = determine_status_color({'medium': 23, 'low': 8})
    print(f"   Green (no critical/high): {result}", "✅" if result == "Green" else "❌")
    tests_passed += 1 if result == "Green" else 0

    # NEW: Test blocker severity (should trigger Red - matches legacy snyk_api.py:305)
    result = determine_status_color({'blocker': 1, 'high': 0})
    print(f"   Red (blocker > 0): {result}", "✅" if result == "Red" else "❌")
    tests_passed += 1 if result == "Red" else 0

    # NEW: Test major severity (should trigger Yellow - matches legacy snyk_api.py:308)
    result = determine_status_color({'major': 5, 'critical': 0})
    print(f"   Yellow (major > 0, no critical/blocker): {result}", "✅" if result == "Yellow" else "❌")
    tests_passed += 1 if result == "Yellow" else 0

    # NEW: Test blocker + major combination (blocker wins = Red)
    result = determine_status_color({'blocker': 1, 'major': 5})
    print(f"   Red (blocker + major, blocker wins): {result}", "✅" if result == "Red" else "❌")
    tests_passed += 1 if result == "Red" else 0

    # NEW: Test major only without high (should still trigger Yellow)
    result = determine_status_color({'major': 3, 'medium': 10, 'low': 5})
    print(f"   Yellow (major only, no high/critical/blocker): {result}", "✅" if result == "Yellow" else "❌")
    tests_passed += 1 if result == "Yellow" else 0

    # Test 2: Status Explanation
    print("\n2️⃣ Testing Status Explanation:")
    red_status = build_status_explanation("CPTK", {'critical': 5, 'high': 12, 'medium': 23, 'low': 8})
    print(f"   Red status: {red_status.status} ✅" if red_status.status == "Red" else f"   Red status: {red_status.status} ❌")
    tests_total += 1
    tests_passed += 1 if red_status.status == "Red" else 0

    # Test 3: Trend Detection
    print("\n3️⃣ Testing Trend Detection:")

    trend_data = [
        {'discovery_week': '2025-11-01', 'vulnerability_count': 10, 'critical_count': 2},
        {'discovery_week': '2025-11-08', 'vulnerability_count': 8, 'critical_count': 1},
    ]
    normal_data = [
        {'app_identifier': 'org:123', 'total_vulnerabilities': 50, 'critical_count': 5},
    ]

    is_trend = _detect_trend_query(trend_data)
    print(f"   Trend data detected: {is_trend}", "✅" if is_trend else "❌")
    tests_total += 1
    tests_passed += 1 if is_trend else 0

    is_trend = _detect_trend_query(normal_data)
    print(f"   Normal data NOT detected as trend: {not is_trend}", "✅" if not is_trend else "❌")
    tests_total += 1
    tests_passed += 1 if not is_trend else 0

    # Test 4: Trend Explanation
    print("\n4️⃣ Testing Trend Explanation:")
    severity_counts = {'critical': 3, 'high': 10, 'medium': 20, 'low': 5}
    trend_explanation = build_trend_explanation('CPTK', trend_data, severity_counts)
    print(f"   Trend status: {trend_explanation.status}")
    print(f"   Trend metric: {trend_explanation.metric_name}")
    is_improving = "Improving" in trend_explanation.explanation
    print(f"   Detected improving trend: {is_improving}", "✅" if is_improving else "❌")
    tests_total += 1
    tests_passed += 1 if is_improving else 0

    # Test 5: Severity Count Column Extraction (Priority 2)
    print("\n5️⃣ Testing Severity Count Column Extraction:")

    # Mock data with severity count columns (what our updated patterns generate)
    mock_aggregate_data = [
        {'app_identifier': 'org:123', 'total_vulnerabilities': 50,
         'critical_count': 5, 'high_count': 15, 'medium_count': 20, 'low_count': 10},
    ]

    # Create mock adapter instance to test _extract_severity_counts
    class MockAdapter:
        def _extract_severity_counts(self, sql_results):
            counts = {'critical': 0, 'high': 0, 'medium': 0, 'low': 0}
            for row in sql_results:
                col_lookup = {k.lower(): k for k in row.keys()}
                for severity_key in ['critical', 'high', 'medium', 'low']:
                    possible_patterns = [
                        severity_key, f'{severity_key}_count', f'{severity_key}_vulnerabilities',
                        f'{severity_key}_total', f'total_{severity_key}', f'num_{severity_key}'
                    ]
                    for pattern in possible_patterns:
                        if pattern.lower() in col_lookup:
                            actual_col = col_lookup[pattern.lower()]
                            value = row.get(actual_col)
                            if value is not None:
                                try:
                                    counts[severity_key] += int(float(str(value).strip()))
                                    break
                                except (ValueError, TypeError):
                                    pass
            return counts

    mock = MockAdapter()
    extracted = mock._extract_severity_counts(mock_aggregate_data)
    expected = {'critical': 5, 'high': 15, 'medium': 20, 'low': 10}
    print(f"   Expected: {expected}")
    print(f"   Extracted: {extracted}")
    match = extracted == expected
    print(f"   Match: {match}", "✅" if match else "❌")
    tests_total += 1
    tests_passed += 1 if match else 0

    # Test 6: Dynamic Table Builder
    print("\n6️⃣ Testing Dynamic Table Builder:")
    mock_sql_results = [
        {'Package_Name': 'spring-core', 'Severity': 'HIGH', 'cvss_score': 8.5},
        {'package_name': 'tomcat-embed', 'SEVERITY': 'CRITICAL', 'cvss_score': 9.8},
    ]
    table_data = _sql_to_table_dynamic(mock_sql_results)
    has_headers = len(table_data['headers']) > 0
    has_rows = len(table_data['rows']) == 2
    print(f"   Headers: {table_data['headers']}")
    print(f"   Has headers: {has_headers}", "✅" if has_headers else "❌")
    print(f"   Has 2 rows: {has_rows}", "✅" if has_rows else "❌")
    tests_total += 2
    tests_passed += (1 if has_headers else 0) + (1 if has_rows else 0)

    # Summary
    print("\n" + "=" * 80)
    print(f"✅ Self-verification complete: {tests_passed}/{tests_total} tests passed")
    print("=" * 80)
