"""
SonarQube SQL Agent - Natural Language to SQL with TF-IDF Caching

Provides intelligent SQL generation for SonarQube code quality metrics:
- Smart router for static vs LLM path decision
- TF-IDF cache with 70%+ hit rate for common queries
- LLM SQL generation for complex queries (Gemini 2.5 Flash)
- Fallback chain: Static -> LLM -> Static fallback -> Error

Follows the proven Snyk SQL Agent architecture.
"""

import json
import logging
import os
import time
import uuid
from typing import Dict, List, Optional, Any, Tuple
from pathlib import Path

from api.base_sql_agent.database import DatabaseClient
from api.base_sql_agent.example_selector import BaseExampleSelector
from api.base_sql_agent.llm_generator import BaseLLMSQLGenerator
from api.base_sql_agent.validator import BaseSQLValidator
from api.base_sql_agent.exceptions import (
    SQLGenerationError,
    SQLValidationError,
    SQLExecutionError,
    SQLAgentError
)

from configs.sonar_config import (
    is_simple_query,
    is_simple_multi_project_query,  # NEW: Multi-project detection
    build_static_sonar_query,
    build_static_sonar_multi_query,  # NEW: Multi-project SQL builder
    extract_sonar_project_keys,
    detect_mode_from_query,
    STATIC_QUERIES,
    CATEGORY_KEYWORDS,
    RATING_KEYWORDS,
    KNOWN_APP_NAMES,
    SEVERITY_KEYWORDS,
)

logger = logging.getLogger(__name__)


# =============================================================================
# FIX C3: SQL LIKE WILDCARD ESCAPING - Prevent wildcard injection attacks
# =============================================================================

def escape_like_wildcards(value: str) -> str:
    """
    Escape SQL LIKE wildcard characters and single quotes for safe pattern matching.

    Without this, user input containing % or _ could match more rows than intended.
    For example, a project key "test_app" would match "test_app", "testXapp", etc.
    if _ is not escaped.

    Args:
        value: The string to escape

    Returns:
        Escaped string safe for use in LIKE patterns

    Example:
        escape_like_wildcards("test_app%") -> "test\\_app\\%"
    """
    if not value:
        return value
    # Escape backslash first (so we don't double-escape later escapes)
    escaped = value.replace('\\', '\\\\')
    # Escape LIKE wildcards
    escaped = escaped.replace('%', '\\%')
    escaped = escaped.replace('_', '\\_')
    # Escape single quotes for SQL string literals
    escaped = escaped.replace("'", "''")
    return escaped


# =============================================================================
# SONAR SQL VALIDATOR - SonarQube-specific validation
# =============================================================================

class SonarSQLValidator(BaseSQLValidator):
    """
    SQL Validator for SonarQube code quality queries.

    Implements required abstract methods from BaseSQLValidator:
    - valid_tables: code_quality_metrics
    - required_source_filter: SONARQUBE
    """

    @property
    def valid_tables(self) -> List[str]:
        """Valid tables for SonarQube queries."""
        return ['code_quality_metrics']

    @property
    def required_source_filter(self) -> str:
        """Required source filter for SonarQube queries."""
        return 'SONARQUBE'

    def _validate_service_specific(self, sql: str, sql_upper: str) -> Tuple[bool, Optional[str]]:
        """
        SonarQube-specific validation.

        Validates:
        - Proper metric_type column usage
        - Valid metric type values
        """
        # List of valid SonarQube metric types
        VALID_METRIC_TYPES = [
            'bugs', 'code_smells', 'vulnerabilities', 'ncloc',
            'reliability_rating', 'security_rating', 'sqale_rating',
            'coverage', 'lines_to_cover', 'uncovered_lines',
            'duplicated_blocks', 'duplicated_lines', 'duplicated_lines_density',
            'sqale_index'
        ]

        # Check for invalid metric type references in string literals
        # This is a soft check - we don't fail, just log
        import re
        metric_patterns = re.findall(r"metric_type\s*=\s*'([^']+)'", sql, re.IGNORECASE)
        for metric in metric_patterns:
            if metric.lower() not in VALID_METRIC_TYPES:
                logger.warning(f"Unknown metric type in query: {metric}")

        return True, None


# =============================================================================
# SONAR EXAMPLE SELECTOR - TF-IDF with SonarQube-specific enhancements
# =============================================================================

