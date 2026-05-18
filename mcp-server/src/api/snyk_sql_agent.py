#!/usr/bin/env python3
"""
Snyk SQL Agent v2 - Refactored with Base Classes
=================================================

Production-ready agent that converts natural language questions
into SQL queries against Snyk vulnerability database.

This refactored version uses base classes for:
- Connection pooling (DatabasePool)
- SQL validation (BaseSQLValidator -> SnykSQLValidator)
- Example selection (BaseExampleSelector -> SnykExampleSelector)
- LLM SQL generation (BaseLLMSQLGenerator -> SnykLLMSQLGenerator)

Usage:
    agent = SnykSQLAgent()
    result = agent.query("Show me apps with critical vulnerabilities")

    # Disable cache to always use LLM
    agent = SnykSQLAgent(disable_cache=True)
"""

# ============================================================================
# Global Configuration
# ============================================================================

DISABLE_CACHE = False

# ============================================================================
# Imports
# ============================================================================

import os
import re
import json
import logging
import time
import uuid
from typing import Dict, List, Optional, Tuple
from pathlib import Path

# Import base classes
from api.base_sql_agent import (
    BaseExampleSelector,
    BaseLLMSQLGenerator,
    DatabaseClient,
    SQLGenerationError,
    SQLValidationError,
    InvalidIdentifierError,
    SnykSQLValidator,  # Use shared validator from base module
)

# Connection pool is initialized in app.py setup()
# DatabaseClient.from_pool() handles pool access internally

# Import configuration
from configs.snyk_config import (
    KNOWN_APP_NAMES,
    CATEGORY_KEYWORDS,
    SEVERITY_KEYWORDS,
    DEFAULT_LLM_PROVIDER,
    LLM_MODEL_DEFAULTS,
    LLM_TEMPERATURE,
    LLM_MAX_TOKENS,
    LLM_TIMEOUT_SECONDS,
    GEMINI_LOCATION,
    MODELS_WITHOUT_TEMPERATURE,
    # Smart Router and Static Query
    is_simple_query,
    is_simple_multi_project_query,  # NEW: Multi-project detection
    build_static_snyk_query,
    build_static_snyk_multi_query,  # NEW: Multi-project SQL builder
    get_security_status,
)
from helper_methods import truncate

# Configure logging
logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s - %(name)s - %(levelname)s - %(message)s'
)
logger = logging.getLogger(__name__)


# ============================================================================
# SnykSQLValidator is now imported from api.base_sql_agent.validator
# This eliminates code duplication and ensures consistent validation logic
# ============================================================================


# ============================================================================
# Security Helper Functions
# ============================================================================


def _sanitize_identifier(identifier: str) -> str:
    """
    Sanitize project identifier for safe SQL prompt embedding.

    Defense-in-depth measure to ensure only valid UUID-format identifiers
    are used in SQL templates, even though the source is server-controlled.

    Valid format: organization:<uuid>:project:<uuid>

    Args:
        identifier: Raw project identifier string

    Returns:
        Sanitized lowercase identifier

    Raises:
        InvalidIdentifierError: If identifier is invalid or potentially malicious

    Example:
        >>> _sanitize_identifier("organization:eb989483-...:project:2340688f-...")
        'organization:eb989483-...:project:2340688f-...'
        >>> _sanitize_identifier("DROP TABLE; --")
        InvalidIdentifierError: Invalid identifier format...
    """
    if not identifier or not isinstance(identifier, str):
        raise InvalidIdentifierError(
            f"Invalid identifier: {identifier!r} (must be non-empty string)"
        )

    # Only allow alphanumeric characters, hyphens, and colons (UUID format)
    # Pattern: organization:uuid:project:uuid
    if not re.match(r'^[a-zA-Z0-9\-:]+$', identifier):
        logger.warning(f"⚠️ Invalid identifier format rejected: {truncate(identifier)}")
        raise InvalidIdentifierError(
            f"Invalid identifier format: {truncate(identifier)} "
            f"(only alphanumeric, hyphens, colons allowed)"
        )

    return identifier.lower()


# ============================================================================
# Snyk Example Selector - Extends BaseExampleSelector
# ============================================================================

class SnykExampleSelector(BaseExampleSelector):
    """
    Snyk-specific example selector.

    Extends BaseExampleSelector with:
    - Snyk app name synonyms
    - Vulnerability-specific category keywords
    - Severity level detection
    """

    @property
    def known_app_names(self) -> Dict[str, List[str]]:
        return KNOWN_APP_NAMES

    @property
    def category_keywords(self) -> Dict[str, List[str]]:
        return CATEGORY_KEYWORDS

    def extract_severity_levels(self, user_question: str) -> List[str]:
        """
        Extract severity levels from user question.

        Severity Levels:
        - CRITICAL
        - HIGH
        - MEDIUM
        - LOW
        """
        user_lower = user_question.lower()
        matched_severities = []

        for severity_level, keywords in SEVERITY_KEYWORDS.items():
            for keyword in keywords:
                if keyword.lower() in user_lower:
                    matched_severities.append(severity_level)
                    break

        return list(set(matched_severities))

    def smart_pre_filter(self, user_question: str) -> List[str]:
        """
        Enhanced smart pre-filter with severity level detection.

        Priority:
        1. App name extraction (50x reduction)
        2. Category detection (10x reduction)
        3. Severity level detection (3x reduction)
        4. Keyword matching fallback
        """
        self.cache_stats['total_queries'] += 1

        # Step 1: App name extraction
        app_names = self.extract_app_names(user_question)
        if app_names:
            filtered = self._filter_by_app_names(app_names)
            if filtered:
                self.cache_stats['keyword_matched'] += 1
                self._record_reduction(len(filtered))
                logger.info(f"[SMART PRE-FILTER] Step 1 (APP): {len(self.queries)} → {len(filtered)} queries")
                return filtered

        # Step 2: Category detection
        category = self.detect_category(user_question)
        if category:
            filtered = self._filter_by_category(category)
            if filtered:
                self.cache_stats['keyword_matched'] += 1
                self._record_reduction(len(filtered))
                logger.info(f"[SMART PRE-FILTER] Step 2 (CATEGORY): {len(self.queries)} → {len(filtered)} queries")
                return filtered

        # Step 3: Severity level detection (Snyk-specific)
        severity_levels = self.extract_severity_levels(user_question)
        if severity_levels:
            filtered = self._filter_by_severity(severity_levels)
            if filtered:
                self.cache_stats['keyword_matched'] += 1
                self._record_reduction(len(filtered))
                logger.info(f"[SMART PRE-FILTER] Step 3 (SEVERITY): {len(self.queries)} → {len(filtered)} queries")
                return filtered

        # Step 4: Keyword matching fallback
        user_words = self.extract_words_from_question(user_question)
        if user_words:
            filtered = self._filter_by_keywords(user_words)
            if filtered and len(filtered) >= 5:
                self.cache_stats['keyword_matched'] += 1
                self._record_reduction(len(filtered))
                logger.info(f"[SMART PRE-FILTER] Step 4 (KEYWORDS): {len(self.queries)} → {len(filtered)} queries")
                return filtered

        # Fallback - return all queries
        self.cache_stats['no_keyword_match'] += 1
        logger.warning(f"[SMART PRE-FILTER] No filtering applied - searching all {len(self.queries)} queries")
        return list(self.queries.keys())

    def _filter_by_severity(self, severity_levels: List[str]) -> List[str]:
        """Filter queries that use the detected severity levels."""
        filtered = []
        for query_id, query_data in self.queries.items():
            sql = (query_data.get('sql') or '').lower()
            for severity in severity_levels:
                if severity.lower() in sql:
                    filtered.append(query_id)
                    break
        return filtered


# ============================================================================
# Snyk LLM SQL Generator - Extends BaseLLMSQLGenerator
# ============================================================================