class SonarExampleSelector(BaseExampleSelector):
    """
    TF-IDF Example Selector for SonarQube queries.

    Extends BaseExampleSelector with:
    - Known app names for fuzzy matching (from project_mapping.json)
    - Smart pre-filter with 4-step hierarchy
    - Mode detection for query categorization
    - Rating keyword detection (A-E grades)
    """

    def __init__(
        self,
        query_library: Dict,
        similarity_threshold: float = 0.75,
        max_examples: int = 3
    ):
        """
        Initialize SonarQube example selector.

        Args:
            query_library: Pre-loaded sonar_query_library dict (loaded by SonarSQLAgent)
            similarity_threshold: Minimum similarity for cache hit
            max_examples: Maximum examples to return for LLM context
        """
        # Transform to BaseExampleSelector format (queries keyed by Q-number at top level)
        queries_dict = {k: v for k, v in query_library.items()
                        if k.startswith('Q') and isinstance(v, dict)}
        formatted_library = {'queries': queries_dict}

        # mapping_path for ID injection
        base_dir = Path(__file__).parent.parent
        mapping_path = str(base_dir / "data" / "project_mapping.json")

        super().__init__(
            query_library=formatted_library,
            mapping_path=mapping_path
        )

        self.similarity_threshold = similarity_threshold
        self.max_examples = max_examples
        self._mode_cache: Dict[str, str] = {}

    @property
    def known_app_names(self) -> Dict[str, List[str]]:
        """
        Return known app names for fuzzy matching.

        Loaded from project_mapping.json via sonar_config.py.
        Format: {canonical_name: [synonyms]}
        """
        return KNOWN_APP_NAMES

    @property
    def category_keywords(self) -> Dict[str, List[str]]:
        """Return category keywords for query classification."""
        return CATEGORY_KEYWORDS

    def extract_app_names(self, user_question: str) -> List[str]:
        """
        Extract app/project names from user question.

        Searches for known app names and their synonyms.

        Args:
            user_question: User's query

        Returns:
            List of matched canonical app names
        """
        user_lower = user_question.lower()
        matched_apps = []

        for canonical_name, synonyms in self.known_app_names.items():
            for synonym in synonyms:
                if synonym.lower() in user_lower:
                    matched_apps.append(canonical_name)
                    break  # Found match, no need to check other synonyms

        return list(set(matched_apps))

    def detect_category(self, user_question: str) -> Optional[str]:
        """
        Detect query category from keywords.

        Args:
            user_question: User's query

        Returns:
            Category name or None
        """
        user_lower = user_question.lower()

        for category, keywords in self.category_keywords.items():
            for kw in keywords:
                if kw.lower() in user_lower:
                    return category

        return None

    def extract_rating_levels(self, user_question: str) -> List[str]:
        """
        Extract rating levels (grades) from user question.

        Rating Levels:
        - A (excellent, good, green)
        - B, C (moderate, okay)
        - D, E (poor, bad, red)
        """
        user_lower = user_question.lower()
        matched_ratings = []

        for rating_level, keywords in RATING_KEYWORDS.items():
            for keyword in keywords:
                if keyword.lower() in user_lower:
                    matched_ratings.append(rating_level)
                    break

        return list(set(matched_ratings))

    def extract_severity_levels(self, user_question: str) -> List[str]:
        """
        Extract severity levels from user question (for SonarQube issue severity).

        Severity Levels:
        - critical
        - high
        - medium
        - low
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
        Enhanced smart pre-filter with 5-step hierarchy.

        Filters query library to reduce TF-IDF search space.

        Priority:
        1. App name extraction (50x reduction) → "CPTK" → only CPTK queries
        2. Category detection (10x reduction) → "bugs" → BUGS_ANALYSIS queries
        3. Severity detection (10x reduction) → "critical" → BUGS/VULNERABILITIES queries
        4. Mode detection (5x reduction) → "coverage" → ratings mode
        5. Keyword matching fallback (5x reduction) → TF-IDF on remaining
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

        # Step 3: Severity level detection (SonarQube-specific)
        severity_levels = self.extract_severity_levels(user_question)
        if severity_levels:
            filtered = self._filter_by_severity(severity_levels)
            if filtered:
                self.cache_stats['keyword_matched'] += 1
                self._record_reduction(len(filtered))
                logger.info(f"[SMART PRE-FILTER] Step 3 (SEVERITY): {len(self.queries)} → {len(filtered)} queries, levels={severity_levels}")
                return filtered

        # Step 4: Mode detection
        mode = detect_mode_from_query(user_question)
        if mode and mode != 'default':
            filtered = self._filter_by_mode(mode)
            if filtered:
                self.cache_stats['keyword_matched'] += 1
                self._record_reduction(len(filtered))
                logger.info(f"[SMART PRE-FILTER] Step 4 (MODE): {len(self.queries)} → {len(filtered)} queries")
                return filtered

        # Step 5: Keyword matching fallback
        user_words = self._extract_words_from_question(user_question)
        if user_words:
            filtered = self._filter_by_keywords(user_words)
            if filtered and len(filtered) >= 5:
                self.cache_stats['keyword_matched'] += 1
                self._record_reduction(len(filtered))
                logger.info(f"[SMART PRE-FILTER] Step 5 (KEYWORDS): {len(self.queries)} → {len(filtered)} queries")
                return filtered

        # Fallback - return all queries
        self.cache_stats['no_keyword_match'] += 1
        logger.warning(f"[SMART PRE-FILTER] No filtering applied - searching all {len(self.queries)} queries")
        return list(self.queries.keys())

    def _filter_by_app_names(self, app_names: List[str]) -> List[str]:
        """Filter queries that match given app names via project_key field."""
        filtered = []
        app_names_lower = [n.lower() for n in app_names]

        for query_id, query_data in self.queries.items():
            project_key = (query_data.get('project_key') or '').lower()
            # Check if any app name matches project_key
            if any(app_name in project_key for app_name in app_names_lower):
                filtered.append(query_id)
            # Also check description for app mentions
            elif any(app_name in (query_data.get('description') or '').lower() for app_name in app_names_lower):
                filtered.append(query_id)

        return filtered

    def _filter_by_category(self, category: str) -> List[str]:
        """Filter queries by category."""
        filtered = []
        category_upper = category.upper()

        for query_id, query_data in self.queries.items():
            if query_data.get('category', '').upper() == category_upper:
                filtered.append(query_id)

        return filtered

    def _filter_by_mode(self, mode: str) -> List[str]:
        """Filter queries by mode (issues, ratings, vulnerabilities, default)."""
        filtered = []

        for query_id, query_data in self.queries.items():
            if query_data.get('mode', 'default') == mode:
                filtered.append(query_id)

        return filtered

    def _filter_by_keywords(self, keywords: List[str]) -> List[str]:
        """Filter queries that contain any of the keywords."""
        filtered = []
        keywords_lower = [k.lower() for k in keywords]

        for query_id, query_data in self.queries.items():
            query_keywords = [k.lower() for k in query_data.get('keywords', [])]
            description = (query_data.get('description') or '').lower()

            # Check if any keyword matches
            if any(kw in query_keywords or kw in description for kw in keywords_lower):
                filtered.append(query_id)

        return filtered

    def _filter_by_severity(self, severity_levels: List[str]) -> List[str]:
        """
        Filter queries that contain severity-related keywords.

        SonarQube severity levels map to specific categories:
        - critical, high -> BUGS_ANALYSIS, VULNERABILITIES
        - medium, low -> CODE_SMELLS
        """
        filtered = []
        severity_lower = [s.lower() for s in severity_levels]

        # Map severity to relevant categories
        severity_to_categories = {
            'critical': ['BUGS_ANALYSIS', 'VULNERABILITIES'],
            'high': ['BUGS_ANALYSIS', 'VULNERABILITIES'],
            'medium': ['CODE_SMELLS', 'BUGS_ANALYSIS'],
            'low': ['CODE_SMELLS']
        }

        # Collect all relevant categories
        relevant_categories = set()
        for sev in severity_lower:
            if sev in severity_to_categories:
                relevant_categories.update(severity_to_categories[sev])

        # Filter queries by relevant categories
        for query_id, query_data in self.queries.items():
            query_category = query_data.get('category', '').upper()
            query_keywords = [k.lower() for k in query_data.get('keywords', [])]
            description = (query_data.get('description') or '').lower()

            # Check if category matches
            if query_category in relevant_categories:
                filtered.append(query_id)
            # Also check if severity keywords appear in query keywords/description
            elif any(sev in query_keywords or sev in description for sev in severity_lower):
                filtered.append(query_id)

        return filtered

    def _extract_words_from_question(self, question: str) -> List[str]:
        """Extract significant words from question for keyword matching."""
        # Remove common stop words
        stop_words = {
            'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
            'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would', 'could',
            'should', 'may', 'might', 'can', 'for', 'of', 'in', 'to', 'on', 'at',
            'by', 'from', 'with', 'about', 'and', 'or', 'not', 'but', 'if', 'then',
            'what', 'which', 'who', 'whom', 'this', 'that', 'these', 'those',
            'how', 'many', 'much', 'show', 'me', 'tell', 'give', 'get', 'please'
        }

        # Split and filter
        words = question.lower().split()
        significant = [w for w in words if w not in stop_words and len(w) > 2]

        return significant

    def _record_reduction(self, filtered_count: int) -> None:
        """Record query reduction for statistics."""
        if hasattr(self, 'queries') and self.queries:
            original_count = len(self.queries)
            if original_count > 0:
                reduction_pct = (1 - filtered_count / original_count) * 100
                # Use correct key from base class
                self.cache_stats['search_space_reductions'].append(reduction_pct)

    def select_examples(
        self,
        user_query: str,
        mode: Optional[str] = None,
        top_n: int = 5
    ) -> Tuple[List[Dict], float]:
        """
        Select most similar examples for the user query.

        Uses smart pre-filter (called by base class) to reduce search space before TF-IDF.

        Args:
            user_query: User's natural language question
            mode: Optional mode hint ('issues', 'ratings', etc.)
            top_n: Number of top examples to return

        Returns:
            Tuple of (list of example dicts, best similarity score)
        """
        # Detect mode if not provided
        if mode is None:
            mode = detect_mode_from_query(user_query)

        # Use base class select_top_examples
        # It will call our overridden smart_pre_filter() internally
        examples = self.select_top_examples(
            user_query,
            top_n=top_n,
            use_pre_filter=True  # This calls our smart_pre_filter
        )

        # Calculate best score from returned examples
        best_score = 0.0
        if examples:
            best_score = max(ex.get('similarity_score', 0.0) for ex in examples)

        # Filter examples by mode if applicable
        if mode and mode != 'default' and examples:
            mode_filtered = [
                ex for ex in examples
                if ex.get('mode', 'default') == mode
            ]
            # Only use filtered if we have results
            if mode_filtered:
                examples = mode_filtered

        return examples, best_score

    def inject_project_patterns(self, sql: str, project_keys: List[str]) -> str:
        """
        Inject project patterns for SonarQube LIKE matching.

        Replaces <<PROJECT_PATTERNS>> with LIKE patterns for app_identifier matching.
        SonarQube app_identifier format: instance:{uuid}:project:{project_key}

        Args:
            sql: SQL template with <<PROJECT_PATTERNS>> placeholder
            project_keys: List of project keys to match

        Returns:
            SQL with placeholder replaced by LIKE patterns
        """
        if not project_keys:
            logger.warning("No project keys provided for injection")
            return sql.replace('<<PROJECT_PATTERNS>>', "'%'")

        # Build LIKE pattern array with EXACT suffix match: '%:project:payment-portal', '%:project:aem-corp'
        # FIX: Use EXACT suffix pattern to prevent cross-project matches
        pattern_values = []
        for key in project_keys:
            if key and str(key).lower() not in ('null', 'none', ''):
                # FIX C3: Escape LIKE wildcards (%, _) and single quotes
                # NOTE BUG-1: PostgreSQL LIKE ANY(ARRAY[...]) does NOT support ESCAPE clause.
                # Query library uses LIKE ANY for performance (single scan vs multiple OR conditions).
                # Escaping provides partial protection but is not 100% effective without ESCAPE.
                # TODO: Consider refactoring query library to use OR conditions with ESCAPE.
                escaped_key = escape_like_wildcards(str(key))
                pattern_values.append(f"'%:project:{escaped_key}'")

        if not pattern_values:
            logger.warning("No valid project keys after filtering")
            return sql.replace('<<PROJECT_PATTERNS>>', "'%'")

        patterns_string = ", ".join(pattern_values)
        logger.info(f"Injecting project patterns: {patterns_string}")

        # Replace the placeholder
        injected_sql = sql.replace('<<PROJECT_PATTERNS>>', patterns_string)

        return injected_sql

    def _compute_query_features(self, query: str) -> Dict[str, Any]:
        """
        Extract SonarQube-specific features from query.

        Returns dict with:
        - mode: detected query mode
        - has_rating_keywords: mentions grades (A-E)
        - has_coverage_keywords: mentions coverage/testing
        - has_bug_keywords: mentions bugs/defects
        """
        query_lower = query.lower()

        features = {
            'mode': detect_mode_from_query(query),
            'has_rating_keywords': any(
                kw.lower() in query_lower
                for kw in RATING_KEYWORDS.get('good', []) +
                         RATING_KEYWORDS.get('poor', [])
            ),
            'has_coverage_keywords': 'coverage' in query_lower or 'test' in query_lower,
            'has_bug_keywords': 'bug' in query_lower or 'defect' in query_lower,
            'has_smell_keywords': 'smell' in query_lower or 'debt' in query_lower,
            'has_vuln_keywords': 'vulnerab' in query_lower or 'security' in query_lower,
            'app_names': self.extract_app_names(query),
        }

        return features


# =============================================================================
# SONAR LLM SQL GENERATOR - Gemini/GPT-4 based SQL generation
# =============================================================================

class SonarLLMSQLGenerator(BaseLLMSQLGenerator):
    """
    LLM-based SQL Generator for SonarQube queries.

    Extends BaseLLMSQLGenerator with:
    - SonarQube schema documentation in system prompt
    - Mode-aware prompt construction
    - Project key injection for LIKE patterns
    """

    def __init__(
        self,
        sql_validator,
        example_selector,
        db_client,
        provider: str = "gemini",
        model_name: str = "gemini-2.5-flash",
        **kwargs
    ):
        """
        Initialize SonarQube LLM SQL Generator.

        Args:
            sql_validator: SQL validator instance
            example_selector: Example selector instance for TF-IDF matching
            db_client: Database client for query execution
            provider: LLM provider ('gemini' or 'openai')
            model_name: Model to use for SQL generation
            **kwargs: Additional arguments passed to base class
        """
        super().__init__(
            sql_validator=sql_validator,
            example_selector=example_selector,
            db_client=db_client,
            provider=provider,
            model_name=model_name,
            **kwargs
        )

        self._system_prompt = self._build_system_prompt()

    def _build_system_prompt(self) -> str:
        """Build SonarQube-specific system prompt with schema documentation and pattern library."""
        return """You are an expert SQL generator for SonarQube code quality metrics stored in PostgreSQL.

## DATABASE SCHEMA

**Table**: `public.code_quality_metrics`

| Column | Type | Description |
|--------|------|-------------|
| id | UUID | Primary key |
| source | VARCHAR | Always 'SONARQUBE' |
| source_identifier | VARCHAR | Full metric path (includes metric name) |
| app_identifier | VARCHAR | Project identifier: `instance:{id}:project:{key}` |
| metric_type | VARCHAR | One of 14 metric types (see below) |
| metric_value | DOUBLE | Numeric value of the metric |
| recorded_at | TIMESTAMP | When metric was recorded |

## METRIC TYPES (14 Total)

**COUNTS (integers)**:
- `bugs` - Number of bugs (most common, ~11K rows)
- `code_smells` - Maintainability issues (~11K rows)
- `vulnerabilities` - Code vulnerabilities (SPARSE: only ~110 rows!)
- `ncloc` - Non-comment lines of code (~11K rows)

**RATINGS (1-5 scale → A-E grades)**:
- `reliability_rating` - Based on bugs: 1=A (none), 2=B (minor), 3=C (major), 4=D (critical), 5=E (blocker)
- `security_rating` - Based on vulnerabilities (same scale)
- `sqale_rating` - Maintainability rating (same scale)

**COVERAGE (percentages, 0-100)**:
- `coverage` - Code coverage % (~11K rows)
- `lines_to_cover` - Total coverable lines (~9K rows)
- `uncovered_lines` - Lines not covered (~9K rows)

**DUPLICATION (percentages and counts)**:
- `duplicated_blocks` - Number of dup blocks (~9K rows)
- `duplicated_lines` - Number of dup lines (~9K rows)
- `duplicated_lines_density` - Dup % (~9K rows)

**DEBT**:
- `sqale_index` - Technical debt in MINUTES (~110 rows)

## CRITICAL RULES (11 RULES - MUST FOLLOW)

1. **ALWAYS use WITH latest CTE** to get most recent metrics:
   ```sql
   WITH latest AS (
       SELECT app_identifier, metric_type, metric_value,
           ROW_NUMBER() OVER (PARTITION BY app_identifier, metric_type ORDER BY recorded_at DESC) as rn
       FROM public.code_quality_metrics
       WHERE source = 'SONARQUBE'
   )
   SELECT ... FROM latest WHERE rn = 1
   ```

2. **ALWAYS filter by source**: `WHERE source = 'SONARQUBE'`

3. **Use LIKE for EXACT project matching** (match project key suffix):
   ```sql
   WHERE app_identifier LIKE '%:project:project_key' ESCAPE '\\'
   ```

   **ESCAPE clause MANDATORY**: Always include `ESCAPE '\\'` after LIKE patterns
   - Prevents wildcard injection when project keys contain special characters (%, _, \\)
   - Example: `LIKE '%:project:bookfairs-cptk' ESCAPE '\\'` ✅ Correct
   - Without ESCAPE: Project keys with underscores match incorrectly ❌

4. **ALWAYS include app_identifier** in SELECT for identification

5. **ALWAYS add LIMIT** (default 100, or K for top-K queries)

6. **Rating values are 1-5 numeric** - caller converts to A-E grades

7. **Use MAX(CASE WHEN...)** for pivoting metrics to columns

8. **GROUP BY app_identifier** when aggregating metrics

9. **ORDER BY the relevant metric** (DESC for worst, ASC for best)

10. **NULLS LAST** in ORDER BY to handle missing data

11. **For rankings/top-K**: Do NOT filter by project - query ALL projects

12. **ALWAYS use COALESCE for coverage**: Wrap coverage metric_value with COALESCE(..., 0)
   ```sql
   COALESCE(MAX(CASE WHEN metric_type = 'coverage' THEN metric_value END), 0) as coverage
   ```
   **Why**: Projects without coverage data (no metric_type='coverage' rows) return NULL which displays as "N/A".
   By using COALESCE, NULL becomes 0%, correctly triggering Red status (< 50% threshold).
   **ONLY apply to coverage** - other metrics should remain unchanged.

## QUERY PATTERN LIBRARY (6 PATTERNS)