class SnykLLMSQLGenerator(BaseLLMSQLGenerator):
    """
    Snyk-specific LLM SQL generator.

    Extends BaseLLMSQLGenerator with:
    - Snyk vulnerability schema
    - Single table (no JOINs needed)
    - Array column handling patterns
    - Severity-based ordering rules
    """

    def _build_prompt(
        self,
        user_question: str,
        examples: List[Dict],
        validation_errors: Optional[List[Dict]] = None,
        project_mapping: Optional[Dict] = None
    ) -> Tuple[str, str]:
        """
        Build Snyk-specific prompts for SQL generation.

        Returns: (system_prompt, user_prompt)
        """
        # ===========================================================================
        # PART 1: SYSTEM PROMPT
        # ===========================================================================

        system_prompt = """You are a PostgreSQL query generator for Snyk vulnerability data.

# SCHEMA: public.code_vulnerabilities (Single table, NO JOINs)

| Column | Type | Usage |
|--------|------|-------|
| source | VARCHAR | ALWAYS: `WHERE source = 'SNYK'` |
| status | VARCHAR | ALWAYS: `AND status = 'OPEN'` |
| app_identifier | VARCHAR | Format: `organization:{uuid}:project:{uuid}` |
| severity | VARCHAR | Values: 'CRITICAL', 'HIGH', 'MEDIUM', 'LOW' |
| cvss_score | FLOAT | Always: `ROUND(cvss_score::numeric, 2)` |
| cve_ids | TEXT[] | Array: use `unnest()` or `= ANY(cve_ids)` |
| package_name | VARCHAR | Vulnerable package name |
| is_fixable | BOOLEAN | Filter: `AND is_fixable = true` |
| title | VARCHAR | Vulnerability title |
| first_discovered_at | TIMESTAMP | When vuln was FIRST found (can be years ago) |
| last_seen_at | TIMESTAMP | When Snyk LAST confirmed it exists (recent scan) |

## Temporal Columns - CRITICAL

| Column | Meaning | Filter When User Says |
|--------|---------|----------------------|
| `first_discovered_at` | Discovery date | "new", "discovered", "found", "vulnerabilities from last X days" |
| `last_seen_at` | Last scan confirmation | "active", "present", "still exists", "recently scanned" |

**Key Insight**: A vuln from 2020 (`first_discovered_at`) can still be active today (`last_seen_at = yesterday`).

**🚨 ALWAYS include BOTH in SELECT for temporal queries:**
```sql
first_discovered_at::DATE AS discovered_date,
last_seen_at::DATE AS last_seen_date
```
For trends: add `MAX(last_seen_at)::DATE AS latest_last_seen`

---

# CRITICAL RULES (FOLLOW EXACTLY)

🚨 **THESE RULES ARE MANDATORY - VIOLATION CAUSES INCORRECT RESULTS**

1. **ALWAYS filter by project**: EVERY query MUST include a project filter UNLESS it's a ranking/comparison query
2. **ALWAYS include source filter**: `WHERE source = 'SNYK'`
3. **ALWAYS include status filter**: `AND status = 'OPEN'` (unless querying resolved)
4. **ALWAYS include severity breakdown**: `critical_count`, `high_count`, `medium_count`, `low_count`
5. **ALWAYS include last_seen**: `MAX(last_seen_at)::DATE AS latest_last_seen`
6. **ALWAYS include LIMIT**: Default `LIMIT 200`, use `LIMIT 10` for top/worst queries
7. **PROJECT FILTER PATTERN** (choose based on PROJECT-SPECIFIC CONTEXT below):
   - If system prompt shows `LIKE 'organization:xxx:project:%'` → use LIKE pattern
   - If system prompt lists individual IDs → use `= ANY(ARRAY[...]::text[])`
   - **NEVER** invent/hallucinate project IDs - use EXACTLY what's in system prompt
8. **MULTI-PROJECT queries**: Use OR of LIKE patterns: `(LIKE 'org1:project:%' OR LIKE 'org2:project:%')`
9. **CVSS scores**: Always use `ROUND(cvss_score::numeric, 2)`
10. **Date filters**: Use `NOW() - INTERVAL 'X days'` for relative dates
11. **Trend queries**: GROUP BY `DATE_TRUNC(...)` only - NO package_name in GROUP BY

## Standard Filters
- `AND is_fixable = true AND severity IN ('CRITICAL', 'HIGH', 'MEDIUM')`
- Severity ORDER: `CASE severity WHEN 'CRITICAL' THEN 1 WHEN 'HIGH' THEN 2 WHEN 'MEDIUM' THEN 3 WHEN 'LOW' THEN 4 END`

## GROUP BY

| Query Type | GROUP BY |
|------------|----------|
| Per-project | `app_identifier` |
| Severity breakdown | `app_identifier, severity` |
| Package analysis | `package_name` only |
| CVE analysis | `cve_id` |
| Trends | `DATE_TRUNC(...)` |

## Column Aliases

- Counts: `total_vulnerabilities`, `vulnerability_count`
- Severity: `critical_count`, `high_count`, `medium_count`
- CVSS: `avg_cvss_score`, `max_cvss_score`
- Dates: `discovered_date`, `last_seen_date`, `latest_last_seen`, `days_open`

---

# PATTERNS

## 1. AGGREGATE (count/total/top/worst)

🚨 **AGGREGATE QUERY REQUIREMENTS:**
1. ALWAYS include severity breakdown: `critical_count`, `high_count`, `medium_count`, `low_count`
2. Include `MAX(last_seen_at)::DATE AS latest_last_seen`

```sql
SELECT app_identifier,
       COUNT(*) AS total_vulnerabilities,
       COUNT(*) FILTER (WHERE severity = 'CRITICAL') AS critical_count,
       COUNT(*) FILTER (WHERE severity = 'HIGH') AS high_count,
       COUNT(*) FILTER (WHERE severity = 'MEDIUM') AS medium_count,
       COUNT(*) FILTER (WHERE severity = 'LOW') AS low_count,
       MAX(last_seen_at)::DATE AS latest_last_seen
FROM public.code_vulnerabilities
WHERE source = 'SNYK' AND status = 'OPEN' AND is_fixable = true
  AND severity IN ('CRITICAL', 'HIGH', 'MEDIUM')
GROUP BY app_identifier
ORDER BY total_vulnerabilities DESC LIMIT 200;
```

## 1B. AGGREGATE + TIME FILTER ("last K days", "discovered in X days")

🚨 **CRITICAL**: "Last K days" queries are EXACTLY the same as AGGREGATE queries, just with a date filter added.

```sql
-- "How many vulnerabilities discovered in last 30 days"
-- "Vulnerabilities for CPTK in last 7 days"
-- "Critical issues discovered this week"
SELECT app_identifier,
       COUNT(*) AS total_vulnerabilities,
       COUNT(*) FILTER (WHERE severity = 'CRITICAL') AS critical_count,
       COUNT(*) FILTER (WHERE severity = 'HIGH') AS high_count,
       COUNT(*) FILTER (WHERE severity = 'MEDIUM') AS medium_count,
       COUNT(*) FILTER (WHERE severity = 'LOW') AS low_count,
       MAX(last_seen_at)::DATE AS latest_last_seen
FROM public.code_vulnerabilities
WHERE source = 'SNYK' AND status = 'OPEN' AND is_fixable = true
  AND severity IN ('CRITICAL', 'HIGH', 'MEDIUM')
  AND first_discovered_at >= NOW() - INTERVAL '30 days'  -- ← Just add date filter
GROUP BY app_identifier
ORDER BY total_vulnerabilities DESC LIMIT 200;
```

## 2. TIME-SERIES (trend/daily/weekly/monthly)

🚨 **TREND QUERY DETECTION:**
Keywords that indicate TREND query: "trend", "trends", "trending", "over time", "over the last",
"in the last", "week by week", "day by day", "month by month", "daily", "weekly", "monthly",
"history", "historical", "discovery rate", "breakdown by date"

🚨 **DEFAULT TREND = WEEKLY + 90 DAYS**
When user asks for "trend" without specifying time range or granularity, use:
- **Granularity**: WEEKLY (DATE_TRUNC('week', ...))
- **Time Range**: 90 days (covers more data than 30 days)

🚨 **TREND QUERY REQUIREMENTS:**
1. ALWAYS include severity breakdown: `critical_count`, `high_count`, `medium_count`, `low_count`
2. **DO NOT** include `package_name` in GROUP BY for trend queries (creates fragmented results)
3. Group ONLY by `DATE_TRUNC(...)` for clean time-period summaries
4. ALWAYS include `MAX(last_seen_at)::DATE AS latest_last_seen`
5. Use appropriate DATE_TRUNC based on time range:
   - "daily" or "last 7 days": 'day' + 7-30 days
   - "weekly" or "trend" (default): 'week' + 90 days
   - "monthly" or "last 6 months": 'month' + 180 days

```sql
-- DEFAULT TREND (use this when user just says "trend" without time range)
SELECT DATE_TRUNC('week', first_discovered_at)::DATE AS discovery_week,
       COUNT(*) AS vulnerability_count,
       COUNT(*) FILTER (WHERE severity = 'CRITICAL') AS critical_count,
       COUNT(*) FILTER (WHERE severity = 'HIGH') AS high_count,
       COUNT(*) FILTER (WHERE severity = 'MEDIUM') AS medium_count,
       COUNT(*) FILTER (WHERE severity = 'LOW') AS low_count,
       MAX(last_seen_at)::DATE AS latest_last_seen
FROM public.code_vulnerabilities
WHERE source = 'SNYK' AND status = 'OPEN'
  AND first_discovered_at >= NOW() - INTERVAL '90 days'
GROUP BY DATE_TRUNC('week', first_discovered_at)
ORDER BY discovery_week DESC LIMIT 200;

-- Daily trend (ONLY when user explicitly asks for "daily" or "last 7 days")
SELECT DATE_TRUNC('day', first_discovered_at)::DATE AS discovery_date,
       COUNT(*) AS vulnerability_count,
       COUNT(*) FILTER (WHERE severity = 'CRITICAL') AS critical_count,
       COUNT(*) FILTER (WHERE severity = 'HIGH') AS high_count,
       COUNT(*) FILTER (WHERE severity = 'MEDIUM') AS medium_count,
       COUNT(*) FILTER (WHERE severity = 'LOW') AS low_count,
       MAX(last_seen_at)::DATE AS latest_last_seen
FROM public.code_vulnerabilities
WHERE source = 'SNYK' AND status = 'OPEN'
  AND first_discovered_at >= NOW() - INTERVAL '30 days'
GROUP BY DATE_TRUNC('day', first_discovered_at)
ORDER BY discovery_date DESC LIMIT 200;

-- Monthly trend (ONLY when user explicitly asks for "monthly" or "last 6 months")
SELECT DATE_TRUNC('month', first_discovered_at)::DATE AS discovery_month,
       COUNT(*) AS vulnerability_count,
       COUNT(*) FILTER (WHERE severity = 'CRITICAL') AS critical_count,
       COUNT(*) FILTER (WHERE severity = 'HIGH') AS high_count,
       COUNT(*) FILTER (WHERE severity = 'MEDIUM') AS medium_count,
       COUNT(*) FILTER (WHERE severity = 'LOW') AS low_count,
       MAX(last_seen_at)::DATE AS latest_last_seen
FROM public.code_vulnerabilities
WHERE source = 'SNYK' AND status = 'OPEN'
  AND first_discovered_at >= NOW() - INTERVAL '180 days'
GROUP BY DATE_TRUNC('month', first_discovered_at)
ORDER BY discovery_month DESC LIMIT 200;
```
**Note**: "last 30 days" WITHOUT "trend/daily" → use AGGREGATE with time filter, not time-series

## 3. TEMPORAL DETAIL (list/show/detail individual vulnerabilities)

🚨 **IMPORTANT**: Use this pattern ONLY when user asks to "list", "show", "detail" individual vulnerabilities.
For counts/aggregates with time filter, use Pattern 1B instead.

**Filter Selection**:
| User Intent | Filter |
|-------------|--------|
| "discovered in last X days" | `first_discovered_at >= NOW() - INTERVAL 'X days'` |
| "active in last X days" | `last_seen_at >= NOW() - INTERVAL 'X days'` |
| "aging/old (>60 days)" | `first_discovered_at < NOW() - INTERVAL '60 days'` |

```sql
-- List recently discovered vulnerabilities (detail view)
SELECT app_identifier, title, severity,
       ROUND(cvss_score::numeric, 2) AS cvss_score, package_name,
       first_discovered_at::DATE AS discovered_date,
       last_seen_at::DATE AS last_seen_date
FROM public.code_vulnerabilities
WHERE source = 'SNYK' AND status = 'OPEN' AND is_fixable = true
  AND severity IN ('CRITICAL', 'HIGH', 'MEDIUM')
  AND first_discovered_at >= NOW() - INTERVAL '7 days'
ORDER BY first_discovered_at DESC, severity LIMIT 200;

-- List aging vulnerabilities (add days_open)
SELECT app_identifier, title, severity,
       ROUND(cvss_score::numeric, 2) AS cvss_score, package_name,
       first_discovered_at::DATE AS discovered_date,
       last_seen_at::DATE AS last_seen_date,
       EXTRACT(DAY FROM NOW() - first_discovered_at)::INT AS days_open
FROM public.code_vulnerabilities
WHERE source = 'SNYK' AND status = 'OPEN' AND is_fixable = true
  AND severity IN ('CRITICAL', 'HIGH', 'MEDIUM')
  AND first_discovered_at < NOW() - INTERVAL '60 days'
ORDER BY first_discovered_at ASC LIMIT 200;
```

## 4. RANKING (top K / bottom K)

🚨 **Always include all 4 severity counts**

```sql
SELECT app_identifier,
       COUNT(*) AS total_vulnerabilities,
       COUNT(*) FILTER (WHERE severity = 'CRITICAL') AS critical_count,
       COUNT(*) FILTER (WHERE severity = 'HIGH') AS high_count,
       COUNT(*) FILTER (WHERE severity = 'MEDIUM') AS medium_count,
       COUNT(*) FILTER (WHERE severity = 'LOW') AS low_count,
       MAX(last_seen_at)::DATE AS latest_last_seen
FROM public.code_vulnerabilities
WHERE source = 'SNYK' AND status = 'OPEN' AND is_fixable = true
  AND severity IN ('CRITICAL', 'HIGH', 'MEDIUM')
GROUP BY app_identifier
ORDER BY total_vulnerabilities DESC NULLS LAST LIMIT 5;
```

## 5. PACKAGE ANALYSIS (GROUP BY package_name only)

🚨 **Always include all 4 severity counts**

```sql
SELECT package_name,
       COUNT(*) AS vulnerability_count,
       COUNT(*) FILTER (WHERE severity = 'CRITICAL') AS critical_count,
       COUNT(*) FILTER (WHERE severity = 'HIGH') AS high_count,
       COUNT(*) FILTER (WHERE severity = 'MEDIUM') AS medium_count,
       COUNT(*) FILTER (WHERE severity = 'LOW') AS low_count,
       MAX(ROUND(cvss_score::numeric, 2)) AS max_cvss_score,
       MAX(last_seen_at)::DATE AS latest_last_seen
FROM public.code_vulnerabilities
WHERE source = 'SNYK' AND status = 'OPEN' AND is_fixable = true
  AND severity IN ('CRITICAL', 'HIGH', 'MEDIUM')
GROUP BY package_name
ORDER BY vulnerability_count DESC LIMIT 200;
```

## 6. CVE TRACKING

🚨 **Always include all 4 severity counts**

```sql
SELECT unnest(cve_ids) AS cve_id,
       COUNT(*) AS vulnerability_count,
       COUNT(*) FILTER (WHERE severity = 'CRITICAL') AS critical_count,
       COUNT(*) FILTER (WHERE severity = 'HIGH') AS high_count,
       COUNT(*) FILTER (WHERE severity = 'MEDIUM') AS medium_count,
       COUNT(*) FILTER (WHERE severity = 'LOW') AS low_count,
       MAX(severity) AS max_severity,
       MAX(ROUND(cvss_score::numeric, 2)) AS max_cvss_score,
       MAX(last_seen_at)::DATE AS latest_last_seen
FROM public.code_vulnerabilities
WHERE source = 'SNYK' AND status = 'OPEN'
  AND cve_ids IS NOT NULL AND array_length(cve_ids, 1) > 0
GROUP BY cve_id
ORDER BY max_cvss_score DESC LIMIT 200;
```

**PATTERN 6.5: CVE/CWE List Aggregation** (Correlated Subquery for Comma-Separated Lists)

**Use For**: "list CVEs", "show CVE IDs", "what CVEs does project X have"

```sql
SELECT
  cv_outer.app_identifier,
  COUNT(*) AS total_vulnerabilities,
  -- CVE list as comma-separated string
  (SELECT STRING_AGG(DISTINCT cve, ', ' ORDER BY cve)
   FROM (
     SELECT unnest(cv_inner.cve_ids) AS cve
     FROM code_vulnerabilities cv_inner
     WHERE cv_inner.app_identifier = cv_outer.app_identifier
       AND cv_inner.source = 'SNYK'
       AND cv_inner.status = 'OPEN'
   ) unnested_cves
  ) AS cve_list,
  -- CWE list (same pattern)
  (SELECT STRING_AGG(DISTINCT cwe, ', ' ORDER BY cwe)
   FROM (
     SELECT unnest(cv_inner.cwe_ids) AS cwe
     FROM code_vulnerabilities cv_inner
     WHERE cv_inner.app_identifier = cv_outer.app_identifier
       AND cv_inner.source = 'SNYK'
       AND cv_inner.status = 'OPEN'
   ) unnested_cwes
  ) AS cwe_list
FROM code_vulnerabilities cv_outer
WHERE source = 'SNYK'
  AND status = 'OPEN'
  AND LOWER(app_identifier) = ANY(ARRAY[...]::text[])
GROUP BY cv_outer.app_identifier
LIMIT 200;
```

**Result**: Returns "CVE-2023-1234, CVE-2023-5678" instead of multiple rows.
**Critical**: Use correlated subquery (cv_inner references cv_outer) - NOT unnest in STRING_AGG directly!

---

"""

        # ---------------------------------------------------------------------------
        # PROJECT-SPECIFIC CONTEXT (Dynamic injection)
        # ---------------------------------------------------------------------------
        if project_mapping:
            logger.debug(f"project_mapping keys: {list(project_mapping.keys())}")

        # ============================================================
        # TWO-PROJECT COMPARISON MODE
        # ============================================================
        if project_mapping and project_mapping.get('is_comparison'):
            project_a = project_mapping.get("project_a", {})
            project_b = project_mapping.get("project_b", {})

            system_prompt += "\n# TWO-PROJECT COMPARISON CONTEXT\n\n"
            system_prompt += f"🚨 **USER IS COMPARING: `{project_a['name']}` vs `{project_b['name']}`**\n\n"

            # Show Project A details (limited to 5 examples for brevity)
            system_prompt += f"## Project A: `{project_a['name']}` ({len(project_a['ids'])} sub-projects)\n"
            system_prompt += f"Example IDs:\n```\n"
            for pid in project_a['ids'][:5]:
                system_prompt += f"{pid.lower()}\n"
            if len(project_a['ids']) > 5:
                system_prompt += f"... and {len(project_a['ids']) - 5} more (use <<PROJECT_A_IDS>> placeholder)\n"
            system_prompt += "```\n\n"

            # Show Project B details (limited to 5 examples for brevity)
            system_prompt += f"## Project B: `{project_b['name']}` ({len(project_b['ids'])} sub-projects)\n"
            system_prompt += f"Example IDs:\n```\n"
            for pid in project_b['ids'][:5]:
                system_prompt += f"{pid.lower()}\n"
            if len(project_b['ids']) > 5:
                system_prompt += f"... and {len(project_b['ids']) - 5} more (use <<PROJECT_B_IDS>> placeholder)\n"
            system_prompt += "```\n\n"

            # Add clear warning about large projects like SFDC
            system_prompt += f"""## 🚨 MANDATORY: Use Placeholders for Large Projects

**SFDC has 98 sub-projects** - DO NOT list all IDs. Use placeholders instead.

**CORRECT (use this):**
```sql
SELECT
    CASE
        WHEN LOWER(app_identifier) IN (<<PROJECT_A_IDS>>) THEN 'BOOKFAIRS_US'
        WHEN LOWER(app_identifier) IN (<<PROJECT_B_IDS>>) THEN 'SFDC'
    END AS project_name,
    COUNT(*) AS total_vulnerabilities
FROM public.code_vulnerabilities
WHERE source = 'SNYK' AND status = 'OPEN'
  AND LOWER(app_identifier) IN (<<ALL_PROJECT_IDS>>)
GROUP BY project_name;
```

**WRONG (causes truncation):**
```sql
-- DO NOT DO THIS - will truncate for large projects like SFDC
WHEN LOWER(app_identifier) IN ('org:xxx:proj:1', 'org:xxx:proj:2', ... 98 more ...)
```

The system will automatically replace placeholders with actual IDs after you generate the SQL.

"""

            # MANDATORY Comparison Template with PLACEHOLDERS (not full IDs)
            system_prompt += f"""## 🚨 MANDATORY Comparison Query Template

**IMPORTANT:** Use the PLACEHOLDER markers exactly as shown. The system will automatically replace them with actual project IDs after SQL generation.

```sql
SELECT
    CASE
        WHEN LOWER(app_identifier) IN (<<PROJECT_A_IDS>>) THEN '{project_a['name']}'
        WHEN LOWER(app_identifier) IN (<<PROJECT_B_IDS>>) THEN '{project_b['name']}'
    END AS project_name,
    COUNT(*) AS total_vulnerabilities,
    COUNT(*) FILTER (WHERE severity = 'CRITICAL') AS critical_count,
    COUNT(*) FILTER (WHERE severity = 'HIGH') AS high_count,
    COUNT(*) FILTER (WHERE severity = 'MEDIUM') AS medium_count,
    COUNT(*) FILTER (WHERE severity = 'LOW') AS low_count,
    COUNT(DISTINCT app_identifier) AS sub_project_count,
    ROUND(AVG(cvss_score)::numeric, 2) AS avg_cvss,
    MAX(last_seen_at)::DATE AS latest_last_seen
FROM public.code_vulnerabilities
WHERE source = 'SNYK'
  AND status = 'OPEN'
  AND is_fixable = true
  AND severity IN ('CRITICAL', 'HIGH', 'MEDIUM')
  AND LOWER(app_identifier) IN (<<ALL_PROJECT_IDS>>)
GROUP BY project_name
ORDER BY total_vulnerabilities DESC;
```

## 🚨 CRITICAL RULES FOR COMPARISON QUERIES

1. **USE PLACEHOLDERS** exactly as shown: `<<PROJECT_A_IDS>>`, `<<PROJECT_B_IDS>>`, `<<ALL_PROJECT_IDS>>`
2. **DO NOT** try to list all project IDs manually - the system injects them automatically
3. **GROUP BY `project_name`** (the CASE result, NOT app_identifier)
4. **NEVER USE LIKE PATTERNS** for comparison queries
5. **Copy the exact SQL template above** - just add/remove columns as needed

## ✅ PLACEHOLDER REFERENCE

| Placeholder | Description | Auto-injected |
|-------------|-------------|---------------|
| `<<PROJECT_A_IDS>>` | All {len(project_a['ids'])} IDs for {project_a['name']} | Yes |
| `<<PROJECT_B_IDS>>` | All {len(project_b['ids'])} IDs for {project_b['name']} | Yes |
| `<<ALL_PROJECT_IDS>>` | Combined {len(project_a['ids']) + len(project_b['ids'])} IDs for WHERE clause | Yes |

## 📋 GUIDELINES

- The placeholders will be replaced with exact IN clause values after SQL generation
- This approach handles projects with many sub-projects (like SFDC with 98 IDs)
- Always use the CASE WHEN structure to label results by project name
- Group by the CASE result alias (project_name), never by app_identifier

---

"""

        # ============================================================
        # SINGLE PROJECT OR AGGREGATE MODE (existing code)
        # ============================================================
        elif project_mapping and (project_mapping.get('snyk_project_ids') or project_mapping.get('project_ids')):
            raw_snyk_ids = project_mapping.get('snyk_project_ids') or project_mapping.get('project_ids', [])
            project_synonyms = project_mapping.get('synonyms', [])

            # Sanitize identifiers for defense-in-depth (prevents SQL injection in prompts)
            validated_snyk_ids = []
            for sid in raw_snyk_ids:
                try:
                    sanitized = _sanitize_identifier(sid)
                    validated_snyk_ids.append({'id': sanitized, 'app_name': sid})
                except InvalidIdentifierError as e:
                    logger.warning(f"Skipping invalid identifier: {e}")
                    # Continue processing other IDs

            # CRITICAL: Fail if no valid identifiers available
            # This prevents unfiltered queries that could return ALL data
            # Catches both: empty input list AND all identifiers failing validation
            if not validated_snyk_ids:
                input_count = len(raw_snyk_ids) if raw_snyk_ids else 0
                raise SQLValidationError(
                    f"No valid project identifiers available (input had {input_count} identifiers). "
                    "Cannot generate query without valid project filter. "
                    "Check project_mapping.json for valid identifiers."
                )

            # Extract project name
            project_name = None
            if validated_snyk_ids:
                first_id = validated_snyk_ids[0]['id']
                cleaned = first_id.replace('project:', '').replace('app:', '').strip()
                if cleaned and cleaned.lower() != 'null':
                    project_name = cleaned

            if not project_name:
                acronyms = re.findall(r'\b[A-Z]{2,}\b', user_question)
                project_name = acronyms[0] if acronyms else user_question[:30]

            system_prompt += "\n# PROJECT-SPECIFIC CONTEXT\n\n"
            system_prompt += f"**CRITICAL**: USER IS ASKING ABOUT PROJECT: `{project_name.upper()}`\n\n"

            if project_synonyms:
                system_prompt += f"**Project Synonyms**: {', '.join(f'`{syn}`' for syn in project_synonyms[:8])}\n\n"

            if validated_snyk_ids:
                snyk_count = len(validated_snyk_ids)
                # Use pattern matching when >10 projects (avoids LLM hallucinating IDs)
                if snyk_count > 10:
                    # Extract ALL unique org IDs from all identifiers
                    unique_orgs = set()
                    for snyk_data in validated_snyk_ids:
                        sid = snyk_data['id'].lower()
                        if ':project:' in sid:
                            org_part = sid.split(':project:')[0]  # "organization:xxx"
                            unique_orgs.add(org_part)

                    if len(unique_orgs) == 1:
                        # Single org - use simple LIKE pattern (original behavior)
                        pattern = f"{list(unique_orgs)[0]}:project:%"
                        system_prompt += f"**Snyk Project IDs** ({snyk_count} projects in same org):\n"
                        system_prompt += f"  - **USE LIKE PATTERN**: `LOWER(app_identifier) LIKE '{pattern}'`\n"
                        system_prompt += f"  - Do NOT list individual project IDs\n\n"
                    else:
                        # Multiple orgs - use OR of LIKE patterns
                        patterns = [f"LOWER(app_identifier) LIKE '{org}:project:%'" for org in sorted(unique_orgs)]
                        or_clause = ' OR '.join(patterns)
                        system_prompt += f"**Snyk Project IDs** ({snyk_count} projects across {len(unique_orgs)} organizations):\n"
                        system_prompt += f"  - **USE MULTI-ORG LIKE PATTERN**: `({or_clause})`\n"
                        system_prompt += f"  - Do NOT list individual project IDs\n\n"
                        logger.info(f"Multi-org query: {len(unique_orgs)} organizations detected")
                else:
                    # Use IN clause only for small lists (<=10 projects)
                    system_prompt += f"**Snyk Project IDs** ({snyk_count} projects):\n"
                    for snyk_data in validated_snyk_ids:
                        system_prompt += f"  - `{snyk_data['id']}`\n"
                    system_prompt += "\n"

            # SQL Template - Updated to include severity breakdown
            system_prompt += "**🚨 MANDATORY Query Template (ALWAYS include severity breakdown):**\n\n"
            if validated_snyk_ids and len(validated_snyk_ids) > 10:
                # Extract unique orgs again for template
                unique_orgs = set()
                for snyk_data in validated_snyk_ids:
                    sid = snyk_data['id'].lower()
                    if ':project:' in sid:
                        org_part = sid.split(':project:')[0]
                        unique_orgs.add(org_part)

                if len(unique_orgs) == 1:
                    # Single org - use simple LIKE pattern
                    pattern = f"{list(unique_orgs)[0]}:project:%"
                    project_filter = f"LOWER(app_identifier) LIKE '{pattern}'"
                else:
                    # Multiple orgs - use OR of LIKE patterns
                    patterns = [f"LOWER(app_identifier) LIKE '{org}:project:%'" for org in sorted(unique_orgs)]
                    project_filter = f"({' OR '.join(patterns)})"

                system_prompt += f"""```sql
SELECT COUNT(*) AS total_vulnerabilities,
       COUNT(*) FILTER (WHERE severity = 'CRITICAL') AS critical_count,
       COUNT(*) FILTER (WHERE severity = 'HIGH') AS high_count,
       COUNT(*) FILTER (WHERE severity = 'MEDIUM') AS medium_count,
       COUNT(*) FILTER (WHERE severity = 'LOW') AS low_count,
       MAX(last_seen_at)::DATE AS latest_last_seen
FROM public.code_vulnerabilities
WHERE source = 'SNYK'
  AND status = 'OPEN'
  AND is_fixable = true
  AND severity IN ('CRITICAL', 'HIGH', 'MEDIUM')
  AND {project_filter}
LIMIT 200;
```

**For "last K days" queries, just add date filter:**
```sql
  AND first_discovered_at >= NOW() - INTERVAL 'K days'
```

"""
            else:
                # Use IN clause only for <=10 projects (all IDs fit in prompt)
                snyk_ids = "',\n    '".join([s['id'].lower() for s in validated_snyk_ids]) if validated_snyk_ids else ""
                system_prompt += f"""```sql
SELECT COUNT(*) AS total_vulnerabilities,
       COUNT(*) FILTER (WHERE severity = 'CRITICAL') AS critical_count,
       COUNT(*) FILTER (WHERE severity = 'HIGH') AS high_count,
       COUNT(*) FILTER (WHERE severity = 'MEDIUM') AS medium_count,
       COUNT(*) FILTER (WHERE severity = 'LOW') AS low_count,
       MAX(last_seen_at)::DATE AS latest_last_seen
FROM public.code_vulnerabilities
WHERE source = 'SNYK'
  AND status = 'OPEN'
  AND is_fixable = true
  AND severity IN ('CRITICAL', 'HIGH', 'MEDIUM')
  AND LOWER(app_identifier) IN (
    '{snyk_ids}'
  )
LIMIT 200;
```

**For "last K days" queries, just add date filter:**
```sql
  AND first_discovered_at >= NOW() - INTERVAL 'K days'
```

"""

            system_prompt += "---\n\n"

        # ===========================================================================
        # PART 2: USER PROMPT
        # ===========================================================================
        user_prompt = ""

        # Few-shot examples
        if examples:
            user_prompt += "\n# EXAMPLE PATTERNS (Follow These Exactly)\n\n"
            for idx, ex in enumerate(examples, 1):
                user_prompt += f"## Example {idx}: {ex.get('description', 'N/A')}\n"
                user_prompt += f"**Category**: {ex.get('category', 'N/A')}\n"
                user_prompt += "```sql\n" + ex['sql'] + "\n```\n\n"

        # User question
        user_prompt += f"\n# USER QUESTION\n\n{user_question}\n\n"

        # Critical rules reminder (concise - details in system prompt)
        user_prompt += """# CHECKLIST

🚨 **SEVERITY BREAKDOWN IS MANDATORY FOR ALL AGGREGATE QUERIES**

- [ ] `critical_count`, `high_count`, `medium_count`, `low_count` columns (for ANY count/aggregate)
- [ ] `MAX(last_seen_at)::DATE AS latest_last_seen` (for aggregates/trends)
- [ ] `WHERE source = 'SNYK' AND status = 'OPEN'`
- [ ] `LIMIT` included (default 200)
- [ ] For "last K days": Use AGGREGATE pattern + `AND first_discovered_at >= NOW() - INTERVAL 'K days'`
- [ ] For trends: GROUP BY `DATE_TRUNC(...)` ONLY (NO package_name in GROUP BY!)
- [ ] For detail/list queries: include BOTH `discovered_date` AND `last_seen_date`
- [ ] CVSS: `ROUND(cvss_score::numeric, 2)`

🚨 **CRITICAL: PROJECT FILTER RULE**

When examples show `<USE_PROJECT_FILTER_FROM_SYSTEM_PROMPT>`, you MUST:
1. Look at the **PROJECT-SPECIFIC CONTEXT** section in the system prompt above
2. Use the EXACT project filter pattern shown there (LIKE pattern or IN clause)
3. NEVER copy the placeholder literally - always replace with actual filter
4. **NEVER** omit the project filter (causes ALL data to be returned!)

**PROJECT FILTER VERIFICATION:**
- If PROJECT-SPECIFIC CONTEXT shows `LIKE 'organization:xxx:project:%'` → USE LIKE
- If PROJECT-SPECIFIC CONTEXT lists individual IDs → USE ANY(ARRAY[...])
- Examples show SQL STRUCTURE only - get IDs/pattern from PROJECT-SPECIFIC CONTEXT
- Omitting project filter = returning ALL 1000+ vulnerabilities (WRONG!)

"""

        # Validation errors (if retrying)
        if validation_errors:
            user_prompt += "\n# PREVIOUS ERRORS (FIX THESE!)\n\n"
            for err in validation_errors:
                user_prompt += f"Attempt {err['attempt']}: {err['error']}\n"
            user_prompt += "\n"

        # Output format
        user_prompt += """# OUTPUT FORMAT

Return ONLY the SQL query itself. Do NOT include:
- Markdown code fences (```sql```)
- Explanations or comments outside the SQL
- Multiple queries (only ONE query)

Just return clean, executable PostgreSQL SQL.
"""

        return (system_prompt, user_prompt)