### PATTERN 1: AGGREGATE (Per-Project Code Quality - NO vulnerabilities)
**Use for**: "How many bugs in CPTK", "Show code quality for CMDM", "code quality status"
**NOTE**: DEFAULT mode queries ONLY code_quality_metrics table. Does NOT include vulnerability data.
For vulnerability data, use mode="vulnerabilities" which queries code_vulnerabilities table.
```sql
WITH latest AS (
    SELECT app_identifier, metric_type, metric_value,
        ROW_NUMBER() OVER (
            PARTITION BY SPLIT_PART(app_identifier, ':project:', 2), metric_type
            ORDER BY recorded_at DESC
        ) as rn
    FROM public.code_quality_metrics
    WHERE source = 'SONARQUBE' AND (app_identifier LIKE '%:project:{project_key}')
)
SELECT app_identifier,
    MAX(CASE WHEN metric_type = 'bugs' THEN metric_value END) as bugs,
    MAX(CASE WHEN metric_type = 'code_smells' THEN metric_value END) as code_smells,
    COALESCE(MAX(CASE WHEN metric_type = 'coverage' THEN metric_value END), 0) as coverage,
    MAX(CASE WHEN metric_type = 'reliability_rating' THEN metric_value END) as reliability_rating,
    MAX(CASE WHEN metric_type = 'security_rating' THEN metric_value END) as security_rating,
    MAX(CASE WHEN metric_type = 'sqale_rating' THEN metric_value END) as maintainability_rating,
    MAX(CASE WHEN metric_type = 'duplicated_lines_density' THEN metric_value END) as duplicated_lines_density,
    MAX(CASE WHEN metric_type = 'ncloc' THEN metric_value END) as ncloc,
    MAX(CASE WHEN metric_type = 'sqale_index' THEN metric_value END) as sqale_index
FROM latest WHERE rn = 1
GROUP BY app_identifier
LIMIT 100;
```

### PATTERN 2: RATINGS FOCUS
**Use for**: "Reliability rating", "Security grade", "Maintainability"
```sql
WITH latest AS (
    SELECT app_identifier, metric_type, metric_value,
        ROW_NUMBER() OVER (
            PARTITION BY SPLIT_PART(app_identifier, ':project:', 2), metric_type
            ORDER BY recorded_at DESC
        ) as rn
    FROM public.code_quality_metrics
    WHERE source = 'SONARQUBE'
      AND metric_type IN ('reliability_rating', 'security_rating', 'sqale_rating', 'coverage', 'duplicated_lines_density')
      AND (app_identifier LIKE '%:project:{project_key}')
)
SELECT app_identifier,
    MAX(CASE WHEN metric_type = 'reliability_rating' THEN metric_value END) as reliability_rating,
    MAX(CASE WHEN metric_type = 'security_rating' THEN metric_value END) as security_rating,
    MAX(CASE WHEN metric_type = 'sqale_rating' THEN metric_value END) as maintainability_rating,
    COALESCE(MAX(CASE WHEN metric_type = 'coverage' THEN metric_value END), 0) as coverage,
    MAX(CASE WHEN metric_type = 'duplicated_lines_density' THEN metric_value END) as duplicated_lines_density
FROM latest WHERE rn = 1
GROUP BY app_identifier
LIMIT 100;
```

### PATTERN 3: TOP-K RANKING (NO project filter)
**Use for**: "Top 10 buggiest", "Worst coverage", "Most code smells"
```sql
WITH latest AS (
    SELECT app_identifier, metric_type, metric_value,
        ROW_NUMBER() OVER (
            PARTITION BY SPLIT_PART(app_identifier, ':project:', 2), metric_type
            ORDER BY recorded_at DESC
        ) as rn
    FROM public.code_quality_metrics
    WHERE source = 'SONARQUBE' AND metric_type = 'bugs'  -- Single metric
)
SELECT app_identifier, metric_value as bugs
FROM latest WHERE rn = 1
ORDER BY metric_value DESC NULLS LAST
LIMIT 10;
```

### PATTERN 4: COVERAGE ANALYSIS
**Use for**: "Test coverage", "Lines covered", "Uncovered code"
```sql
WITH latest AS (
    SELECT app_identifier, metric_type, metric_value,
        ROW_NUMBER() OVER (
            PARTITION BY SPLIT_PART(app_identifier, ':project:', 2), metric_type
            ORDER BY recorded_at DESC
        ) as rn
    FROM public.code_quality_metrics
    WHERE source = 'SONARQUBE'
      AND metric_type IN ('coverage', 'lines_to_cover', 'uncovered_lines', 'ncloc')
      AND (app_identifier LIKE '%:project:{project_key}')
)
SELECT app_identifier,
    COALESCE(MAX(CASE WHEN metric_type = 'coverage' THEN metric_value END), 0) as coverage,
    MAX(CASE WHEN metric_type = 'lines_to_cover' THEN metric_value END) as lines_to_cover,
    MAX(CASE WHEN metric_type = 'uncovered_lines' THEN metric_value END) as uncovered_lines
FROM latest WHERE rn = 1
GROUP BY app_identifier
ORDER BY coverage ASC NULLS LAST
LIMIT 100;
```

### PATTERN 5: TWO-PROJECT COMPARISON
**Use for**: "Compare X vs Y", "X versus Y", "Which is better X or Y"
```sql
WITH latest AS (
    SELECT app_identifier, metric_type, metric_value,
        ROW_NUMBER() OVER (
            PARTITION BY SPLIT_PART(app_identifier, ':project:', 2), metric_type
            ORDER BY recorded_at DESC
        ) as rn
    FROM public.code_quality_metrics
    WHERE source = 'SONARQUBE'
      AND (app_identifier LIKE '%:project:{project_a}' OR app_identifier LIKE '%:project:{project_b}')
)
SELECT
    CASE
        WHEN app_identifier LIKE '%:project:{project_a}' THEN '{PROJECT_A_NAME}'
        WHEN app_identifier LIKE '%:project:{project_b}' THEN '{PROJECT_B_NAME}'
    END as project_name,
    MAX(CASE WHEN metric_type = 'bugs' THEN metric_value END) as bugs,
    MAX(CASE WHEN metric_type = 'code_smells' THEN metric_value END) as code_smells,
    COALESCE(MAX(CASE WHEN metric_type = 'coverage' THEN metric_value END), 0) as coverage,
    MAX(CASE WHEN metric_type = 'reliability_rating' THEN metric_value END) as reliability_rating
FROM latest WHERE rn = 1
GROUP BY project_name
ORDER BY project_name;
```

### PATTERN 6: TIME-SERIES (For time-filtered queries)
**Use for**: "bugs from last 30 days", "coverage trend last 90 days", "recent issues", "monthly", "quarterly"
**Time ranges**: Use INTERVAL with 30, 60, or 90 days (7/14 days may return empty for many projects)
```sql
WITH recent AS (
    SELECT app_identifier, metric_type, metric_value, recorded_at,
        ROW_NUMBER() OVER (
            PARTITION BY SPLIT_PART(app_identifier, ':project:', 2), metric_type
            ORDER BY recorded_at DESC
        ) as rn
    FROM public.code_quality_metrics
    WHERE source = 'SONARQUBE'
      AND recorded_at >= NOW() - INTERVAL '{N} days'
      AND metric_type IN ('bugs', 'code_smells', 'coverage', 'reliability_rating')
      AND (app_identifier LIKE '%:project:{project_key}')
)
SELECT app_identifier,
    MAX(CASE WHEN metric_type = 'bugs' THEN metric_value END) as bugs,
    MAX(CASE WHEN metric_type = 'code_smells' THEN metric_value END) as code_smells,
    MAX(CASE WHEN metric_type = 'coverage' THEN metric_value END) as coverage,
    MAX(CASE WHEN metric_type = 'reliability_rating' THEN metric_value END) as reliability_rating,
    MAX(recorded_at) as last_recorded
FROM recent WHERE rn = 1
GROUP BY app_identifier
ORDER BY bugs DESC NULLS LAST
LIMIT 100;
```

**Time mapping guide**:
- "last 30 days", "past month", "monthly", "this month" → INTERVAL '30 days'
- "last 60 days", "past 2 months", "two months" → INTERVAL '60 days'
- "last 90 days", "quarterly", "last quarter", "past 3 months" → INTERVAL '90 days'
- "recent", "lately", "new" → Default to INTERVAL '30 days'

## IMPORTANT NOTES

1. **DEFAULT mode does NOT include vulnerability data** - For generic "code quality" queries, only query
   code_quality_metrics table (bugs, code_smells, ratings, coverage). Do NOT join with code_vulnerabilities.
   For vulnerability/security data, use mode="vulnerabilities" which queries code_vulnerabilities table.

2. **Vulnerability data is SPARSE** - only ~110 rows. Many projects have NO vulnerability metrics.

3. **Two app_identifier formats exist**:
   - `instance:20251006090803:project:ecomm-edu-ca` (timestamp-based)
   - `instance:81479F51-...:project:com.demo.crm.bf:crm-cptk-proxy` (UUID-based)
   Always use LIKE with EXACT suffix match: `LIKE '%:project:project_key'`

4. **~210 unique projects** in the database across 415 days of data.

5. **Never use = for app_identifier** - always LIKE with EXACT suffix pattern: `'%:project:key'`

6. **Never use duplicate WHERE clauses** - combine conditions with AND:
   - WRONG: `FROM latest WHERE rn = 1 WHERE metric_value IS NOT NULL`
   - CORRECT: `FROM latest WHERE rn = 1 AND metric_value IS NOT NULL`

7. **Deduplication for multiple snapshots**: Use `SPLIT_PART(app_identifier, ':project:', 2)` in PARTITION BY
   to ensure only ONE row per project key (not per UUID snapshot):
   ```sql
   ROW_NUMBER() OVER (
       PARTITION BY SPLIT_PART(app_identifier, ':project:', 2), metric_type
       ORDER BY recorded_at DESC
   ) as rn
   ```

## LARGE PROJECT HANDLING

If >50 project keys provided, use SIMILAR TO or regex pattern instead of multiple LIKEs:
```sql
WHERE app_identifier SIMILAR TO '%(key1|key2|key3)%'
```

## OUTPUT FORMAT

Return ONLY the SQL query. No markdown code blocks. No explanation.
The query must be valid PostgreSQL syntax."""

    def _build_prompt(
        self,
        user_question: str,
        examples: List[Dict],
        validation_errors: Optional[List[Dict]] = None,
        project_mapping: Optional[Dict] = None
    ) -> Tuple[str, str]:
        """
        Build LLM prompts for SQL generation.

        Required by BaseLLMSQLGenerator abstract method.

        Args:
            user_question: Natural language query
            examples: Similar examples from TF-IDF cache
            validation_errors: Any SQL validation errors to address
            project_mapping: Project name mappings (not used directly here)

        Returns:
            Tuple of (system_prompt, user_prompt)
        """
        # Build examples context
        examples_text = ""
        if examples:
            examples_text = "\n\n## Similar Examples:\n"
            for i, ex in enumerate(examples[:3], 1):
                examples_text += f"\nExample {i}:\n"
                examples_text += f"Question: {ex.get('description', ex.get('question', ''))}\n"
                examples_text += f"SQL: {ex.get('sql', '')}\n"

        # Build validation error context if any
        error_text = ""
        if validation_errors:
            error_text = "\n\n## Previous Errors to Fix:\n"
            for err in validation_errors[:3]:
                error_text += f"- {err.get('error', 'Unknown error')}\n"

        # Build user prompt
        user_prompt = f"""Generate a SQL query for the following question.

Question: {user_question}
{examples_text}{error_text}
Return ONLY the SQL query."""

        return self._system_prompt, user_prompt

    def generate_sql(
        self,
        user_query: str,
        examples: List[Dict],
        project_keys: List[str],
        mode: str = "default"
    ) -> str:
        """
        Generate SQL for user query using LLM.

        Args:
            user_query: User's natural language question
            examples: Similar examples from TF-IDF cache
            project_keys: List of SonarQube project keys to filter
            mode: Query mode for context

        Returns:
            Generated SQL query string
        """
        # Build project filter with EXACT suffix match
        # FIX: Use EXACT suffix pattern to prevent cross-project matches
        if project_keys:
            like_conditions = []
            for key in project_keys:
                if key and str(key).lower() not in ('null', 'none', ''):
                    # FIX C3: Escape LIKE wildcards (%, _) and single quotes
                    escaped_key = escape_like_wildcards(key)
                    like_conditions.append(f"app_identifier LIKE '%:project:{escaped_key}'")
            project_filter = " OR ".join(like_conditions) if like_conditions else "1=1"
        else:
            project_filter = "1=1"  # No filter = all projects

        # Build examples context
        examples_text = ""
        if examples:
            examples_text = "\n\n## Similar Examples:\n"
            for i, ex in enumerate(examples[:3], 1):
                examples_text += f"\nExample {i}:\n"
                examples_text += f"Question: {ex.get('description', ex.get('question', ''))}\n"
                examples_text += f"SQL: {ex.get('sql', '')}\n"

        # Build user prompt
        user_prompt = f"""Generate a SQL query for the following question.

Question: {user_query}

Mode: {mode}
Project Filter: {project_filter}
{examples_text}