# ============================================================================
# Main Agent - Snyk SQL Agent
# ============================================================================

class SnykSQLAgent:
    """
    Main Snyk SQL Agent using refactored base classes.

    3-Tier Execution Strategy:
    1. LLM-generated SQL (preferred)
    2. Keyword-matched pre-built query (fallback)
    3. Legacy hardcoded query (last resort)
    """

    def __init__(
        self,
        provider: Optional[str] = None,
        model_name: Optional[str] = None,
        # OpenAI credentials
        openai_api_key: Optional[str] = None,
        # Gemini/Vertex AI credentials
        gemini_api_key: Optional[str] = None,
        gemini_client_email: Optional[str] = None,
        gemini_project_id: Optional[str] = None,
        gemini_location: Optional[str] = None,
        # Database credentials
        db_host: Optional[str] = None,
        db_port: Optional[int] = None,
        db_name: Optional[str] = None,
        db_user: Optional[str] = None,
        db_password: Optional[str] = None,
        query_library_path: Optional[str] = None,
        disable_cache: bool = False,
        use_pool: bool = True
    ):
        # Load DB credentials from environment
        db_host = db_host or os.getenv("DB_HOST", "")
        db_port = db_port or int(os.getenv("DB_PORT", "5432"))
        db_name = db_name or os.getenv("DB_NAME", "data-ingestion")
        db_user = db_user or os.getenv("DB_USER", "svc_annot_dev")
        db_password = db_password or os.getenv("DB_PASSWORD")

        if not db_password:
            raise ValueError("db_password is required. Set DB_PASSWORD environment variable.")

        # Load LLM provider
        provider = provider or os.getenv("LLM_PROVIDER", DEFAULT_LLM_PROVIDER)
        provider = provider.lower()

        # Load LLM credentials
        if provider == "openai":
            openai_api_key = openai_api_key or os.getenv('OPENAI_API_KEY')
            if not openai_api_key:
                raise ValueError("OpenAI API key required")
        elif provider == "gemini":
            gemini_api_key = gemini_api_key or os.getenv('GEMINI_API_KEY')
            gemini_client_email = gemini_client_email or os.getenv('GEMINI_CLIENT_EMAIL')
            gemini_project_id = gemini_project_id or os.getenv('GEMINI_PROJECT_ID')
            gemini_location = gemini_location or os.getenv('GEMINI_LOCATION', GEMINI_LOCATION)

            if not all([gemini_api_key, gemini_client_email, gemini_project_id]):
                raise ValueError("Gemini requires: GEMINI_API_KEY, GEMINI_CLIENT_EMAIL, GEMINI_PROJECT_ID")
        else:
            raise ValueError(f"Unsupported provider: {provider}")

        # Load query library
        if query_library_path is None:
            # Use os.path pattern like helper_methods.py (proven to work in Docker)
            query_library_path = os.path.join(
                os.path.dirname(__file__),
                '..', 'configs', 'snyk_query_library.json'
            )
            query_library_path = os.path.abspath(query_library_path)

        with open(query_library_path, 'r') as f:
            self.query_library = json.load(f)

        # Initialize components using base classes
        self.sql_validator = SnykSQLValidator()

        # Pass project_mapping.json path for dynamic ID injection
        # Use os.path pattern like helper_methods.py (proven to work in Docker)
        mapping_path = os.path.join(
            os.path.dirname(__file__),
            '..', 'data', 'project_mapping.json'
        )
        mapping_path_str = os.path.abspath(mapping_path)

        # Add defensive logging
        logger.debug(f"🔍 Snyk SQL Agent paths:")
        logger.debug(f"  query_library: {query_library_path} (exists: {os.path.exists(query_library_path)})")
        logger.debug(f"  project_mapping: {mapping_path_str} (exists: {os.path.exists(mapping_path_str)})")

        self.example_selector = SnykExampleSelector(
            self.query_library,
            mapping_path=mapping_path_str
        )

        # Initialize database client (with or without pool)
        # NOTE: Pool must be pre-initialized by app.py setup() to respect
        # DB_POOL_MIN/DB_POOL_MAX environment variables. Do NOT initialize
        # pool here with hardcoded values.
        if use_pool:
            self.db_client = DatabaseClient.from_pool()
            logger.debug("Using connection pool for database")
        else:
            self.db_client = DatabaseClient.standalone(
                host=db_host,
                port=db_port,
                database=db_name,
                user=db_user,
                password=db_password
            )
            logger.debug("Using standalone connections for database")

        # Fetch table schema
        self.table_schema = self._fetch_table_schema()

        # Initialize LLM generator
        self.llm_generator = SnykLLMSQLGenerator(
            sql_validator=self.sql_validator,
            example_selector=self.example_selector,
            db_client=self.db_client,
            provider=provider,
            model_name=model_name,
            openai_api_key=openai_api_key,
            gemini_api_key=gemini_api_key,
            gemini_client_email=gemini_client_email,
            gemini_project_id=gemini_project_id,
            gemini_location=gemini_location,
            disable_cache=disable_cache or DISABLE_CACHE,
            table_schema=self.table_schema
        )

        cache_status = "DISABLED" if (disable_cache or DISABLE_CACHE) else "ENABLED"
        logger.debug(f"Snyk SQL Agent v2 initialized with {provider.upper()} | Cache: {cache_status}")

    def _fetch_table_schema(self) -> List[Dict]:
        """
        Fetch schema for code_vulnerabilities table.

        SCHEMA CACHING BEHAVIOR:
        ------------------------
        This method is called ONCE during agent initialization (in __init__).
        The schema is cached in self.table_schema for the lifetime of the agent.

        Implications:
        1. Schema changes (new columns, type changes) are NOT picked up automatically
        2. Server restart is required to refresh schema after DB migrations
        3. Alternatively, call reset_adapters() + initialize_all_adapters() to refresh

        The cached schema is used by:
        - LLM prompt generation (provides column names/types to LLM)
        - Health check endpoint (reports schema_columns count)

        To manually refresh without restart:
            from api.agent_singletons import reset_adapters, initialize_all_adapters
            reset_adapters()           # Clears singleton + schema cache
            initialize_all_adapters()  # Fetches fresh schema from PostgreSQL

        Returns:
            List[Dict]: Schema info with 'column_name' and 'data_type' for each column
        """
        schema_query = """
        SELECT column_name, data_type
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'code_vulnerabilities'
        ORDER BY ordinal_position;
        """
        try:
            results, _ = self.db_client.execute_query(schema_query)
            logger.debug(f"[SCHEMA CACHE] Fetched and cached schema: {len(results)} columns")
            return results
        except Exception as e:
            logger.warning(f"[SCHEMA CACHE] Failed to fetch schema: {e}")
            return []

    def query_agent(
        self,
        user_question: str,
        raw_query: Optional[str] = None,
        project_mapping: Optional[Dict] = None
    ) -> Dict:
        """
        Unified query method with timing tracking and auto-retry on DB errors.

        Features:
        - Smart Router: Bypasses LLM for simple queries (use static SQL)
        - Generates trace_id for request tracking
        - Tracks granular timing (LLM, SQL, Total)
        - Auto-retries on database execution errors with error context
        - Returns structured response matching API format

        Execution Flow:
        1. Smart Router checks if query is simple
        2. If simple → use static SQL (fast path, no LLM cost)
        3. If complex → use LLM SQL generation (flexible path)
        4. Fallback chain: LLM SQL → Static SQL → Error (NO API fallback)

        Returns:
            {
                'status': 'success' | 'error',
                'question': str,
                'sql': str,
                'results': List[Dict],
                'row_count': int,
                'timing': {...},
                'trace_id': str,
                'timestamp': str
            }
        """
        t0_total = time.time()
        trace_id = str(uuid.uuid4())
        logger.info(f"[Trace {trace_id}] Received: '{user_question}'")

        sql = None
        llm_runtime_ms = 0.0
        timing_breakdown = {}
        retry_attempted = False
        use_static_query = False  # FIX: Restore initialization

        # Extract project IDs and aggregate flag upfront
        snyk_ids = project_mapping.get('snyk_project_ids', []) or [] if project_mapping else []
        is_aggregate = project_mapping.get('is_aggregate', False) if project_mapping else False

        # ============================================
        # SMART ROUTING (Corrected Order - Match SonarQube/Jira)
        # Order: Aggregate → Count (len >= 2) → Simple → Complex/LLM
        # ============================================

        # PATH 1: Aggregate (no projects) → LLM with 3 retries, NO fallback
        if is_aggregate or not snyk_ids:
            logger.info(f"[Trace {trace_id}] [LLM PATH] Aggregate/ranking query")
            # Will execute LLM path below (use_static_query remains False)

        # PATH 2: Multi-project (2+) → Static multi (bypass LLM)
        # FIX: Check project_configs count, not snyk_ids count (1 project can have many IDs)
        project_configs = project_mapping.get('project_configs', [])
        if len(project_configs) >= 2:
            logger.info(f"[Trace {trace_id}] 🚀 [STATIC MULTI] {len(project_configs)} projects")

            try:
                # Use multi-project function
                if len(project_configs) >= 2:
                    sql = build_static_snyk_multi_query(project_configs)
                    logger.info(f"[Trace {trace_id}] Using build_static_snyk_multi_query() for {len(project_configs)} projects")
                else:
                    sql = build_static_snyk_query(snyk_ids)
                    logger.info(f"[Trace {trace_id}] Using build_static_snyk_query() for {len(snyk_ids)} IDs")

                use_static_query = True  # FIX: Set flag to skip LLM path
                timing_breakdown = {'static_query': True, 'llm_skipped': True, 'multi_project': True}

            except Exception as multi_err:
                logger.warning(f"[Trace {trace_id}] ⚠️ Multi-project static build failed: {multi_err}. Falling to LLM.")
                sql = None

        # PATH 3: Single-project simple → Static single
        elif is_simple_query(user_question) and project_mapping:
            logger.info(f"[Trace {trace_id}] 🚀 SMART ROUTER: Simple query detected, using static SQL")

            try:
                # Extract project IDs from mapping
                # Server passes pre-resolved IDs as 'snyk_project_ids' list
                # Format: ['organization:xxx:project:yyy', 'organization:xxx:project:zzz']
                snyk_ids = project_mapping.get('snyk_project_ids', []) or []

                # Fallback: Parse raw 'snyk' key if 'snyk_project_ids' not present
                # (for backwards compatibility or direct calls with raw mapping)
                if not snyk_ids:
                    snyk_config = project_mapping.get('snyk', []) or []
                    for snyk_entry in snyk_config:
                        if isinstance(snyk_entry, dict):
                            org_id = snyk_entry.get('orgID', '')
                            project_ids_str = snyk_entry.get('projectID', '')
                            if org_id and project_ids_str:
                                # BUG FIX: Handle multiple separators (comma, semicolon, or both)
                                # Split by both comma and semicolon to handle any separator format
                                import re as _re
                                project_id_list = _re.split(r'[,;]+', project_ids_str)
                                for project_id in project_id_list:
                                    project_id = project_id.strip()
                                    if project_id:
                                        app_identifier = f"organization:{org_id}:project:{project_id}"
                                        snyk_ids.append(app_identifier)

                # GAP FIX: Validate app identifiers have correct format
                # Format: organization:{uuid}:project:{uuid}
                valid_snyk_ids = []
                for snyk_id in snyk_ids:
                    if snyk_id and ':' in snyk_id:
                        # Basic validation: must have organization and project parts
                        parts = snyk_id.split(':')
                        if len(parts) >= 4 and parts[0] == 'organization' and parts[2] == 'project':
                            valid_snyk_ids.append(snyk_id)
                        else:
                            logger.warning(f"[Trace {trace_id}] ⚠️ Invalid Snyk ID format (skipping): {snyk_id}")
                    else:
                        logger.warning(f"[Trace {trace_id}] ⚠️ Malformed Snyk ID (skipping): {snyk_id}")

                if valid_snyk_ids:
                    # Build static SQL
                    sql = build_static_snyk_query(valid_snyk_ids)
                    use_static_query = True  # ✅ FIX: Set flag to skip LLM path!
                    timing_breakdown = {'static_query': True, 'llm_skipped': True}
                    logger.info(f"[Trace {trace_id}] Static SQL built with {len(valid_snyk_ids)} valid Snyk IDs")
                    if len(valid_snyk_ids) < len(snyk_ids):
                        logger.warning(f"[Trace {trace_id}] ⚠️ {len(snyk_ids) - len(valid_snyk_ids)} invalid IDs filtered out")
                else:
                    logger.info(f"[Trace {trace_id}] No valid Snyk IDs, falling to LLM path")
                    sql = None

            except Exception as static_err:
                logger.warning(f"[Trace {trace_id}] ⚠️ Static build failed: {static_err}. Falling to LLM.")
                sql = None

        # PATH 4: Single-project complex OR aggregate → LLM with fallback
        else:
            logger.info(f"[Trace {trace_id}] [LLM PATH] Complex query or aggregate")
            # Will execute LLM path below (sql remains None)

        # ============================================
        # LLM Path: Generate SQL if not using static query
        # ============================================
        try:
            if not use_static_query or sql is None:
                # Step 1: LLM SQL Generation
                # Conditional retries: 3 for aggregate (no snyk_ids), 1 for project-specific
                max_retries = 1 if snyk_ids else 3
                sql, explanation, llm_runtime_ms, timing_breakdown = self.llm_generator.generate_sql_with_retry(
                    user_question,
                    max_retries=max_retries,  # FIX: Conditional (was hardcoded 1)
                    project_mapping=project_mapping
                )

            # Replace comparison placeholders with actual IDs (handles large projects like SFDC with 98 IDs)
            if project_mapping and project_mapping.get('is_comparison'):
                project_a = project_mapping.get('project_a', {})
                project_b = project_mapping.get('project_b', {})

                def build_in_clause(ids):
                    """Build SQL IN clause values from list of IDs."""
                    return ", ".join([f"'{pid.lower()}'" for pid in ids]) if ids else "''"

                project_a_ids = project_a.get('ids', [])
                project_b_ids = project_b.get('ids', [])
                all_ids = project_a_ids + project_b_ids

                sql = sql.replace('<<PROJECT_A_IDS>>', build_in_clause(project_a_ids))
                sql = sql.replace('<<PROJECT_B_IDS>>', build_in_clause(project_b_ids))
                sql = sql.replace('<<ALL_PROJECT_IDS>>', build_in_clause(all_ids))

                logger.info(f"[Trace {trace_id}] Injected comparison IDs: A={len(project_a_ids)}, B={len(project_b_ids)}")

            if use_static_query:
                logger.info(f"[Trace {trace_id}] 🚀 Using STATIC SQL (LLM bypassed)")
            else:
                logger.info(f"[Trace {trace_id}] SQL generated via LLM | LLM: {llm_runtime_ms:.2f}ms")
            logger.debug(f"[Trace {trace_id}] SQL:\n{sql}")

            # Step 2: SQL Execution
            results, sql_runtime_ms = self.db_client.execute_query(
                sql,
                timeout_seconds=self.sql_validator.get_timeout_seconds()
            )

            total_runtime_ms = (time.time() - t0_total) * 1000

            logger.info(
                f"[Trace {trace_id}] Complete | "
                f"LLM: {llm_runtime_ms:.2f}ms | SQL: {sql_runtime_ms:.2f}ms | "
                f"Total: {total_runtime_ms:.2f}ms | Rows: {len(results)}"
            )

            # Determine execution path for logging/debugging
            if use_static_query:
                if timing_breakdown.get('multi_project'):
                    execution_path = 'static_multi_project'
                else:
                    execution_path = 'static_query'
            else:
                execution_path = 'llm_query'

            return {
                'status': 'success',
                'question': user_question,
                'sql': sql,
                'results': results,
                'row_count': len(results),
                'timing': {
                    'llm_runtime_ms': round(llm_runtime_ms, 2),
                    'sql_runtime_ms': round(sql_runtime_ms, 2),
                    'total_runtime_ms': round(total_runtime_ms, 2),
                    'breakdown': timing_breakdown
                },
                'trace_id': trace_id,
                'timestamp': time.strftime('%Y-%m-%d %H:%M:%S'),
                'execution_path': execution_path
            }

        except Exception as e:
            error_str = str(e)

            # Auto-retry for database execution errors (only if SQL was generated successfully)
            if sql is not None and not retry_attempted:
                logger.warning(f"[Trace {trace_id}] ⚠️ Database error detected. Attempting auto-retry...")
                retry_attempted = True

                try:
                    # Build error hint based on error type
                    error_hint = self._get_error_hint(error_str)

                    # Create enhanced validation errors with fix hints
                    enhanced_validation_errors = [{
                        'attempt': 1,
                        'error': f"Database execution failed: {error_str}.{error_hint}"
                    }]

                    # Get fresh examples
                    examples = self.example_selector.select_top_examples(user_question, top_n=5)

                    # Build prompt with error context
                    prompts = self.llm_generator._build_prompt(
                        user_question,
                        examples,
                        validation_errors=enhanced_validation_errors,
                        project_mapping=project_mapping
                    )

                    # Generate new SQL with enhanced prompt
                    logger.info(f"[Trace {trace_id}] 🔄 Retrying SQL generation with error context...")
                    t_retry_start = time.time()
                    sql = self.llm_generator._call_llm(prompts)

                    # Clean up markdown
                    sql = re.sub(r'^```sql\s*\n', '', sql, flags=re.MULTILINE)
                    sql = re.sub(r'\n```\s*$', '', sql, flags=re.MULTILINE)
                    sql = sql.strip()

                    # Validate the new SQL
                    is_valid, error_msg = self.sql_validator.validate(sql)
                    if is_valid:
                        sql = self.sql_validator.add_limit_if_missing(sql)

                        # Execute the corrected SQL
                        logger.info(f"[Trace {trace_id}] ✅ Retry SQL validation passed, executing...")
                        logger.info(f"[Trace {trace_id}] Retry SQL:\n{sql}")
                        results, sql_runtime_ms = self.db_client.execute_query(
                            sql,
                            timeout_seconds=self.sql_validator.get_timeout_seconds()
                        )

                        retry_time_ms = (time.time() - t_retry_start) * 1000
                        llm_runtime_ms += retry_time_ms
                        total_runtime_ms = (time.time() - t0_total) * 1000

                        logger.info(
                            f"[Trace {trace_id}] ✅ RETRY SUCCESSFUL | "
                            f"Retry: {retry_time_ms:.2f}ms | Total LLM: {llm_runtime_ms:.2f}ms | "
                            f"SQL: {sql_runtime_ms:.2f}ms | Total: {total_runtime_ms:.2f}ms | "
                            f"Rows: {len(results)}"
                        )

                        return {
                            'status': 'success',
                            'question': user_question,
                            'sql': sql,
                            'results': results,
                            'row_count': len(results),
                            'timing': {
                                'llm_runtime_ms': round(llm_runtime_ms, 2),
                                'sql_runtime_ms': round(sql_runtime_ms, 2),
                                'total_runtime_ms': round(total_runtime_ms, 2),
                                'breakdown': timing_breakdown
                            },
                            'trace_id': trace_id,
                            'timestamp': time.strftime('%Y-%m-%d %H:%M:%S'),
                            'retry': True
                        }
                    else:
                        logger.error(f"[Trace {trace_id}] ❌ Retry SQL validation failed: {error_msg}")

                except Exception as retry_error:
                    logger.error(f"[Trace {trace_id}] ❌ Retry attempt failed: {retry_error}")

            # FIX: LLM failed → Try static fallback if we have project IDs
            snyk_ids = project_mapping.get('snyk_project_ids', []) if project_mapping else []
            if snyk_ids:
                logger.warning(f"[Trace {trace_id}] ⚠️ LLM failed, attempting static fallback for {len(snyk_ids)} projects")
                try:
                    sql = build_static_snyk_query(snyk_ids, 'default')
                    results, sql_runtime_ms = self.db_client.execute_query(sql, timeout_seconds=30)
                    total_runtime_ms = (time.time() - t0_total) * 1000

                    logger.info(f"[Trace {trace_id}] ✅ STATIC FALLBACK SUCCEEDED | Rows: {len(results)}")

                    return {
                        'status': 'success',
                        'question': user_question,
                        'sql': sql,
                        'results': results,
                        'row_count': len(results),
                        'timing': {
                            'llm_runtime_ms': round(llm_runtime_ms, 2),
                            'sql_runtime_ms': round(sql_runtime_ms, 2),
                            'total_runtime_ms': round(total_runtime_ms, 2),
                            'breakdown': {'static_fallback': True, 'llm_failed': True}
                        },
                        'trace_id': trace_id,
                        'timestamp': time.strftime('%Y-%m-%d %H:%M:%S'),
                        'fallback_used': 'static_after_llm_failure',
                        'original_error': str(e)[:200]
                    }
                except Exception as fallback_error:
                    logger.error(f"[Trace {trace_id}] ❌ Static fallback also failed: {fallback_error}")
                    # Fall through to error return below

            # Calculate total runtime even for errors
            total_runtime_ms = (time.time() - t0_total) * 1000
            logger.error(f"[Trace {trace_id}] ❌ Error: {e} | Total runtime: {total_runtime_ms:.2f}ms")

            return {
                'status': 'error',
                'question': user_question,
                'sql': sql,
                'results': [],
                'row_count': 0,
                'timing': {
                    'llm_runtime_ms': round(llm_runtime_ms, 2),
                    'sql_runtime_ms': 0.0,
                    'total_runtime_ms': round(total_runtime_ms, 2),
                    'breakdown': timing_breakdown
                },
                'trace_id': trace_id,
                'timestamp': time.strftime('%Y-%m-%d %H:%M:%S'),
                'error': str(e)
            }

    def _get_error_hint(self, error_str: str) -> str:
        """
        Generate specific fix hints based on common database error patterns.

        Args:
            error_str: Error message from database

        Returns:
            Helpful hint string for LLM retry
        """
        error_hints = {
            ("unterminated quoted string", "LIMIT"): (
                " FIX: LIMIT clause is inside a string literal. Place LIMIT at the very end "
                "of the query after ORDER BY, not inside IN() clauses or WHERE conditions."
            ),
            ("syntax error at or near", "LIMIT"): (
                " FIX: LIMIT clause is misplaced. LIMIT must be at the end of the query "
                "after all SELECT, FROM, WHERE, GROUP BY, and ORDER BY clauses."
            ),
            ("LIMIT", "UNION"): (
                " FIX: LIMIT cannot appear before UNION. Correct pattern: "
                "SELECT ... UNION ALL SELECT ... LIMIT 1000;"
            ),
            ("window functions are not allowed in WHERE",): (
                " FIX: Use HAVING clause for aggregate filters, NOT WHERE. "
                "Window functions (OVER) cannot be in WHERE."
            ),
            ("column", "does not exist"): (
                " FIX: Cannot use SELECT column aliases in WHERE clause. "
                "Either use a subquery/CTE, or repeat the expression in WHERE."
            ),
            ("aggregate functions are not allowed in WHERE",): (
                " FIX: Use HAVING clause for aggregate function filters "
                "(AVG, MAX, MIN, COUNT), NOT WHERE."
            ),
            ("set-returning function", "aggregate"): (
                " FIX: Cannot use unnest() inside STRING_AGG(). Use a subquery or CTE. "
                "WRONG: STRING_AGG(DISTINCT unnest(cve_ids), ', '). "
                "CORRECT: Use lateral join or subquery: "
                "SELECT STRING_AGG(DISTINCT cve_id, ', ') FROM (SELECT DISTINCT unnest(cve_ids) AS cve_id FROM ...) sub;"
            ),
        }

        error_upper = error_str.upper()

        for patterns, hint in error_hints.items():
            if all(p.upper() in error_upper for p in patterns):
                return hint

        return " FIX: Review the SQL execution order and ensure all column references are valid."

    def query(
        self,
        user_question: str,
        return_sql: bool = False,
        project_mapping: Optional[Dict] = None
    ) -> Dict:
        """
        Main query method with 3-tier fallback.

        Returns:
            {
                'status': 'success' | 'error',
                'execution_path': 'llm' | 'keyword_fallback' | 'legacy_fallback',
                'results': [<rows>],
                'row_count': int,
                'explanation': str
            }
        """
        logger.info(f"🔵 New query: {user_question}")

        # Tier 1: Try LLM SQL generation
        try:
            sql, explanation, _, _ = self.llm_generator.generate_sql_with_retry(
                user_question,
                max_retries=3,
                project_mapping=project_mapping
            )

            results, _ = self.db_client.execute_query(
                sql,
                timeout_seconds=self.sql_validator.get_timeout_seconds()
            )

            response = {
                'status': 'success',
                'execution_path': 'llm',
                'results': results,
                'row_count': len(results),
                'explanation': explanation
            }

            if return_sql:
                response['sql'] = sql

            logger.info("✅ SUCCESS via LLM path")
            return response

        except SQLGenerationError as e:
            logger.warning(f"⚠️ LLM generation failed: {e}")
        except Exception as e:
            logger.warning(f"⚠️ LLM execution failed: {e}")

        # Tier 2: Keyword-matched pre-built query
        try:
            selected = self.example_selector.select_top_examples(user_question, top_n=1)

            if selected and selected[0]['score'] >= 0.75:
                best_match = selected[0]
                sql = best_match['sql']

                logger.info(f"Using pre-built query {best_match['query_id']} (score: {best_match['score']})")

                results, _ = self.db_client.execute_query(
                    sql,
                    timeout_seconds=self.sql_validator.get_timeout_seconds()
                )

                response = {
                    'status': 'success',
                    'execution_path': 'keyword_fallback',
                    'results': results,
                    'row_count': len(results),
                    'explanation': f"Using pre-built query: {best_match['description']}"
                }

                if return_sql:
                    response['sql'] = sql

                logger.info("✅ SUCCESS via keyword fallback")
                return response

        except Exception as e:
            logger.warning(f"⚠️ Keyword fallback failed: {e}")

        # Tier 3: Legacy hardcoded query
        try:
            sql = self.query_library['queries'].get('LEGACY', {}).get('sql')
            if sql:
                logger.info("Using LEGACY hardcoded query")

                results, _ = self.db_client.execute_query(
                    sql,
                    timeout_seconds=self.sql_validator.get_timeout_seconds()
                )

                response = {
                    'status': 'success',
                    'execution_path': 'legacy_fallback',
                    'results': results,
                    'row_count': len(results),
                    'explanation': 'Using legacy hardcoded query'
                }

                if return_sql:
                    response['sql'] = sql

                logger.info("✅ SUCCESS via legacy fallback")
                return response

        except Exception as e:
            logger.error(f"❌ All execution tiers failed: {e}")

        return {
            'status': 'error',
            'execution_path': 'none',
            'error': 'All execution strategies failed',
            'results': [],
            'row_count': 0,
            'explanation': 'All execution strategies failed'
        }