Replace {{PROJECT_FILTER}} or <<PROJECT_FILTER>> in examples with the actual project filter above.
Return ONLY the SQL query."""

        # Call LLM directly (parent class doesn't have generate_sql method)
        sql = self._call_llm((self._system_prompt, user_prompt))

        # Clean SQL response
        sql = self._clean_sql_response(sql)

        # Post-process: ensure project filter is injected
        sql = sql.replace('<<PROJECT_FILTER>>', f'({project_filter})')
        sql = sql.replace('{PROJECT_FILTER}', f'({project_filter})')
        sql = sql.replace('{{PROJECT_FILTER}}', f'({project_filter})')

        return sql


# =============================================================================
# SONAR SQL AGENT - Main orchestrator
# =============================================================================

class SonarSQLAgent:
    """
    SonarQube SQL Agent with TF-IDF cache and smart routing.

    Flow:
    1. is_simple_query() -> True? Use static SQL (~300ms)
    2. is_simple_query() -> False? Use LLM SQL (30-90s)
    3. LLM fails? Fallback to static SQL
    """

    def __init__(
        self,
        db_config: Optional[Dict] = None,
        llm_provider: str = "gemini",
        query_library_path: Optional[str] = None,
        model_name: Optional[str] = None,
        openai_api_key: Optional[str] = None,
        gemini_api_key: Optional[str] = None,
        gemini_client_email: Optional[str] = None,
        gemini_project_id: Optional[str] = None,
        gemini_location: Optional[str] = None,
        disable_cache: bool = False
    ):
        """
        Initialize SonarQube SQL Agent.

        Args:
            db_config: PostgreSQL connection config
            llm_provider: 'gemini' or 'openai'
            query_library_path: Path to query library JSON
            model_name: LLM model name (e.g., 'gemini-2.5-flash', 'gpt-4')
            openai_api_key: OpenAI API key (if provider='openai')
            gemini_api_key: Gemini service account private key (if provider='gemini')
            gemini_client_email: Gemini service account email (if provider='gemini')
            gemini_project_id: Google Cloud project ID (if provider='gemini')
            gemini_location: Vertex AI location (default: 'us-central1')
            disable_cache: If True, bypass TF-IDF cache and always call LLM
        """
        # Database executor
        self.db_executor = DatabaseClient(db_config)

        # Load query library JSON once here (mirrors Snyk/Datadog pattern)
        if query_library_path is None:
            query_library_path = os.path.abspath(
                os.path.join(os.path.dirname(__file__), '..', 'configs', 'sonar_query_library.json')
            )
        with open(query_library_path, 'r') as f:
            self.query_library = json.load(f)

        # Example selector (TF-IDF cache) — receives pre-loaded dict, no double I/O
        self.example_selector = SonarExampleSelector(
            query_library=self.query_library,
            similarity_threshold=0.75,
            max_examples=3
        )

        # SQL validator (SonarQube-specific)
        self.sql_validator = SonarSQLValidator()

        # Determine model name
        if model_name is None:
            model_name = "gemini-2.5-flash" if llm_provider == "gemini" else "gpt-4"

        # LLM SQL generator (requires validator, selector, and db_client)
        self.llm_generator = SonarLLMSQLGenerator(
            sql_validator=self.sql_validator,
            example_selector=self.example_selector,
            db_client=self.db_executor,
            provider=llm_provider,
            model_name=model_name,
            openai_api_key=openai_api_key,
            gemini_api_key=gemini_api_key,
            gemini_client_email=gemini_client_email,
            gemini_project_id=gemini_project_id,
            gemini_location=gemini_location,
            disable_cache=disable_cache
        )

        logger.debug(f"SonarSQLAgent initialized with provider={llm_provider}")

    def query_agent(
        self,
        user_question: str,
        project_mapping: Optional[Dict] = None,
        mode: str = "default"
    ) -> Dict[str, Any]:
        """
        Execute query with smart routing.

        Args:
            user_question: User's natural language question
            project_mapping: Project mapping for ID resolution
            mode: Query mode ('issues', 'vulnerabilities', 'ratings', 'default')

        Returns:
            Dict with 'status', 'results', 'path_used', 'sql', 'trace_id', 'timing'
        """
        # Generate trace ID for debugging
        trace_id = str(uuid.uuid4())[:8]
        start_total = time.time()

        # NEW: Extract metadata BEFORE cache lookup (for cache validation)
        from configs.sonar_config import extract_metadata_from_question

        # Load full project mapping for metadata extraction
        project_mapping_path = os.path.join(
            os.path.dirname(__file__),
            '..',
            'data',
            'project_mapping.json'
        )
        full_project_mapping = {}
        try:
            if os.path.exists(project_mapping_path):
                with open(project_mapping_path, 'r', encoding='utf-8') as f:
                    full_project_mapping = json.load(f)
        except Exception as e:
            logger.warning(f"Could not load project_mapping.json for metadata extraction: {e}")

        metadata = extract_metadata_from_question(user_question, full_project_mapping)

        logger.info(f"[Trace {trace_id}] [METADATA] Extracted: projects={len(metadata['projects'])}, time_period={metadata['time_period']}")

        # Extract project keys (may be empty for aggregate queries)
        project_keys = extract_sonar_project_keys(project_mapping or {})

        # Check if this is an aggregate query (no project filter needed)
        is_aggregate = project_mapping and project_mapping.get('is_aggregate', False)

        logger.info(f"[Trace {trace_id}] Processing query: {user_question[:50]}... (mode={mode}, keys={len(project_keys)}, aggregate={is_aggregate})")

        # Detect mode if default
        if mode == "default":
            detected_mode = detect_mode_from_query(user_question)
            if detected_mode != "default":
                mode = detected_mode
                logger.info(f"[Trace {trace_id}] Auto-detected mode: {mode}")

        # SMART ROUTING (Copied from Jira - jira_sql_agent.py:560-610)
        # For aggregate queries without project keys, always use LLM path
        if is_aggregate or not project_keys:
            logger.info(f"[Trace {trace_id}] [LLM PATH] Aggregate/ranking query - using LLM")
            try:
                result = self._execute_llm_query(user_question, project_keys, mode, trace_id)
            except Exception as e:
                # Aggregate queries MUST use LLM (no static fallback)
                logger.error(f"❌ LLM failed for aggregate query (no fallback): {e}")
                raise

        # PATH 2: Multi-project comparison (check is_comparison flag, not key count!)
        elif project_mapping and project_mapping.get('is_comparison'):
            logger.info(f"[Trace {trace_id}] 🚀 [PATH 2: STATIC MULTI] Multi-project comparison → static SQL")
            result = self._execute_multi_project_static_query(
                user_question, project_mapping, mode, trace_id
            )

        elif is_simple_query(user_question) and project_keys:
            logger.info(f"[Trace {trace_id}] [STATIC PATH] Simple query detected")
            result = self._execute_static_query(project_keys, mode, user_question, trace_id)
        else:
            logger.info(f"[Trace {trace_id}] [LLM PATH] Complex query - using LLM")
            try:
                result = self._execute_llm_query(user_question, project_keys, mode, trace_id)
            except Exception as e:
                # FIX: LLM failed with project_keys → Try static fallback
                if project_keys:
                    logger.warning(f"⚠️ LLM failed, falling back to static query: {str(e)[:100]}")
                    result = self._execute_static_query(project_keys, mode, user_question, trace_id)
                    result['fallback_used'] = 'static_after_llm_failure'
                else:
                    raise

        # Add trace_id and total timing to result
        total_ms = (time.time() - start_total) * 1000
        result['trace_id'] = trace_id
        if 'timing' not in result:
            result['timing'] = {}
        result['timing']['total_ms'] = round(total_ms, 2)

        # NEW: Attach metadata to result for cache storage and validation
        result['metadata'] = metadata

        logger.info(f"[Trace {trace_id}] Query completed in {total_ms:.0f}ms via {result.get('path_used', 'unknown')} path")
        return result

    def _execute_static_query(
        self,
        project_keys: List[str],
        mode: str,
        user_question: str,
        trace_id: str = ""
    ) -> Dict[str, Any]:
        """
        Execute static SQL query (fast path).

        Args:
            project_keys: List of SonarQube project keys
            mode: Query mode
            user_question: Original question (for logging)
            trace_id: Trace ID for debugging

        Returns:
            Dict with results and timing
        """
        timing = {'build_ms': 0, 'sql_ms': 0}

        try:
            # Build static query
            start_build = time.time()
            sql, used_keys = build_static_sonar_query(project_keys, mode)
            timing['build_ms'] = round((time.time() - start_build) * 1000, 2)

            if not sql:
                return {
                    'status': 'error',
                    'error': 'Failed to build static query - no valid project keys',
                    'results': [],
                    'path_used': 'static',
                    'timing': timing
                }

            logger.debug(f"[Trace {trace_id}] Static SQL: {sql[:200]}...")

            # Execute query (returns tuple: results, runtime_ms)
            start_sql = time.time()
            results, _ = self.db_executor.execute_query(sql)
            timing['sql_ms'] = round((time.time() - start_sql) * 1000, 2)

            logger.info(f"[Trace {trace_id}] Static query: build={timing['build_ms']}ms, sql={timing['sql_ms']}ms, rows={len(results)}")

            return {
                'status': 'success',
                'results': results,
                'path_used': 'static',
                'sql': sql,
                'project_keys_used': used_keys,
                'timing': timing
            }

        except Exception as e:
            logger.error(f"[Trace {trace_id}] Static query execution failed: {e}", exc_info=True)
            return {
                'status': 'error',
                'error': str(e),
                'results': [],
                'path_used': 'static',
                'timing': timing
            }

    def _execute_multi_project_static_query(
        self,
        user_question: str,
        project_mapping: Dict,
        mode: str,
        trace_id: str = ""
    ) -> Dict[str, Any]:
        """
        Execute multi-project comparison using static SQL (fast path).

        Routes comparison queries like "compare CMDM vs SFDC code quality" through
        static SQL (~50-200ms) instead of LLM path (2-4s).

        Args:
            user_question: User's natural language question
            project_mapping: Project mapping with 'project_configs' list
            mode: Query mode ('default', 'issues', 'ratings', etc.)
            trace_id: Trace ID for debugging

        Returns:
            Dict with results and timing breakdown
        """
        timing = {'build_ms': 0, 'sql_ms': 0}

        try:
            project_configs = project_mapping.get('project_configs', [])

            if len(project_configs) < 2:
                logger.warning(f"[Trace {trace_id}] Insufficient project configs ({len(project_configs)}), falling back to LLM")
                project_keys = extract_sonar_project_keys(project_mapping)
                return self._execute_llm_query(user_question, project_keys, mode, trace_id)

            # Build multi-project static SQL
            start_build = time.time()
            sql, project_names = build_static_sonar_multi_query(
                project_configs,
                mode=mode  # Pass mode for automatic template selection
            )
            timing['build_ms'] = round((time.time() - start_build) * 1000, 2)

            logger.info(f"[Trace {trace_id}] Multi-project static SQL built for: {project_names}")
            logger.debug(f"[Trace {trace_id}] Multi-project SQL: {sql[:300]}...")

            # Execute query (returns tuple: results, runtime_ms)
            start_sql = time.time()
            results, _ = self.db_executor.execute_query(sql)
            timing['sql_ms'] = round((time.time() - start_sql) * 1000, 2)

            logger.info(
                f"[Trace {trace_id}] Multi-project static query: "
                f"build={timing['build_ms']}ms, sql={timing['sql_ms']}ms, rows={len(results)}"
            )

            return {
                'status': 'success',
                'results': results,
                'path_used': 'static_multi_project',
                'sql': sql,
                'project_names': project_names,
                'timing': timing
            }

        except ValueError as ve:
            # build_static_sonar_multi_query raises ValueError for invalid configs
            logger.warning(f"[Trace {trace_id}] Multi-project static query validation failed: {ve}. Falling back to LLM.")
            project_keys = extract_sonar_project_keys(project_mapping)
            return self._execute_llm_query(user_question, project_keys, mode, trace_id)

        except Exception as e:
            logger.error(f"[Trace {trace_id}] Multi-project static query failed: {e}. Falling back to LLM.", exc_info=True)
            project_keys = extract_sonar_project_keys(project_mapping)
            return self._execute_llm_query(user_question, project_keys, mode, trace_id)

    def _execute_llm_query(
        self,
        user_question: str,
        project_keys: List[str],
        mode: str,
        trace_id: str = ""
    ) -> Dict[str, Any]:
        """
        Execute LLM-generated SQL query (flexible path) with automatic retry.

        Uses conditional max_retries: 3 for aggregate (no projects), 1 for project-specific.

        Args:
            user_question: User's natural language question
            project_keys: List of SonarQube project keys
            mode: Query mode
            trace_id: Trace ID for debugging

        Returns:
            Dict with results and timing
        """
        # Conditional retries: 3 for aggregate, 1 for project-specific
        max_retries = 1 if project_keys else 3

        return self._execute_llm_query_with_retry(
            user_question=user_question,
            project_keys=project_keys,
            mode=mode,
            max_retries=max_retries,  # FIX: Conditional (was hardcoded 1)
            trace_id=trace_id
        )

    def _validate_llm_response(self, sql: str) -> Tuple[bool, Optional[str]]:
        """
        Validate LLM-generated SQL response.

        Checks for:
        - Valid SQL keywords (SELECT, WITH)
        - Correct table references (code_quality_metrics)
        - Absence of error messages instead of SQL

        Args:
            sql: Raw SQL from LLM

        Returns:
            Tuple of (is_valid, error_message or None)
        """
        if not sql or len(sql.strip()) < 10:
            return False, "LLM returned empty or too short response"

        sql_upper = sql.upper()

        # Check for valid SQL keywords
        if not any(kw in sql_upper for kw in ['SELECT', 'WITH']):
            return False, "Response doesn't contain valid SQL (missing SELECT or WITH)"

        # Check for valid table references
        valid_tables = ['CODE_QUALITY_METRICS', 'PUBLIC.CODE_QUALITY_METRICS']
        if not any(t in sql_upper for t in valid_tables):
            return False, f"Invalid table reference. Must use: code_quality_metrics"

        # Check for error messages in response (LLM sometimes returns apologies)
        error_indicators = ['sorry', 'cannot', "can't", 'unable to', 'i apologize', 'unfortunately']
        sql_lower = sql.lower()
        for indicator in error_indicators:
            if indicator in sql_lower and 'SELECT' not in sql_upper[:50]:
                return False, f"LLM returned error message instead of SQL: contains '{indicator}'"

        # Check for hallucinated/invalid source values
        if "'DATADOG'" in sql_upper or "'SNYK'" in sql_upper:
            return False, "LLM used wrong source filter (DATADOG/SNYK instead of SONARQUBE)"

        return True, None

    def _generate_llm_sql(
        self,
        user_question: str,
        examples: List[Dict],
        project_keys: List[str],
        mode: str
    ) -> str:
        """
        Generate SQL using LLM with validation.

        Args:
            user_question: User's question
            examples: Similar examples from cache
            project_keys: Project keys for filtering
            mode: Query mode

        Returns:
            Generated SQL string

        Raises:
            SQLGenerationError: If LLM response is invalid
        """
        sql = self.llm_generator.generate_sql(
            user_query=user_question,
            examples=examples,
            project_keys=project_keys,
            mode=mode
        )

        # Clean up SQL
        sql = sql.strip()
        if sql.startswith('```'):
            # Remove markdown code blocks
            lines = sql.split('\n')
            sql = '\n'.join(
                line for line in lines
                if not line.startswith('```')
            )
        sql = sql.strip()

        # Validate LLM response
        is_valid, error_msg = self._validate_llm_response(sql)
        if not is_valid:
            logger.warning(f"LLM response validation failed: {error_msg}")
            raise SQLGenerationError(error_msg)

        return sql

    def _inject_project_filter(
        self,
        cached_sql: str,
        project_keys: List[str]
    ) -> str:
        """
        Inject project filter into cached SQL.

        Args:
            cached_sql: SQL template with placeholder
            project_keys: Project keys to inject

        Returns:
            SQL with project filter injected
        """
        # FIX: Use EXACT suffix pattern to prevent cross-project matches
        if not project_keys:
            project_filter = "1=1"
        else:
            like_conditions = []
            for key in project_keys:
                if key and str(key).lower() not in ('null', 'none', ''):
                    # FIX C3: Escape LIKE wildcards (%, _) and single quotes
                    escaped_key = escape_like_wildcards(key)
                    like_conditions.append(f"app_identifier LIKE '%:project:{escaped_key}'")
            project_filter = " OR ".join(like_conditions) if like_conditions else "1=1"

        # Build LIKE pattern array for <<PROJECT_PATTERNS>> (used in LIKE ANY(ARRAY[...]))
        # FIX: Use EXACT suffix pattern to prevent cross-project matches
        if like_conditions:
            # Format: '%:project:key1', '%:project:key2' for use in ARRAY[]
            pattern_values = []
            for key in project_keys:
                if key and str(key).lower() not in ('null', 'none', ''):
                    # FIX C3: Escape LIKE wildcards (%, _) and single quotes
                    escaped_key = escape_like_wildcards(key)
                    pattern_values.append(f"'%:project:{escaped_key}'")
            patterns_string = ", ".join(pattern_values) if pattern_values else "'%'"
        else:
            patterns_string = "'%'"  # Match everything if no keys

        # Replace various placeholder formats
        sql = cached_sql.replace('<<PROJECT_FILTER>>', f'({project_filter})')
        sql = sql.replace('{PROJECT_FILTER}', f'({project_filter})')
        sql = sql.replace('{{PROJECT_FILTER}}', f'({project_filter})')
        sql = sql.replace('{app_identifier_filter}', project_filter)

        # <<PROJECT_PATTERNS>> - used with LIKE ANY(ARRAY[...]) syntax
        sql = sql.replace('<<PROJECT_PATTERNS>>', patterns_string)

        # FIX M3: Verify all placeholders were replaced to catch template errors
        unreplaced_placeholders = [
            '<<PROJECT_FILTER>>', '{PROJECT_FILTER}', '{{PROJECT_FILTER}}',
            '{app_identifier_filter}', '<<PROJECT_PATTERNS>>'
        ]
        for placeholder in unreplaced_placeholders:
            if placeholder in sql:
                logger.warning(
                    f"Placeholder '{placeholder}' was not replaced in SQL. "
                    f"This may indicate a template mismatch or missing project keys."
                )
                # Don't raise error - let the query execute and fail naturally
                # This provides better error context than a generic validation error

        return sql

    def _execute_static_fallback(
        self,
        project_keys: List[str],
        mode: str,
        original_error: str,
        trace_id: str = ""
    ) -> Dict[str, Any]:
        """
        Execute static query as fallback when LLM fails.

        Args:
            project_keys: Project keys
            mode: Query mode
            original_error: Error from failed attempt
            trace_id: Trace ID for debugging

        Returns:
            Dict with results or error
        """
        logger.info(f"[Trace {trace_id}] Attempting static fallback after error: {original_error[:100]}")
        timing = {'fallback_sql_ms': 0}

        try:
            sql, used_keys = build_static_sonar_query(project_keys, mode)

            if not sql:
                return {
                    'status': 'error',
                    'error': f'Static fallback failed - no valid project keys. Original error: {original_error}',
                    'results': [],
                    'path_used': 'static_fallback',
                    'timing': timing
                }

            # Execute query (returns tuple: results, runtime_ms)
            start_sql = time.time()
            results, _ = self.db_executor.execute_query(sql)
            timing['fallback_sql_ms'] = round((time.time() - start_sql) * 1000, 2)

            logger.info(f"[Trace {trace_id}] Static fallback succeeded: sql={timing['fallback_sql_ms']}ms, rows={len(results)}")

            return {
                'status': 'success',
                'results': results,
                'path_used': 'static_fallback',
                'sql': sql,
                'original_error': original_error,
                'timing': timing
            }

        except Exception as e:
            logger.error(f"[Trace {trace_id}] Static fallback also failed: {e}")
            return {
                'status': 'error',
                'error': f'All query paths failed. Static fallback error: {str(e)}. Original error: {original_error}',
                'results': [],
                'path_used': 'static_fallback',
                'timing': timing
            }

    def _get_error_hint(self, error_str: str) -> str:
        """
        Generate fix hints for common SQL errors.

        Provides actionable guidance for LLM to regenerate correct SQL.

        Args:
            error_str: Error message from database execution

        Returns:
            Hint string with fix guidance
        """
        error_lower = error_str.lower()

        # Error pattern -> Fix hint dictionary
        error_hints = {
            ("unterminated quoted string", "limit"):
                "FIX: LIMIT clause is inside a string literal. Ensure LIMIT is outside all quotes.",
            ("syntax error at or near", "limit"):
                "FIX: LIMIT must be at the very end of the query after ORDER BY.",
            ("limit", "union"):
                "FIX: LIMIT cannot appear before UNION. Structure: ... UNION ALL ... LIMIT N",
            ("column", "must appear in the group by"):
                "FIX: All non-aggregated SELECT columns must appear in GROUP BY clause.",
            ("column", "does not exist"):
                "FIX: Check column names. Cannot use SELECT aliases in WHERE clause. Use actual column names.",
            ("aggregate functions are not allowed in where",):
                "FIX: Use HAVING clause for aggregate conditions instead of WHERE.",
            ("window functions are not allowed in where",):
                "FIX: Use subquery or CTE to filter window function results.",
            ("syntax error at or near", "where"):
                "FIX: Check for duplicate WHERE clauses. Use AND to combine conditions in single WHERE.",
            ("division by zero",):
                "FIX: Add NULLIF(divisor, 0) to avoid division by zero.",
            ("invalid input syntax",):
                "FIX: Check data type conversions. Use explicit CAST() where needed.",
            ("relation", "does not exist"):
                "FIX: Table name is incorrect. Use public.code_quality_metrics.",
            ("permission denied",):
                "FIX: Query may be attempting unauthorized operations. Use SELECT only.",
        }

        for patterns, hint in error_hints.items():
            if all(p in error_lower for p in patterns):
                return hint

        # Generic fallback hint
        return "FIX: Review SQL syntax and column references. Ensure proper use of CTEs, WHERE clauses, and aggregations."

    def _execute_llm_query_with_retry(
        self,
        user_question: str,
        project_keys: List[str],
        mode: str,
        max_retries: int = 1,
        trace_id: str = ""
    ) -> Dict[str, Any]:
        """
        Execute LLM-generated SQL query with automatic retry on error.

        Args:
            user_question: User's natural language question
            project_keys: List of SonarQube project keys
            mode: Query mode
            max_retries: Maximum retry attempts
            trace_id: Trace ID for debugging

        Returns:
            Dict with results and timing breakdown
        """
        retry_count = 0
        last_error = None
        timing = {'tfidf_ms': 0, 'llm_ms': 0, 'validation_ms': 0, 'sql_ms': 0}

        while retry_count <= max_retries:
            try:
                # Step 1: Get similar examples from TF-IDF cache
                start_tfidf = time.time()
                examples, best_score = self.example_selector.select_examples(
                    user_question, mode
                )
                timing['tfidf_ms'] = round((time.time() - start_tfidf) * 1000, 2)

                logger.info(f"[Trace {trace_id}] TF-IDF cache: {len(examples)} examples, best_score={best_score:.3f}, time={timing['tfidf_ms']}ms")

                # Step 2: Check for high-confidence cache hit
                # FIX H1: Check `examples` separately to avoid IndexError on empty list
                # The AND chain short-circuits but accessing examples[0] inside the if body
                # still requires examples to be non-empty
                if best_score >= 0.90 and len(examples) > 0 and retry_count == 0:
                    cached_sql = examples[0].get('sql', '')
                    if cached_sql:
                        logger.info(f"[Trace {trace_id}] High-confidence cache hit (score={best_score:.3f})")
                        sql = self._inject_project_filter(cached_sql, project_keys)
                        path_used = 'cache_hit'
                    else:
                        start_llm = time.time()
                        sql = self._generate_llm_sql(user_question, examples, project_keys, mode)
                        timing['llm_ms'] = round((time.time() - start_llm) * 1000, 2)
                        path_used = 'llm'
                else:
                    # Generate new SQL via LLM (possibly with error context)
                    prompt_suffix = ""
                    if retry_count > 0 and last_error:
                        error_hint = self._get_error_hint(last_error)
                        prompt_suffix = f"\n\nPREVIOUS ERROR (MUST FIX): {last_error}\n{error_hint}"
                        logger.info(f"[Trace {trace_id}] Retry {retry_count}: Adding error context to prompt")

                    start_llm = time.time()
                    sql = self._generate_llm_sql(
                        user_question + prompt_suffix, examples, project_keys, mode
                    )
                    timing['llm_ms'] = round((time.time() - start_llm) * 1000, 2)
                    path_used = 'llm_retry' if retry_count > 0 else 'llm'

                # Step 3: Validate SQL
                start_validation = time.time()
                self.sql_validator.validate(sql)
                timing['validation_ms'] = round((time.time() - start_validation) * 1000, 2)

                # Step 4: Execute query (returns tuple: results, runtime_ms)
                start_sql = time.time()
                results, _ = self.db_executor.execute_query(sql)
                timing['sql_ms'] = round((time.time() - start_sql) * 1000, 2)

                logger.info(f"[Trace {trace_id}] LLM query: tfidf={timing['tfidf_ms']}ms, llm={timing['llm_ms']}ms, sql={timing['sql_ms']}ms, rows={len(results)}")

                return {
                    'status': 'success',
                    'results': results,
                    'path_used': path_used,
                    'sql': sql,
                    'cache_score': best_score,
                    'retry_count': retry_count,
                    'timing': timing
                }

            except (SQLValidationError, SQLExecutionError) as e:
                last_error = str(e)
                retry_count += 1
                if retry_count <= max_retries:
                    logger.warning(f"[Trace {trace_id}] SQL error (attempt {retry_count}/{max_retries + 1}): {last_error[:100]}")
                else:
                    logger.warning(f"[Trace {trace_id}] Max retries reached, falling back to static query")
                    result = self._execute_static_fallback(project_keys, mode, last_error, trace_id)
                    result['timing'] = timing
                    return result

            except (SystemExit, KeyboardInterrupt):
                # FIX H2: Re-raise system-level errors that should terminate the process
                # These should never be caught and handled as application errors
                raise

            except Exception as e:
                logger.error(f"[Trace {trace_id}] Unexpected error in LLM query: {e}", exc_info=True)
                result = self._execute_static_fallback(project_keys, mode, str(e), trace_id)
                result['timing'] = timing
                return result

        # Should not reach here, but fallback just in case
        result = self._execute_static_fallback(project_keys, mode, last_error or "Unknown error", trace_id)
        result['timing'] = timing
        return result


# =============================================================================
# FACTORY FUNCTION
# =============================================================================

def create_sonar_sql_agent(
    db_config: Optional[Dict] = None,
    llm_provider: str = "gemini",
    query_library_path: Optional[str] = None
) -> SonarSQLAgent:
    """
    Factory function to create SonarSQLAgent.

    Args:
        db_config: PostgreSQL connection config (uses env vars if not provided)
        llm_provider: 'gemini' or 'openai'
        query_library_path: Path to query library JSON

    Returns:
        Configured SonarSQLAgent instance
    """
    # Use environment variables for DB config if not provided
    if db_config is None:
        db_config = {
            'host': os.getenv('DB_HOST', ''),
            'port': int(os.getenv('DB_PORT', '5432')),
            'database': os.getenv('DB_NAME', 'data-ingestion'),
            'user': os.getenv('DB_USER', 'svc_annot_dev'),
            'password': os.getenv('DB_PASSWORD', '')
        }

    return SonarSQLAgent(
        db_config=db_config,
        llm_provider=llm_provider,
        query_library_path=query_library_path
    )