# ============================================================================
# CLI Interface
# ============================================================================

if __name__ == '__main__':
    import sys

    provider = os.getenv('LLM_PROVIDER', 'gemini').lower()

    if provider == 'openai' and not os.getenv('OPENAI_API_KEY'):
        print("❌ Error: OPENAI_API_KEY environment variable not set")
        sys.exit(1)

    print(f"🚀 Initializing Snyk SQL Agent v2 with {provider.upper()}...")
    agent = SnykSQLAgent(provider=provider)

    if len(sys.argv) == 1:
        print("\n✅ Agent ready! Enter questions (or 'quit' to exit)\n")
        while True:
            question = input("❓ Question: ").strip()
            if question.lower() in ['quit', 'exit', 'q']:
                break
            if not question:
                continue

            result = agent.query(question, return_sql=True)

            print(f"\n📊 Status: {result['status']}")
            print(f"🔀 Path: {result['execution_path']}")
            print(f"📝 Explanation: {result['explanation']}")
            if 'sql' in result:
                print(f"\n💻 SQL:\n{result['sql']}\n")
            print(f"📈 Rows: {result['row_count']}")
            if result['results']:
                print(f"\n🔍 First 5 results:")
                for i, row in enumerate(result['results'][:5], 1):
                    print(f"{i}. {dict(row)}")
            print("\n" + "="*80 + "\n")
    else:
        question = ' '.join(sys.argv[1:])
        result = agent.query(question, return_sql=True)
        print(json.dumps(result, indent=2, default=str))
