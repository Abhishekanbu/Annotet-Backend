#!/usr/bin/env python3
"""
Jira SQL Agent v1.0 - Following Snyk/SonarQube Pattern
=======================================================

Production-ready agent that converts natural language questions
into SQL queries against Jira bug/defect database.

Architecture (matches Snyk/SonarQube):
- Uses base classes for connection pooling, validation, example selection, LLM generation
- Dual-path routing: Static SQL (fast) or LLM SQL (flexible)
- TF-IDF caching with 70%+ hit rate
- Runtime project ID injection
- Automatic API fallback if data is stale (>24 hours)

Usage:
    agent = JiraSQLAgent()
    result = agent.query("Show me critical bugs in CPTK")

    # Disable cache to always use LLM
    agent = JiraSQLAgent(disable_cache=True)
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
from typing import Dict, List, Optional, Tuple
from pathlib import Path

# Import base classes (same as Snyk/SonarQube)
from api.base_sql_agent import (
    BaseExampleSelector,
    BaseLLMSQLGenerator,
    BaseSQLValidator,
    DatabaseClient,
    SQLGenerationError,
    SQLValidationError,
    InvalidIdentifierError,
)

# Import Jira-specific configuration
from configs.jira_config import (
    KNOWN_APP_NAMES,
    CATEGORY_KEYWORDS,
    PRIORITY_KEYWORDS,
    DEFAULT_LLM_PROVIDER,
    LLM_MODEL_DEFAULTS,
    LLM_TEMPERATURE,
    LLM_MAX_TOKENS,
    LLM_TIMEOUT_SECONDS,
    GEMINI_LOCATION,
    MODELS_WITHOUT_TEMPERATURE,
    # Smart Router and Static Queries
    determine_status_color,
    # NEW: Mode detection functions (2-mode consolidation)
    detect_query_mode,
    is_trend_query,
)
from helper_methods import truncate

# Configure logging
logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s - %(name)s - %(levelname)s - %(message)s'
)
logger = logging.getLogger(__name__)


# ============================================================================
# Security Helper Functions
# ============================================================================

def _get_adaptive_detail_limit(project_count: int) -> int:
    """
    Determine per-project detail limit based on number of projects being queried.

    Adaptive strategy balances data completeness vs response size:
    - Few projects (≤3): Show more bugs per project (40 each)
    - Medium projects (4-6): Moderate limit (20 each)
    - Many projects (7+): Conservative limit (15 each)

    Args:
        project_count: Number of projects in the query

    Returns:
        Per-project limit (40, 20, or 15)

    Examples:
        >>> _get_adaptive_detail_limit(2)   # 2 projects
        40  # 80 total rows
        >>> _get_adaptive_detail_limit(5)   # 5 projects
        20  # 100 total rows
        >>> _get_adaptive_detail_limit(10)  # 10 projects
        15  # 150 total rows
    """
    if project_count <= 3:
        return 40
    elif project_count <= 6:
        return 20
    else:
        return 15


def _sanitize_identifier(identifier: str) -> str:
    """
    Sanitize project identifier for safe SQL prompt embedding.

    Defense-in-depth measure to ensure only valid identifiers
    are used in SQL templates.

    Valid formats:
    - tenant:<uuid>:project:<KEY> (database format)
    - <KEY> (simple project key)

    Args:
        identifier: Raw project identifier string

    Returns:
        Sanitized lowercase identifier

    Raises:
        InvalidIdentifierError: If identifier is invalid or potentially malicious

    Example:
        >>> _sanitize_identifier("tenant:2c9c468d-...:project:CDI")
        'tenant:2c9c468d-...:project:cdi'
        >>> _sanitize_identifier("CDI")
        'cdi'
        >>> _sanitize_identifier("DROP TABLE; --")
        InvalidIdentifierError: Invalid identifier format...
    """
    if not identifier or not isinstance(identifier, str):
        raise InvalidIdentifierError(
            f"Invalid identifier: {identifier!r} (must be non-empty string)"
        )

    # Only allow alphanumeric characters, hyphens, colons, and underscores
    # Pattern: tenant:uuid:project:KEY or just KEY
    if not re.match(r'^[a-zA-Z0-9\-:_]+$', identifier):
        logger.warning(f"⚠️ Invalid identifier format rejected: {truncate(identifier)}")
        raise InvalidIdentifierError(
            f"Invalid identifier format: {truncate(identifier)} "
            f"(only alphanumeric, hyphens, colons, underscores allowed)"
        )

    return identifier.lower()


# ============================================================================
# Jira SQL Validator - Extends BaseSQLValidator
# ============================================================================

class JiraSQLValidator(BaseSQLValidator):
    """
    SQL Validator for Jira bug/defect queries.

    Validations:
        - Table: functional_quality_metrics only
        - Source filter: JIRA required
        - Issue type validation
    """

    @property
    def valid_tables(self) -> List[str]:
        return ['functional_quality_metrics']

    @property
    def required_source_filter(self) -> str:
        return 'JIRA'

    def _validate_service_specific(self, sql: str, sql_upper: str) -> Tuple[bool, Optional[str]]:
        """
        Jira-specific validation.

        Validates:
        - Proper issue_type column usage
        - Valid issue type values (Bug, Defect, Bug Sub-task)
        - Valid priority values (blocker, critical, major, high, medium, low)
        - Valid status values (Done, In Progress, etc.)

        Returns:
            Tuple[bool, Optional[str]]: (is_valid, error_message)
        """
        import re

        # List of valid Jira issue types (from JIRA_MODE_CONFIG.py)
        VALID_ISSUE_TYPES = ['bug', 'defect', 'bug sub-task']

        # List of valid Jira priorities (from JIRA_MODE_CONFIG.py)
        VALID_PRIORITIES = ['blocker', 'critical', 'major', 'high', 'medium', 'low']

        # List of valid Jira statuses (common values)
        VALID_STATUSES = ['done', 'in progress', 'to do', 'closed', 'open', 'resolved']

        # Check for invalid issue_type references in string literals
        # Pattern: issue_type = 'value' or issue_type IN ('value1', 'value2')
        issue_type_patterns = re.findall(
            r"issue_type\s*(?:=|IN)\s*(?:\()?'([^']+)'",
            sql,
            re.IGNORECASE
        )

        # Map common LLM case variations to correct DB values
        ISSUE_TYPE_NORMALIZATION = {
            'bug': 'Bug', 'BUG': 'Bug',
            'defect': 'Defect', 'DEFECT': 'Defect',
            'bug sub-task': 'Bug Sub-task', 'BUG SUB-TASK': 'Bug Sub-task',
            'bug sub task': 'Bug Sub-task', 'Bug Sub-Task': 'Bug Sub-task',
        }

        for issue_type in issue_type_patterns:
            if issue_type.lower() not in VALID_ISSUE_TYPES:
                logger.warning(
                    f"⚠️ Unknown issue_type in LLM-generated SQL: '{issue_type}'. "
                    f"Valid values: {VALID_ISSUE_TYPES}"
                )
            # Normalize case to match actual DB values (e.g., 'BUG' → 'Bug')
            if issue_type in ISSUE_TYPE_NORMALIZATION:
                correct = ISSUE_TYPE_NORMALIZATION[issue_type]
                sql = sql.replace(f"'{issue_type}'", f"'{correct}'")
                logger.info(f"🔧 Normalized issue_type: '{issue_type}' → '{correct}'")

        # Check for invalid priority references
        priority_patterns = re.findall(
            r"priority\s*(?:=|IN)\s*(?:\()?'([^']+)'",
            sql,
            re.IGNORECASE
        )
        for priority in priority_patterns:
            if priority.lower() not in VALID_PRIORITIES:
                logger.warning(
                    f"⚠️ Unknown priority in LLM-generated SQL: '{priority}'. "
                    f"Valid values: {VALID_PRIORITIES}"
                )

        # Check for invalid status references
        status_patterns = re.findall(
            r"status\s*(?:=|IN|<>|!=)\s*(?:\()?'([^']+)'",
            sql,
            re.IGNORECASE
        )
        for status in status_patterns:
            if status.lower() not in VALID_STATUSES:
                logger.warning(
                    f"⚠️ Unknown status in LLM-generated SQL: '{status}'. "
                    f"Valid values: {VALID_STATUSES}"
                )

        # All checks pass (warnings logged but don't fail validation)
        return True, None


# ============================================================================
# Jira Example Selector - Extends BaseExampleSelector
# ============================================================================

class JiraExampleSelector(BaseExampleSelector):
    """
    Jira-specific example selector.

    Extends BaseExampleSelector with:
    - Jira app name synonyms
    - Bug/defect-specific category keywords
    - Priority level detection (Blocker, Critical, Major, High, etc.)
    """

    @property
    def known_app_names(self) -> Dict[str, List[str]]:
        return KNOWN_APP_NAMES

    @property
    def category_keywords(self) -> Dict[str, List[str]]:
        return CATEGORY_KEYWORDS

    def extract_priority_levels(self, user_question: str) -> List[str]:
        """
        Extract priority levels from user question.

        Priority Levels:
        - BLOCKER
        - CRITICAL
        - MAJOR
        - HIGH
        - MEDIUM
        - MINOR
        - LOW
        """
        user_lower = user_question.lower()
        matched_priorities = []

        for priority_level, keywords in PRIORITY_KEYWORDS.items():
            for keyword in keywords:
                if keyword.lower() in user_lower:
                    matched_priorities.append(priority_level)
                    break

        return list(set(matched_priorities))

    def smart_pre_filter(self, user_question: str) -> List[str]:
        """
        Enhanced smart pre-filter with priority level detection.

        Priority:
        1. App name extraction (50x reduction)
        2. Category detection (10x reduction)
        3. Priority level detection (3x reduction)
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

        # Step 3: Priority level detection (Jira-specific)
        priority_levels = self.extract_priority_levels(user_question)
        if priority_levels:
            filtered = self._filter_by_priority(priority_levels)
            if filtered:
                self.cache_stats['keyword_matched'] += 1
                self._record_reduction(len(filtered))
                logger.info(f"[SMART PRE-FILTER] Step 3 (PRIORITY): {len(self.queries)} → {len(filtered)} queries")
                return filtered

        # Step 4: Fallback - search all queries
        self.cache_stats['no_keyword_match'] += 1
        logger.debug(f"[SMART PRE-FILTER] No keywords matched - searching all {len(self.queries)} queries")
        return list(self.queries.keys())

    def _filter_by_priority(self, priority_levels: List[str]) -> List[str]:
        """
        Filter queries by priority levels mentioned in user question.

        Example:
            priority_levels = ['CRITICAL', 'BLOCKER']
            Returns queries with keywords: 'critical', 'blocker', 'urgent', etc.
        """
        filtered_query_ids = []

        for priority in priority_levels:
            priority_keywords = PRIORITY_KEYWORDS.get(priority, [])
            for qid, qdata in self.queries.items():
                keywords = qdata.get('keywords', [])
                if any(pk in keywords for pk in priority_keywords):
                    filtered_query_ids.append(qid)

        return list(set(filtered_query_ids)) if filtered_query_ids else []


# ============================================================================
# Jira LLM SQL Generator - Extends BaseLLMSQLGenerator
# ============================================================================

# ============================================================================
# JiraSQLAgent - Main Agent Class
# ============================================================================

class JiraSQLAgent:
    """
    Main Jira SQL Agent class that orchestrates TF-IDF caching, LLM generation, and query execution.

    Follows EXACT Snyk/SonarQube pattern with Jira-specific adaptations.
    """

    def __init__(
        self,
        disable_cache: bool = DISABLE_CACHE,
        llm_provider: str = None,
        model_name: str = None,
        # LLM Credentials (loaded from environment if not provided)
        openai_api_key: Optional[str] = None,
        gemini_api_key: Optional[str] = None,
        gemini_client_email: Optional[str] = None,
        gemini_project_id: Optional[str] = None,
        gemini_location: Optional[str] = None,
    ):
        """
        Initialize Jira SQL Agent with base components.

        Args:
            disable_cache: If True, bypass TF-IDF cache and always use LLM
            llm_provider: 'openai' or 'gemini' (default from config)
            model_name: Specific model name (default from config)
            openai_api_key: OpenAI API key (or loaded from OPENAI_API_KEY env var)
            gemini_api_key: Gemini service account private key (or from GEMINI_API_KEY)
            gemini_client_email: Gemini service account email (or from GEMINI_CLIENT_EMAIL)
            gemini_project_id: GCP project ID (or from GEMINI_PROJECT_ID)
            gemini_location: GCP region (or from GEMINI_LOCATION, defaults to us-central1)
        """
        logger.debug("Initializing Jira SQL Agent")

        # Load query library
        query_library_path = Path(__file__).parent.parent / 'configs' / 'jira_query_library.json'
        with open(query_library_path, 'r', encoding='utf-8') as f:
            query_library_data = json.load(f)
            self.query_library = query_library_data['queries']
            self.query_metadata = query_library_data['metadata']

        logger.debug(f"Loaded {len(self.query_library)} queries from jira_query_library.json")
        logger.debug(f"Verified projects: {len(self.query_metadata['verified_projects'])}")

        # Initialize components in correct order
        self.disable_cache = disable_cache

        # 1. SQL Validator (required by LLM generator)
        self.sql_validator = JiraSQLValidator()

        # 2. Database client (required by LLM generator)
        self.db_client = DatabaseClient.from_pool()  # Use shared connection pool

        # 3. Example selector (required by LLM generator)
        # Pass FULL query_library_data (not just queries dict) to match BaseExampleSelector expectation
        self.example_selector = JiraExampleSelector(query_library_data)

        # 4. Load LLM provider and model
        provider = llm_provider or DEFAULT_LLM_PROVIDER
        if not model_name:
            model_name = LLM_MODEL_DEFAULTS.get(provider)

        # 5. Load LLM credentials from environment
        if provider == "openai":
            openai_api_key = openai_api_key or os.getenv('OPENAI_API_KEY')
            if not openai_api_key:
                raise ValueError("OpenAI API key required (set OPENAI_API_KEY environment variable)")
            logger.debug("OpenAI credentials loaded")

        elif provider == "gemini":
            gemini_api_key = gemini_api_key or os.getenv('GEMINI_API_KEY')
            gemini_client_email = gemini_client_email or os.getenv('GEMINI_CLIENT_EMAIL')
            gemini_project_id = gemini_project_id or os.getenv('GEMINI_PROJECT_ID')
            gemini_location = gemini_location or os.getenv('GEMINI_LOCATION', GEMINI_LOCATION)

            if not all([gemini_api_key, gemini_client_email, gemini_project_id]):
                raise ValueError(
                    f"Gemini requires: GEMINI_API_KEY, GEMINI_CLIENT_EMAIL, GEMINI_PROJECT_ID. "
                    f"Got: api_key={bool(gemini_api_key)}, email={bool(gemini_client_email)}, "
                    f"project={bool(gemini_project_id)}"
                )
            logger.debug(f"Gemini credentials loaded (project: {gemini_project_id}, location: {gemini_location})")
        else:
            raise ValueError(f"Unsupported LLM provider: {provider}. Use 'openai' or 'gemini'.")

        # 6. Initialize LLM generator with all required parameters
        self.llm_generator = JiraLLMSQLGenerator(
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
            temperature=LLM_TEMPERATURE,
            max_tokens=LLM_MAX_TOKENS,
            timeout_seconds=LLM_TIMEOUT_SECONDS,
            disable_cache=disable_cache
        )

        logger.debug(f"LLM Provider: {provider} | Model: {model_name} | Cache: {'DISABLED' if disable_cache else 'ENABLED'}")

    def query(
        self,
        user_query: str,
        jira_project_keys: List[str],
        synonyms: List[str] = [],
        mode: str | None = None,
        is_comparison: bool = False
    ) -> Dict:
        """
        Execute natural language query with comprehensive query execution.

        NEW BEHAVIOR (2026-02-13):
        - JIRA mode: Executes 2 queries (aggregate + detail) OR (trend + detail)
        - SPRINT mode: Executes 1 comprehensive query (sprint_comprehensive with 74 rows + data_type discriminator)

        Args:
            user_query: Natural language question (e.g., "How many critical bugs in CPTK?")
            jira_project_keys: List of Jira project keys (e.g., ["CDI", "SFDC"])
            synonyms: Optional list of project name synonyms for context
            mode: Query mode from adapter. If None, auto-detects 'jira' or 'sprint'.

        Returns:
            {
                'status': 'success' | 'error',
                'sql': Dict[str, str],  # {'aggregate': sql, 'detail': sql} OR {'sprint_comprehensive': sql}
                'results': Dict[str, List[Dict]],  # Two result sets (JIRA) or one comprehensive set (SPRINT)
                'cache_hit': bool,  # Whether TF-IDF cache was used
                'execution_time_ms': float,
                'mode': 'jira' | 'sprint',
                'is_trend': bool  # True if JIRA mode with trend analysis
            }
        """
        start_time = time.time()

        # Sanitize project keys
        try:
            validated_keys = [_sanitize_identifier(key) for key in jira_project_keys]
        except InvalidIdentifierError as e:
            logger.error(f"Invalid project key: {e}")
            return {
                'status': 'error',
                'error': str(e),
                'results': {},
                'execution_time_ms': (time.time() - start_time) * 1000
            }

        # Mode detection (if not provided by adapter)
        if mode is None:
            mode = detect_query_mode(user_query)
            logger.info(f"🔍 Auto-detected mode: {mode}")
        else:
            logger.info(f"🎯 Mode (from adapter): {mode}")

        # Trend sub-detection (only for JIRA mode)
        is_trend = False
        if mode == 'jira':
            is_trend = is_trend_query(user_query)
            logger.info(f"📊 JIRA mode - Trend analysis: {is_trend}")

        # ==============================================================================
        # STEP 3: SMART ROUTING (NEW - Following SonarQube Pattern)
        # ==============================================================================
        # Four-path decision tree for optimal performance:
        # 1. Aggregate/ranking queries → LLM path (complex, need dynamic SQL)
        # 2. Multi-project comparison → Static multi-project queries
        # 3. Simple single-project → Static hardcoded queries (90% FAST PATH ⚡)
        # 4. Complex queries → LLM dual-query path (10%)

        # Check for aggregate/ranking queries without project filter
        from api.query_type_detector import is_aggregate_query, is_two_project_comparison

        is_aggregate = is_aggregate_query(user_query)

        # =========================================================================
        # SIMPLIFIED ROUTING: Just count projects!
        # No pattern matching - routing based purely on len(jira_project_keys)
        # =========================================================================

        # PATH 1: No projects → LLM/aggregate
        if not jira_project_keys:
            logger.info(f"🔄 [PATH 1: LLM] No projects → aggregate/ranking query")
            return self._execute_llm_dual_query(
                user_query, validated_keys, mode, is_trend, start_time
            )

        # PATH 2: Multi-project (2+) → Static multi-team SQL
        elif len(jira_project_keys) >= 2:
            logger.info(f"🚀 [PATH 2: STATIC MULTI] {len(jira_project_keys)} projects → multi-team comparison")

            if mode == 'jira':
                return self._execute_multi_project_jira_query(
                    user_query, validated_keys, is_trend, start_time
                )
            elif mode == 'sprint':
                return self._execute_multi_project_sprint_query(
                    user_query, validated_keys, start_time
                )
            else:
                logger.warning(f"⚠️ Unknown mode '{mode}' in multi-project routing, falling back to LLM")
                return self._execute_llm_dual_query(
                    user_query, validated_keys, mode, is_trend, start_time
                )

        # PATH 3: Single-project (1) → Static single-team SQL
        elif len(jira_project_keys) == 1:
            logger.info(f"⚡ [PATH 3: STATIC SINGLE] 1 project → single-team query")

            if mode == 'jira':
                return self._execute_static_jira_query(
                    validated_keys, user_query, is_trend, start_time
                )
            elif mode == 'sprint':
                return self._execute_static_sprint_query(
                    validated_keys, user_query, start_time
                )
            else:
                logger.warning(f"⚠️ Unknown mode '{mode}' in single-project routing, falling back to LLM")
                return self._execute_llm_dual_query(
                    user_query, validated_keys, mode, is_trend, start_time
                )

        # PATH 4: Fallback (should never reach) → LLM
        else:
            logger.warning(f"⚠️ [PATH 4: LLM FALLBACK] Unexpected state - no valid projects")
            return self._execute_llm_dual_query(
                user_query, validated_keys, mode, is_trend, start_time
            )

    def _execute_llm_dual_query(
        self,
        user_query: str,
        validated_keys: List[str],
        mode: str,
        is_trend: bool,
        start_time: float,
        max_retries: int = None  # FIX: None = auto-determine (was 1)
    ) -> Dict:
        """
        Execute dual-query using TF-IDF cache + LLM generation with retry (flexible path).

        Conditional retries: 3 for aggregate (no validated_keys), 1 for project-specific.

        This is PATH 4 - the COMPLEX QUERY path (~10% of queries).
        Used for queries with custom time ranges, ranking, complex filters, aggregations.

        Retry strategy (matching SonarQube pattern):
        1. First attempt: Normal TF-IDF cache + LLM generation
        2. On failure: Retry with error hint injected into prompt
        3. On second failure: Fall back to static query path

        Executes queries per mode:
        - JIRA: TWO queries (aggregate/trend + detail)
        - SPRINT: ONE comprehensive query (sprint_comprehensive with data_type discriminator)

        Args:
            user_query: Natural language question
            validated_keys: Sanitized project keys
            mode: 'jira' or 'sprint'
            is_trend: True if JIRA trend analysis
            start_time: Query start timestamp
            max_retries: Maximum retry attempts (default: 1)

        Returns:
            Dict with results in dual-query format (matches static methods)
        """
        # Auto-determine max_retries if not explicitly provided
        if max_retries is None:
            max_retries = 1 if validated_keys else 3  # 3 for aggregate, 1 for project-specific

        retry_count = 0
        last_error = None

        while retry_count <= max_retries:
            any_cache_hit = False
            sql_dict = {}
            results_dict = {}

            try:
                # On retry, append error hint to query for LLM context
                effective_query = user_query
                if retry_count > 0 and last_error:
                    error_hint = self._get_error_hint(last_error)
                    effective_query = f"{user_query}\n\nPREVIOUS ERROR (MUST FIX): {last_error}\n{error_hint}"
                    logger.info(f"🔄 Retry {retry_count}/{max_retries}: Adding error context to LLM prompt")

                if mode == 'jira':
                    # JIRA MODE: Execute 2 queries
                    if is_trend:
                        logger.info("📊 Executing JIRA TREND + DETAIL queries (LLM path)...")
                        sql_trend, hit1 = self._generate_sql_for_variant(
                            effective_query, validated_keys, 'jira_trend'
                        )
                        results_trend, _ = self.db_client.execute_query(sql_trend)

                        sql_detail, hit2 = self._generate_sql_for_variant(
                            effective_query, validated_keys, 'jira_detail'
                        )
                        results_detail, _ = self.db_client.execute_query(sql_detail)

                        any_cache_hit = hit1 or hit2
                        sql_dict = {'trend': sql_trend, 'detail': sql_detail}
                        results_dict = {'trend': results_trend, 'detail': results_detail}
                    else:
                        logger.info("📈 Executing JIRA AGGREGATE + DETAIL queries (LLM path)...")
                        sql_aggregate, hit1 = self._generate_sql_for_variant(
                            effective_query, validated_keys, 'jira_aggregate'
                        )
                        results_aggregate, _ = self.db_client.execute_query(sql_aggregate)

                        sql_detail, hit2 = self._generate_sql_for_variant(
                            effective_query, validated_keys, 'jira_detail'
                        )
                        results_detail, _ = self.db_client.execute_query(sql_detail)

                        any_cache_hit = hit1 or hit2
                        sql_dict = {'aggregate': sql_aggregate, 'detail': sql_detail}
                        results_dict = {'aggregate': results_aggregate, 'detail': results_detail}

                elif mode == 'sprint':
                    # SPRINT MODE: Always use static comprehensive query (no LLM needed)
                    # The comprehensive query returns ALL sprint data regardless of the question,
                    # so LLM generation adds no value and only increases latency.

                    app_name = self._extract_application_name_from_query_or_keys(user_query, validated_keys)
                    if not app_name:
                        raise ValueError("No application name found for SPRINT query")

                    from configs.jira_config import (
                        STATIC_QUERY_SPRINT_COMPREHENSIVE,
                        detect_multi_team_sprint,
                        build_multi_team_sprint_query,
                        escape_like_wildcards
                    )

                    # Detect multi-team mode (semicolon-separated: "cmdm; nwri")
                    is_multi_team, project_names = detect_multi_team_sprint(app_name)

                    if is_multi_team:
                        logger.info(f"🔀 MULTI-TEAM SPRINT query (static path): {project_names}")
                        sql = build_multi_team_sprint_query(project_names)
                    else:
                        logger.info(f"🏃 SINGLE-TEAM SPRINT query (static path): '{app_name}'")
                        escaped_app = escape_like_wildcards(app_name.lower())
                        sql = STATIC_QUERY_SPRINT_COMPREHENSIVE
                        sql = sql.replace('{app_name}', f"'{escaped_app}'")
                        sql = sql.replace('{app_name_partial}', f"'%{escaped_app}%'")

                    results, _ = self.db_client.execute_query(sql)

                    any_cache_hit = False  # Static query, no cache involved
                    sql_dict = {'sprint_comprehensive': sql}
                    results_dict = {'sprint_comprehensive': results}

                else:
                    raise ValueError(f"Unknown mode: {mode}. Expected 'jira' or 'sprint'.")

                execution_time_ms = (time.time() - start_time) * 1000
                total_rows = sum(len(results) for results in results_dict.values())

                path = 'cache_hit' if any_cache_hit else ('llm_retry' if retry_count > 0 else 'llm')
                logger.info(f"✅ LLM dual-query executed: {total_rows} rows, {execution_time_ms:.1f}ms, path={path}")

                return {
                    'status': 'success',
                    'sql': sql_dict,
                    'results': results_dict,
                    'cache_hit': any_cache_hit,
                    'path_used': path,
                    'execution_time_ms': execution_time_ms,
                    'mode': mode,
                    'is_trend': is_trend,
                    'retry_count': retry_count
                }

            except (SQLGenerationError, SQLValidationError) as e:
                # Retryable errors: LLM generated bad SQL or validation failed
                last_error = str(e)
                retry_count += 1
                if retry_count <= max_retries:
                    logger.warning(
                        f"⚠️ LLM query error (attempt {retry_count}/{max_retries + 1}): "
                        f"{last_error[:150]}"
                    )
                else:
                    # Max retries exhausted - fall back to static path
                    logger.warning(f"⚠️ Max retries exhausted, falling back to static query path")
                    return self._execute_static_fallback(
                        user_query, validated_keys, mode, is_trend, start_time, last_error
                    )

            except (SystemExit, KeyboardInterrupt):
                raise

            except Exception as e:
                # Non-retryable errors (DB connection, unexpected) - fall back to static
                logger.error(f"❌ Unexpected error in LLM dual-query: {e}", exc_info=True)
                return self._execute_static_fallback(
                    user_query, validated_keys, mode, is_trend, start_time, str(e)
                )

        # Should not reach here, but fallback just in case
        return self._execute_static_fallback(
            user_query, validated_keys, mode, is_trend, start_time, last_error or "Unknown error"
        )

    @staticmethod
    def _get_error_hint(error_str: str) -> str:
        """
        Generate fix hints for common SQL errors (matching SonarQube pattern).

        Args:
            error_str: Error message from database execution or validation

        Returns:
            Hint string with fix guidance for LLM retry
        """
        error_lower = error_str.lower()

        error_hints = {
            ("syntax error at or near", "limit"):
                "FIX: LIMIT must be at the very end of the query after ORDER BY.",
            ("column", "must appear in the group by"):
                "FIX: All non-aggregated SELECT columns must appear in GROUP BY clause.",
            ("column", "does not exist"):
                "FIX: Check column names. Cannot use SELECT aliases in WHERE clause.",
            ("aggregate functions are not allowed in where",):
                "FIX: Use HAVING clause for aggregate conditions instead of WHERE.",
            ("syntax error at or near", "where"):
                "FIX: Check for duplicate WHERE clauses. Use AND to combine conditions.",
            ("division by zero",):
                "FIX: Add NULLIF(divisor, 0) to avoid division by zero.",
            ("invalid input syntax",):
                "FIX: Check data type conversions. Use explicit CAST() where needed.",
            ("relation", "does not exist"):
                "FIX: Table name is incorrect. Use public.functional_quality_metrics for JIRA mode.",
            ("permission denied",):
                "FIX: Query may be attempting unauthorized operations. Use SELECT only.",
            ("unterminated quoted string",):
                "FIX: Check for unmatched quotes in SQL string literals.",
        }

        for patterns, hint in error_hints.items():
            if all(p in error_lower for p in patterns):
                return hint

        return "FIX: Review SQL syntax and column references. Ensure proper use of WHERE, GROUP BY, and LIMIT."

    def _execute_static_fallback(
        self,
        user_query: str,
        validated_keys: List[str],
        mode: str,
        is_trend: bool,
        start_time: float,
        original_error: str
    ) -> Dict:
        """
        Execute static query as fallback when LLM path fails after retries.

        NOTE: This executes static SQL directly (not via _execute_static_jira_query)
        to avoid recursion: static → LLM → static_fallback → static → LLM → ...

        Args:
            user_query: Original user query
            validated_keys: Sanitized project keys
            mode: 'jira' or 'sprint'
            is_trend: Whether trend analysis
            start_time: Query start time
            original_error: Error from the failed LLM attempt

        Returns:
            Dict with results or error
        """
        logger.info(f"🔄 Attempting static fallback after LLM error: {original_error[:100]}")

        if not validated_keys:
            return {
                'status': 'error',
                'error': f'LLM query failed and no static fallback available (no project keys). Error: {original_error}',
                'results': {},
                'path_used': 'static_fallback',
                'execution_time_ms': (time.time() - start_time) * 1000,
                'mode': mode,
                'is_trend': is_trend
            }

        try:
            from configs.jira_config import (
                STATIC_QUERY_JIRA_DEFAULT_SINGLE,
                STATIC_QUERY_JIRA_DEFAULT_MULTI,
                STATIC_QUERY_JIRA_TREND_SINGLE,
                STATIC_QUERY_JIRA_TREND_MULTI,
                STATIC_QUERY_JIRA_ISSUE_DETAIL_SINGLE,
                STATIC_QUERY_JIRA_ISSUE_DETAIL_MULTI,
                STATIC_QUERY_SPRINT_COMPREHENSIVE,
                build_where_clause_for_projects,
            )

            if mode == 'jira':
                is_multi = len(validated_keys) > 1
                project_filter = build_where_clause_for_projects(validated_keys)

                # Calculate adaptive detail limit (NEW - 2026-02-15)
                detail_limit = _get_adaptive_detail_limit(len(validated_keys))
                logger.info(f"📊 Adaptive detail limit: {detail_limit} bugs per project ({len(validated_keys)} projects)")

                if is_trend:
                    sql_agg = (STATIC_QUERY_JIRA_TREND_MULTI if is_multi else STATIC_QUERY_JIRA_TREND_SINGLE)
                    sql_det = (STATIC_QUERY_JIRA_ISSUE_DETAIL_MULTI if is_multi else STATIC_QUERY_JIRA_ISSUE_DETAIL_SINGLE)
                    key_agg = 'trend'
                else:
                    sql_agg = (STATIC_QUERY_JIRA_DEFAULT_MULTI if is_multi else STATIC_QUERY_JIRA_DEFAULT_SINGLE)
                    sql_det = (STATIC_QUERY_JIRA_ISSUE_DETAIL_MULTI if is_multi else STATIC_QUERY_JIRA_ISSUE_DETAIL_SINGLE)
                    key_agg = 'aggregate'

                sql_agg = sql_agg.replace('{project_filter}', project_filter)
                sql_det = sql_det.replace('{project_filter}', project_filter)
                sql_det = sql_det.replace('{limit_per_project}', str(detail_limit))  # NEW: Inject adaptive limit

                results_agg, _ = self.db_client.execute_query(sql_agg)
                results_det, _ = self.db_client.execute_query(sql_det)

                execution_time_ms = (time.time() - start_time) * 1000
                logger.info(f"✅ Static fallback succeeded: {len(results_agg)} agg + {len(results_det)} detail rows")

                return {
                    'status': 'success',
                    'sql': {key_agg: sql_agg, 'detail': sql_det},
                    'results': {key_agg: results_agg, 'detail': results_det},
                    'cache_hit': False,
                    'path_used': 'static_fallback',
                    'original_error': original_error,
                    'execution_time_ms': execution_time_ms,
                    'mode': mode,
                    'is_trend': is_trend
                }

            elif mode == 'sprint':
                app_name = self._extract_application_name_from_query_or_keys(user_query, validated_keys)
                if not app_name:
                    raise ValueError(f"No application name found for SPRINT static fallback")

                from configs.jira_config import escape_like_wildcards
                escaped_app = escape_like_wildcards(app_name.lower())
                sql = STATIC_QUERY_SPRINT_COMPREHENSIVE
                sql = sql.replace('{app_name}', f"'{escaped_app}'")
                sql = sql.replace('{app_name_partial}', f"'%{escaped_app}%'")

                results, _ = self.db_client.execute_query(sql)
                execution_time_ms = (time.time() - start_time) * 1000
                logger.info(f"✅ Static fallback succeeded: {len(results)} sprint rows")

                return {
                    'status': 'success',
                    'sql': {'sprint_comprehensive': sql},
                    'results': {'sprint_comprehensive': results},
                    'cache_hit': False,
                    'path_used': 'static_fallback',
                    'original_error': original_error,
                    'execution_time_ms': execution_time_ms,
                    'mode': mode,
                    'is_trend': False
                }

            else:
                return {
                    'status': 'error',
                    'error': f'LLM query failed and unknown mode "{mode}" for static fallback. Error: {original_error}',
                    'results': {},
                    'path_used': 'static_fallback',
                    'execution_time_ms': (time.time() - start_time) * 1000,
                    'mode': mode,
                    'is_trend': is_trend
                }

        except Exception as fallback_error:
            logger.error(f"❌ Static fallback also failed: {fallback_error}", exc_info=True)
            return {
                'status': 'error',
                'error': f'All query paths failed. Fallback error: {str(fallback_error)}. Original error: {original_error}',
                'results': {},
                'path_used': 'static_fallback',
                'execution_time_ms': (time.time() - start_time) * 1000,
                'mode': mode,
                'is_trend': is_trend
            }

    def _execute_static_jira_query(
        self,
        jira_project_keys: List[str],
        user_query: str,
        is_trend: bool,
        start_time: float,
        _from_fallback: bool = False
    ) -> Dict:
        """
        Execute hardcoded JIRA query using STATIC_QUERY_* constants.

        This is PATH 3 - the 90% FAST PATH for simple JIRA queries.
        Uses battle-tested hardcoded SQL from jira_config.py with NO LLM calls.

        Args:
            jira_project_keys: List of Jira project keys (e.g., ['CDI', 'SFDC'])
            user_query: Original user question (for logging)
            is_trend: True if trend analysis requested
            start_time: Query start time for metrics

        Returns:
            Dict with results in dual-query format (matches _execute_llm_dual_query)
        """
        from configs.jira_config import (
            STATIC_QUERY_JIRA_DEFAULT_SINGLE,
            STATIC_QUERY_JIRA_DEFAULT_MULTI,
            STATIC_QUERY_JIRA_TREND_SINGLE,
            STATIC_QUERY_JIRA_TREND_MULTI,
            STATIC_QUERY_JIRA_ISSUE_DETAIL_SINGLE,
            STATIC_QUERY_JIRA_ISSUE_DETAIL_MULTI,
            build_where_clause_for_projects
        )

        is_multi = len(jira_project_keys) > 1

        # Build project filter using safe LIKE patterns
        project_filter = build_where_clause_for_projects(jira_project_keys)

        try:
            # ======================================================================
            # SELECT APPROPRIATE STATIC QUERIES BASED ON VARIANT
            # ======================================================================

            if is_trend:
                # TREND mode: Weekly aggregates + detail bugs
                sql_aggregate = STATIC_QUERY_JIRA_TREND_MULTI if is_multi else STATIC_QUERY_JIRA_TREND_SINGLE
                sql_detail = STATIC_QUERY_JIRA_ISSUE_DETAIL_MULTI if is_multi else STATIC_QUERY_JIRA_ISSUE_DETAIL_SINGLE
                query_type = 'trend'
            else:
                # NORMAL mode: Project aggregates + detail bugs
                sql_aggregate = STATIC_QUERY_JIRA_DEFAULT_MULTI if is_multi else STATIC_QUERY_JIRA_DEFAULT_SINGLE
                sql_detail = STATIC_QUERY_JIRA_ISSUE_DETAIL_MULTI if is_multi else STATIC_QUERY_JIRA_ISSUE_DETAIL_SINGLE
                query_type = 'aggregate'

            # Calculate adaptive detail limit (NEW - 2026-02-15)
            detail_limit = _get_adaptive_detail_limit(len(jira_project_keys))
            logger.info(f"📊 Adaptive detail limit: {detail_limit} bugs per project ({len(jira_project_keys)} projects)")

            # Replace placeholders with actual project filter
            sql_aggregate = sql_aggregate.replace('{project_filter}', project_filter)
            sql_detail = sql_detail.replace('{project_filter}', project_filter)
            sql_detail = sql_detail.replace('{limit_per_project}', str(detail_limit))  # NEW: Inject adaptive limit

            # ======================================================================
            # EXECUTE BOTH QUERIES (aggregate/trend + detail)
            # ======================================================================

            logger.info(
                f"⚡ Executing static JIRA queries: {query_type} + detail "
                f"({len(jira_project_keys)} project(s))"
            )

            # Query 1: Aggregate or Trend
            results_aggregate, runtime_1 = self.db_client.execute_query(sql_aggregate)

            # Query 2: Detail (individual bugs)
            results_detail, runtime_2 = self.db_client.execute_query(sql_detail)

            execution_time_ms = (time.time() - start_time) * 1000

            logger.info(
                f"✅ Static JIRA queries completed: "
                f"{query_type}={len(results_aggregate)} rows ({runtime_1:.0f}ms), "
                f"detail={len(results_detail)} rows ({runtime_2:.0f}ms), "
                f"total={execution_time_ms:.1f}ms"
            )

            # ======================================================================
            # RETURN IN DUAL-QUERY FORMAT (matches _execute_llm_dual_query)
            # ======================================================================

            if is_trend:
                return {
                    'status': 'success',
                    'sql': {'trend': sql_aggregate, 'detail': sql_detail},
                    'results': {'trend': results_aggregate, 'detail': results_detail},
                    'cache_hit': False,
                    'path_used': 'static_hardcoded',
                    'execution_time_ms': execution_time_ms,
                    'mode': 'jira',
                    'is_trend': True
                }
            else:
                return {
                    'status': 'success',
                    'sql': {'aggregate': sql_aggregate, 'detail': sql_detail},
                    'results': {'aggregate': results_aggregate, 'detail': results_detail},
                    'cache_hit': False,
                    'path_used': 'static_hardcoded',
                    'execution_time_ms': execution_time_ms,
                    'mode': 'jira',
                    'is_trend': False
                }

        except Exception as e:
            logger.error(f"❌ Static JIRA query execution failed: {e}", exc_info=True)
            if _from_fallback:
                # Already in fallback path - do NOT recurse into LLM which could recurse back
                return {
                    'status': 'error',
                    'error': f'Static JIRA query failed (from fallback): {str(e)}',
                    'results': {},
                    'path_used': 'static_fallback_error',
                    'execution_time_ms': (time.time() - start_time) * 1000,
                    'mode': 'jira',
                    'is_trend': is_trend
                }
            # Fallback to LLM path if static query fails
            logger.warning(f"⚠️ Falling back to LLM path due to static query error: {e}")
            return self._execute_llm_dual_query(
                user_query, jira_project_keys, 'jira', is_trend, start_time
            )

    def _execute_static_sprint_query(
        self,
        jira_project_keys: List[str],
        user_query: str,
        start_time: float,
        _from_fallback: bool = False
    ) -> Dict:
        """
        Execute hardcoded SPRINT comprehensive query (7-CTE structure).

        This is PATH 3 - the 90% FAST PATH for simple SPRINT queries.
        Returns ALL sprint data in ONE comprehensive query: teamInfo, currentSprint,
        velocityTrend, workCategories, allSprintsCategories, categoriesBySprint, ranking.

        Performance: ~200-300ms (74 rows in single query, NO LLM calls)

        Args:
            jira_project_keys: List of project keys or application names
            user_query: Original user question (for app name extraction)
            start_time: Query start time for metrics

        Returns:
            Dict with 74 rows containing data_type discriminator
        """
        from configs.jira_config import (
            STATIC_QUERY_SPRINT_COMPREHENSIVE,
            detect_multi_team_sprint,
            build_multi_team_sprint_query
        )

        # ======================================================================
        # EXTRACT APPLICATION NAME (SPRINT uses app_name, not Jira project key)
        # ======================================================================

        # SPRINT queries use actual_applications table which has application_name column.
        # Examples: 'cmdm', 'sfdc', 'aem corp', 'fusion', 'core services'
        # User might provide team name ('CDI') or app name ('cmdm') - need to extract correctly.

        app_name = self._extract_application_name_from_query_or_keys(
            user_query, jira_project_keys
        )

        if not app_name:
            logger.error("❌ No application name found for SPRINT query")
            return {
                'status': 'error',
                'error': (
                    'No application name provided for SPRINT query. '
                    'Please specify an application name like: cmdm, sfdc, cptk, fusion, aem corp'
                ),
                'results': {},
                'execution_time_ms': (time.time() - start_time) * 1000
            }

        # ======================================================================
        # DETECT MULTI-TEAM MODE (follows SonarQube pattern)
        # ======================================================================

        is_multi_team, project_names = detect_multi_team_sprint(app_name)

        if is_multi_team:
            logger.info(f"🔀 MULTI-TEAM SPRINT query detected: {project_names}")
            sql = build_multi_team_sprint_query(project_names)
        else:
            logger.info(f"🏃 SINGLE-TEAM SPRINT query for application: '{app_name}'")

            # ======================================================================
            # BUILD SQL FROM HARDCODED COMPREHENSIVE TEMPLATE
            # ======================================================================

            sql = STATIC_QUERY_SPRINT_COMPREHENSIVE

            # Replace placeholders:
            # - {app_name}: Exact match (e.g., WHERE application_name = 'cmdm')
            # - {app_name_partial}: Partial match (e.g., WHERE application_name LIKE '%cmdm%')
            # Escape LIKE wildcards to prevent wildcard injection from app_name
            from configs.jira_config import escape_like_wildcards
            escaped_app = escape_like_wildcards(app_name.lower())
            sql = sql.replace('{app_name}', f"'{escaped_app}'")
            sql = sql.replace('{app_name_partial}', f"'%{escaped_app}%'")

        # ======================================================================
        # EXECUTE COMPREHENSIVE QUERY (74 ROWS WITH 7 DATA TYPES)
        # ======================================================================

        try:
            logger.info(f"⚡ Executing static SPRINT comprehensive query (7-CTE structure)...")

            results, runtime_ms = self.db_client.execute_query(sql)

            execution_time_ms = (time.time() - start_time) * 1000

            # Validate that we got data
            if not results or len(results) == 0:
                logger.warning(f"⚠️ Static SPRINT query returned 0 rows for app: '{app_name}'")
                return {
                    'status': 'error',
                    'error': (
                        f"No sprint data found for application: {app_name}. "
                        f"Please verify the application name exists in actual_applications table. "
                        f"Common names: cmdm, sfdc, cptk, fusion, aem corp, core services"
                    ),
                    'results': {},
                    'execution_time_ms': execution_time_ms
                }

            logger.info(
                f"✅ Static SPRINT query completed: "
                f"{len(results)} rows in {execution_time_ms:.1f}ms "
                f"(DB: {runtime_ms:.0f}ms, overhead: {execution_time_ms - runtime_ms:.0f}ms)"
            )

            # ======================================================================
            # RETURN IN SPRINT FORMAT (matches adapter expectation)
            # ======================================================================

            return {
                'status': 'success',
                'sql': {'sprint_comprehensive': sql},
                'results': {'sprint_comprehensive': results},  # 74 rows with data_type
                'cache_hit': False,
                'path_used': 'static_hardcoded',
                'execution_time_ms': execution_time_ms,
                'mode': 'sprint',
                'is_trend': False
            }

        except Exception as e:
            logger.error(f"❌ Static SPRINT query execution failed: {e}", exc_info=True)
            if _from_fallback:
                # Already in fallback path - do NOT recurse into LLM which could recurse back
                return {
                    'status': 'error',
                    'error': f'Static SPRINT query failed (from fallback): {str(e)}',
                    'results': {},
                    'path_used': 'static_fallback_error',
                    'execution_time_ms': (time.time() - start_time) * 1000,
                    'mode': 'sprint',
                    'is_trend': False
                }
            # Fallback to LLM path if static query fails
            logger.warning(f"⚠️ Falling back to LLM dual-query path")
            return self._execute_llm_dual_query(
                user_query, jira_project_keys, 'sprint', False, start_time
            )

    def _extract_application_name_from_query_or_keys(
        self,
        user_query: str,
        jira_project_keys: List[str]
    ) -> Optional[str]:
        """
        Extract application name for SPRINT queries from query text or project keys.

        SPRINT mode queries actual_applications table which uses application_name
        (e.g., 'cmdm', 'sfdc', 'aem corp') NOT Jira project keys (e.g., 'CDI', 'SFDC').

        Two-strategy extraction (mirrors client SprintDataClient pattern):
        1. Key-first: Use resolved project key directly — team key is authoritative
           (mirrors SprintDataClient.ts which uses team key for all sprint queries)
        2. Text scan fallback: Word-boundary match in query text (only when no keys provided)

        Args:
            user_query: "Sprint health for CMDM" or "Team CDI velocity"
            jira_project_keys: ['cmdm'] or ['DWUS'] or ['fusion']

        Returns:
            Application name (lowercase): 'cmdm', 'sfdc', 'fusion', 'dwus', etc.
            None if extraction completely fails

        Examples:
            >>> _extract_application_name("fetch rco us sprint data please", ['DWUS'])
            'dwus'  # From project key (sprint SQL matches via jira_team_name = 'dwus')

            >>> _extract_application_name("Team velocity", ['cmdm'])
            'cmdm'  # From project keys

            >>> _extract_application_name("Sprint data for cmdm", [])
            'cmdm'  # Text scan fallback (no keys provided)
        """
        query_lower = user_query.lower()

        # List of known application names (from actual_applications table)
        # Multi-word names first (longer matches take priority over shorter ones)
        common_apps = [
            'reading clubs online us', 'reading clubs online ca',
            'aem enterprise', 'aem corp', 'core services',
            'bookfairs us', 'bookfairs ca', 'amazon mq', 'schl rco',
            'cmdm', 'sfdc', 'cptk', 'fusion', 'ewallet', 'teachables',
            'kafka', 'rco', 'bfca', 'nwri'
        ]

        # ======================================================================
        # STRATEGY 1: Use resolved project key directly (authoritative)
        # Mirrors SprintDataClient.ts which always uses team key for sprint queries.
        # Server sprint SQL already supports jira_team_name matching:
        #   WHERE (LOWER(aa.application_name) = {app_name}
        #       OR LOWER(aa.jira_team_name) = {app_name})
        # So passing 'dwus' matches jira_team_name='DWUS' directly — no text scan needed.
        # ======================================================================

        if jira_project_keys and len(jira_project_keys) > 0:
            first_key = jira_project_keys[0].lower()
            logger.debug(f"✅ Using resolved project key as app name: '{first_key}'")
            return first_key

        # ======================================================================
        # STRATEGY 2: Fallback — scan query text for known application names
        # Only reached when no project keys were provided.
        # Uses word-boundary regex to prevent false substring matches
        # (e.g., 'rco' should not match inside 'marco').
        # ======================================================================

        for app in common_apps:
            if re.search(r'\b' + re.escape(app) + r'\b', query_lower):
                logger.debug(f"✅ Found app name in query text: '{app}'")
                return app

        # ======================================================================
        # STRATEGY 3: No application name found (ERROR)
        # ======================================================================

        logger.error(f"⚠️ Could not extract application name from query or keys")
        return None

    def _execute_multi_project_jira_query(
        self,
        user_query: str,
        jira_project_keys: List[str],
        is_trend: bool,
        start_time: float
    ) -> Dict:
        """
        Execute multi-project JIRA comparison using static SQL.

        This is PATH 2 - STATIC MULTI-PROJECT path for comparison queries.
        Used for: "Compare CMDM vs SFDC bugs", "CPTK; eWallet; SFDC defects"

        Returns multi-project data with ORG_SUMMARY row for portfolio view.

        Args:
            user_query: Natural language question
            jira_project_keys: List of 2+ Jira project keys
            is_trend: True if trend analysis
            start_time: Query start time

        Returns:
            Dict with multi-project results including ORG_SUMMARY
        """
        from configs.jira_config import (
            STATIC_QUERY_JIRA_DEFAULT_MULTI,
            STATIC_QUERY_JIRA_TREND_MULTI,
            STATIC_QUERY_JIRA_ISSUE_DETAIL_MULTI,
            build_where_clause_for_projects
        )

        # Build project filter
        project_filter = build_where_clause_for_projects(jira_project_keys)

        try:
            # ======================================================================
            # SELECT APPROPRIATE MULTI-PROJECT QUERIES
            # ======================================================================

            if is_trend:
                sql_aggregate = STATIC_QUERY_JIRA_TREND_MULTI
                sql_detail = STATIC_QUERY_JIRA_ISSUE_DETAIL_MULTI
                query_type = 'trend'
            else:
                sql_aggregate = STATIC_QUERY_JIRA_DEFAULT_MULTI
                sql_detail = STATIC_QUERY_JIRA_ISSUE_DETAIL_MULTI
                query_type = 'aggregate'

            # Replace placeholders
            # Calculate adaptive detail limit (NEW - 2026-02-15)
            detail_limit = _get_adaptive_detail_limit(len(jira_project_keys))
            # Dynamic LIMIT for aggregate query: projects + 1 for ORG_SUMMARY row
            project_limit = len(jira_project_keys) + 1
            logger.info(f"📊 Adaptive detail limit: {detail_limit} bugs per project ({len(jira_project_keys)} projects), aggregate LIMIT: {project_limit}")

            sql_aggregate = sql_aggregate.replace('{project_filter}', project_filter)
            sql_aggregate = sql_aggregate.replace('{project_limit}', str(project_limit))
            sql_detail = sql_detail.replace('{project_filter}', project_filter)
            sql_detail = sql_detail.replace('{limit_per_project}', str(detail_limit))  # NEW: Inject adaptive limit

            # ======================================================================
            # EXECUTE BOTH QUERIES
            # ======================================================================

            logger.info(
                f"🚀 Executing static multi-project JIRA queries: {query_type} + detail "
                f"({len(jira_project_keys)} projects)"
            )

            results_aggregate, runtime_1 = self.db_client.execute_query(sql_aggregate)
            results_detail, runtime_2 = self.db_client.execute_query(sql_detail)

            execution_time_ms = (time.time() - start_time) * 1000

            logger.info(
                f"✅ Multi-project JIRA queries: "
                f"{len(jira_project_keys)} projects, "
                f"{len(results_aggregate)} {query_type} rows (includes ORG_SUMMARY), "
                f"{len(results_detail)} detail rows, "
                f"{execution_time_ms:.1f}ms total"
            )

            # ======================================================================
            # RETURN IN DUAL-QUERY FORMAT
            # ======================================================================

            if is_trend:
                return {
                    'status': 'success',
                    'sql': {'trend': sql_aggregate, 'detail': sql_detail},
                    'results': {'trend': results_aggregate, 'detail': results_detail},
                    'cache_hit': False,
                    'path_used': 'static_multi_project',
                    'execution_time_ms': execution_time_ms,
                    'mode': 'jira',
                    'is_trend': True
                }
            else:
                return {
                    'status': 'success',
                    'sql': {'aggregate': sql_aggregate, 'detail': sql_detail},
                    'results': {'aggregate': results_aggregate, 'detail': results_detail},
                    'cache_hit': False,
                    'path_used': 'static_multi_project',
                    'execution_time_ms': execution_time_ms,
                    'mode': 'jira',
                    'is_trend': False
                }

        except Exception as e:
            logger.error(f"❌ Multi-project JIRA query failed: {e}", exc_info=True)
            # Fallback to LLM path
            logger.warning(f"⚠️ Multi-project static failed, falling back to LLM")
            return self._execute_llm_dual_query(
                user_query, jira_project_keys, 'jira', is_trend, start_time
            )

    def _execute_multi_project_sprint_query(
        self,
        user_query: str,
        validated_keys: List[str],
        start_time: float
    ) -> Dict:
        """
        Execute multi-team SPRINT comparison using static SQL.

        This is PATH 2 - STATIC MULTI-PROJECT path for SPRINT comparisons.
        Used for: "Compare CDI vs AE sprint", "CMDM; SFDC; Core Services sprint health"

        NEW (2026-02-13): Fully implemented using STATIC_QUERY_SPRINT_MULTI_TEAM

        Args:
            user_query: Natural language question
            validated_keys: List of 2+ application names or team names (e.g., ['DSB', 'CORE', 'CDI'])
            start_time: Query start time

        Returns:
            Dict with multi-team sprint comparison results (221+ rows for 3 teams)
        """
        # FIX #7B: Implement multi-team sprint comparison using static SQL

        # Join team names with semicolon (format that detect_multi_team_sprint expects)
        app_names_joined = '; '.join(validated_keys)

        from configs.jira_config import (
            detect_multi_team_sprint,
            build_multi_team_sprint_query
        )

        # Detect and validate multi-team mode
        is_multi, project_names = detect_multi_team_sprint(app_names_joined)

        if not is_multi:
            # Less than 2 valid teams - fallback to single-team
            logger.warning(f"⚠️ Multi-team sprint called with <2 teams ({validated_keys}), using single-team path")
            return self._execute_sprint_comprehensive_query(
                validated_keys, user_query, start_time
            )

        logger.info(f"🔀 MULTI-TEAM SPRINT static query: {project_names} ({len(project_names)} teams)")

        # Build and execute multi-team query
        try:
            sql = build_multi_team_sprint_query(project_names)
            results, runtime_ms = self.db_client.execute_query(sql)

            execution_time_ms = (time.time() - start_time) * 1000

            logger.info(
                f"✅ Multi-team sprint query SUCCESS: "
                f"{len(results)} rows, {execution_time_ms:.1f}ms total, {runtime_ms:.1f}ms query"
            )

            return {
                'status': 'success',
                'sql': {'sprint_comprehensive': sql},
                'results': {'sprint_comprehensive': results},
                'execution_time_ms': execution_time_ms,
                'path_used': 'static_multi_team',
                'cache_hit': False
            }

        except Exception as e:
            logger.error(f"❌ Multi-team sprint query FAILED: {str(e)}")

            # Fallback to LLM path on error
            logger.warning(f"⚠️ Falling back to LLM path due to error")
            return self._execute_llm_dual_query(
                user_query, validated_keys, 'sprint', False, start_time
            )

    def _generate_sql_for_variant(
        self,
        user_query: str,
        validated_keys: List[str],
        variant: str,
    ) -> Tuple[str, bool]:
        """
        Generate SQL for a specific query variant (JIRA mode only).

        NOTE: SPRINT mode no longer uses this method - it always uses static comprehensive query.

        Args:
            user_query: Natural language question
            validated_keys: Sanitized project keys
            variant: One of: 'jira_aggregate', 'jira_detail', 'jira_trend'

        Returns:
            Tuple of (SQL query string, was_cache_hit)
        """
        # Try TF-IDF cache first
        if not self.disable_cache:
            examples = self.example_selector.select_top_examples(f"{user_query} {variant}", top_n=5)
            if examples and examples[0]['score'] >= 0.75:
                sql = examples[0]['sql']
                logger.info(f"💾 TF-IDF cache HIT for {variant} (score: {examples[0]['score']:.3f})")
                return sql, True

        # LLM generation
        logger.info(f"🤖 LLM SQL generation for variant={variant}...")
        try:
            sql, explanation, generation_time_ms, metadata = self.llm_generator.generate_sql_with_retry(
                user_question=user_query,
                project_mapping={'keys': validated_keys, 'variant': variant}
            )
            logger.info(f"✅ LLM generated {variant} SQL in {generation_time_ms:.0f}ms")

            # Runtime project ID injection (replace placeholder)
            if '{project_filter}' in sql:
                from configs.jira_config import build_where_clause_for_projects
                where_clause = build_where_clause_for_projects(validated_keys)
                sql = sql.replace('{project_filter}', where_clause)

            return sql, False

        except SQLGenerationError as e:
            logger.error(f"LLM SQL generation failed for {variant}: {e}")
            raise

    def get_cache_stats(self) -> Dict:
        """Return cache statistics for monitoring."""
        return self.example_selector.cache_stats


# ============================================================================
# Jira LLM SQL Generator - Extends BaseLLMSQLGenerator
# ============================================================================

class JiraLLMSQLGenerator(BaseLLMSQLGenerator):
    """
    Comprehensive Jira LLM SQL Generator with 800-1000 line prompts.

    Combines best patterns from:
    - Snyk: Validation rules, severity breakdown structure
    - SonarQube: WITH CTE patterns, latest sprint logic
    - Datadog: Environment handling (QA vs Prod like APM vs RUM)

    Architecture:
    - System prompt: 700-800 lines (schema, rules, patterns, mode guidance)
    - User prompt: 100-200 lines (examples, question, checklist, output format)
    - Total: 800-1000 lines per prompt generation
    """

    @property
    def required_source_filter(self) -> str:
        return "source = 'JIRA'"

    def _build_prompt(
        self,
        user_question: str,
        examples: List[Dict],
        validation_errors: Optional[List[Dict]] = None,
        project_mapping: Optional[Dict] = None,
        mode: str = 'default'
    ) -> Tuple[str, str]:
        """
        Build comprehensive Jira prompts (800-1000 lines total) with MODE ENFORCEMENT.

        System Prompt Structure (700-800 lines):
        - Section 1: Role & Schema (100 lines)
        - Section 2: Critical Rules (150 lines) - From Snyk pattern
        - Section 2.5: MODE ENFORCEMENT (NEW - 50 lines) - MANDATORY mode requirements
        - Section 3: Pattern Library (400 lines) - 7 modes × patterns
        - Section 4: Mode-Specific Guidance (150 lines)
        - Section 5: Data Quality Warnings (100 lines)
        - Section 6: Project ID Injection (100 lines) - From Datadog pattern
        - Section 7: Output Format (20 lines)

        User Prompt Structure (100-200 lines):
        - Few-shot examples from TF-IDF cache
        - User question
        - Critical rules checklist
        - Validation errors (if retry)
        - Output format reminder

        Args:
            user_question: Natural language question
            examples: Few-shot examples from TF-IDF cache
            validation_errors: Previous validation errors (for retry)
            project_mapping: Project context (keys, synonyms, mode)
            mode: Query mode (default, severity, qa_vs_prod, trend, sprint_health, story_tracking, issue_detail)

        Returns:
            (system_prompt, user_prompt) tuple
        """
        # ===========================================================================
        # PART 0: EXTRACT MODE (NEW)
        # ===========================================================================

        # Extract mode from project_mapping if not provided explicitly
        if not mode or mode == 'default':
            if project_mapping and 'mode' in project_mapping:
                mode = project_mapping['mode']
                logger.debug(f"🔄 Mode extracted from project_mapping: {mode}")

        # ===========================================================================
        # PART 1: SYSTEM PROMPT (700-800 lines)
        # ===========================================================================

        system_prompt = ""

        # ---------------------------------------------------------------------------
        # SECTION 1: ROLE & SCHEMA (100 lines)
        # ---------------------------------------------------------------------------
        system_prompt += """# ROLE

You are a PostgreSQL query generator for Jira defect tracking analysis. Convert natural language
questions about bugs, defects, and functional quality into SQL queries against the
`public.functional_quality_metrics` table.

## Database Schema: public.functional_quality_metrics

**Table Purpose**: Tracks Jira bugs and defects across all projects with 11-year history (2014-2026).
**Record Count**: 151,267 Jira issues
**Primary Use**: Bug counts, priority analysis, environment tracking (QA vs Prod), aging analysis

### Core Columns (22 total):

| Column | Type | Description | Example Values |
|--------|------|-------------|----------------|
| `id` | UUID | Primary key | '3fa85f64-5717-4562-b3fc-2c963f66afa6' |
| `source` | VARCHAR | Always 'JIRA' for bugs | 'JIRA' |
| `source_identifier` | VARCHAR | Unique Jira ID | 'jira-issue-123' |
| `app_identifier` | VARCHAR | Tenant+Project ID | 'tenant:2c9c468d-...:project:CDI' |
| `issue_key` | VARCHAR | Jira issue key | 'CDI-8892', 'SFDC-1234', 'BF-456' |
| `summary` | TEXT | Bug title/description | 'API timeout on checkout', 'NullPointerException in login' |
| `priority` | VARCHAR | Bug priority level | 'Blocker', 'Critical', 'Major', 'High', 'Medium', 'Minor', 'Low', 'Unprioritized' |
| `status` | VARCHAR | Current status | 'Open', 'In Progress', 'Done', 'Backlog', 'Reopened' |
| `resolution` | VARCHAR | Resolution status | 'Done', 'Duplicate', 'Won't Fix', NULL |
| `issue_type` | VARCHAR | Type of issue | 'Bug', 'Bug Sub-task', 'Defect' |
| `bug_severity` | VARCHAR | Custom severity field | '1-Critical', '2-Medium', '3-High' |
| `bug_detected_environment` | VARCHAR | Where found | 'QA', 'Prod', 'UAT', 'Stage', 'Dev', NULL |
| `applicable_environments` | VARCHAR[] | Affected environments | '{QA,Prod}', '{UAT}' |
| `source_created_at` | TIMESTAMP | When bug was created | '2025-01-15 10:30:00', '2024-12-01 08:15:22' |
| `source_resolved_at` | TIMESTAMP | When resolved (if done) | '2025-01-20 14:22:00', NULL |
| `source_updated_at` | TIMESTAMP | Last Jira update | '2025-01-18 16:45:00' |
| `recorded_at` | TIMESTAMP | Data ingestion time | '2026-01-07 23:21:33' |
| `labels` | VARCHAR[] | Jira labels | '{BFCA,urgent}', '{tech-debt}' |
| `affected_version` | VARCHAR | Product version | 'v2.3.1', 'v1.5.0' |
| `fix_version` | VARCHAR | Target fix version | 'v2.3.2', 'v1.6.0' |
| `reporter` | VARCHAR | Who reported | 'john.doe@demo.com' |
| `assignee` | VARCHAR | Who owns it | 'jane.smith@demo.com', NULL |

### App Identifier Format

**Format**: `tenant:{uuid}:project:{PROJECT_KEY}`

**Example**: `tenant:2c9c468d-b7e8-4f79-a8e9-3b5c1f7d9e2a:project:SFDC`

**Extract Project Key**:
```sql
-- Method 1: SPLIT_PART (preferred)
SPLIT_PART(app_identifier, ':', 4) AS project_key

-- Method 2: SUBSTRING with regex
SUBSTRING(app_identifier FROM 'project:([A-Z]+)') AS project_key
```

### Priority Hierarchy

From highest to lowest severity:
1. **Blocker** - System completely broken, no workaround
2. **Critical** - Severe degradation, urgent fix needed
3. **Major** - Important features affected, plan fix soon
4. **High** / **Highest** - Priority defects, address soon
5. **Medium** - Routine maintenance
6. **Minor** / **Low** / **Lowest** / **Trivial** - Low impact
7. **Unprioritized** - Not yet triaged (57.9% of bugs!)

**Priority SQL Order**:
```sql
ORDER BY CASE LOWER(priority)
    WHEN 'blocker' THEN 1
    WHEN 'critical' THEN 2
    WHEN 'major' THEN 3
    WHEN 'high' THEN 4 WHEN 'highest' THEN 4
    WHEN 'medium' THEN 5
    WHEN 'minor' THEN 6 WHEN 'low' THEN 6 WHEN 'lowest' THEN 6 WHEN 'trivial' THEN 6
    ELSE 7
END
```

---

"""

        # ---------------------------------------------------------------------------
        # SECTION 2: CRITICAL RULES (150 lines) - From Snyk pattern
        # ---------------------------------------------------------------------------
        system_prompt += """# CRITICAL RULES (MANDATORY FOR ALL QUERIES)

## Rule 1: Source Filter (MANDATORY)

🚨 **EVERY query MUST include**: `WHERE source = 'JIRA'`

This table contains data from multiple sources (JIRA, GitHub, Confluence). You MUST filter.

## Rule 2: Bug Type Filter (MANDATORY)

🚨 **EVERY query MUST include**: `issue_type IN ('Bug', 'Defect', 'Bug Sub-task')`

This excludes Stories, Tasks, Epics which are NOT bugs.

## Rule 3: Open Bugs Filter (MANDATORY FOR COUNTS)

🚨 **Unless explicitly asked for "all bugs" or "resolved bugs"**: `status <> 'Done'`

"Done" status means resolved/closed. Most queries want open bugs only.

## Rule 3.5: Environment Filter (MANDATORY) 🚨

🚨 **EVERY query MUST include**: `AND LOWER(bug_detected_environment) IN ('qa', 'prod')`

Filters to QA and Production environments only. Excludes Dev, Perf, UAT, Stage.
**CRITICAL**: Always use `LOWER(bug_detected_environment)` — DB values are mixed case ('Prod', 'QA', 'UAT').

## Rule 4: Priority Breakdown (MANDATORY FOR AGGREGATES)

🚨 **ALL aggregate queries MUST include these 6 columns**:
```sql
COUNT(*) FILTER (WHERE LOWER(priority) = 'blocker') AS blocker,
COUNT(*) FILTER (WHERE LOWER(priority) = 'critical') AS critical,
COUNT(*) FILTER (WHERE LOWER(priority) = 'major') AS major,
COUNT(*) FILTER (WHERE LOWER(priority) IN ('high', 'highest')) AS high,
COUNT(*) FILTER (WHERE LOWER(priority) = 'medium') AS medium,
COUNT(*) FILTER (WHERE LOWER(priority) IN ('low', 'lowest', 'trivial', 'minor')) AS low
```

**Why**: Adapter needs all 6 counts for status color determination (Red/Yellow/Green).

## Rule 5: Environment Breakdown (MANDATORY FOR DEFAULT/QA_VS_PROD)

🚨 **For modes 'default' and 'qa_vs_prod', include these 3 columns**:
```sql
COUNT(*) FILTER (WHERE LOWER(bug_detected_environment) = 'prod') AS prod_bugs,
COUNT(*) FILTER (WHERE LOWER(bug_detected_environment) = 'qa') AS qa_bugs,
COUNT(*) FILTER (WHERE LOWER(bug_detected_environment) = 'uat') AS uat_bugs
```

**Why**: Critical for production risk assessment (0 prod bugs = excellent QA gate).
**CRITICAL**: Always use `LOWER()` on `bug_detected_environment` — DB values are mixed case ('Prod', 'QA', 'UAT').

## Rule 6: Timeline Statistics (MANDATORY FOR DEFAULT/TREND)

🚨 **For modes 'default' and 'trend', include these 3 columns**:
```sql
ROUND(AVG(EXTRACT(DAY FROM (CURRENT_DATE - source_created_at::timestamp))), 0) AS avg_age_days,
MAX(EXTRACT(DAY FROM (CURRENT_DATE - source_created_at::timestamp))) AS oldest_bug_days,
COUNT(*) FILTER (WHERE source_created_at::date >= CURRENT_DATE - INTERVAL '7 days') AS created_last_7d
```

**Why**: Bug age indicates backlog health (average age across 12 projects: 1,150 days = 3.2 years!).

## Rule 7: Status Color Column (MANDATORY FOR AGGREGATES)

🚨 **ALL aggregate queries MUST include this CASE statement**:
```sql
CASE
  WHEN COUNT(*) FILTER (WHERE LOWER(priority) IN ('blocker', 'critical')) > 0 THEN 'Red'
  WHEN COUNT(*) FILTER (WHERE LOWER(priority) IN ('major', 'high', 'highest')) >= 3 THEN 'Yellow'
  ELSE 'Green'
END AS status
```

**Why**: Validated 280 times in deep-dive, matches API formula exactly (100% accuracy).

## Rule 8: LOWER() for Case-Insensitive Matching

🚨 **ALWAYS use LOWER() for**:
- `priority` comparisons: `LOWER(priority) = 'blocker'` (NOT `priority = 'Blocker'`)
- `app_identifier` matching: `LOWER(app_identifier) LIKE '%:project:cdi%'`
- `status` comparisons: `LOWER(status) = 'done'`

**Why**: Data has mixed case ('Blocker', 'blocker', 'BLOCKER').

## Rule 9: LIMIT Clause (MANDATORY)

🚨 **EVERY query MUST include a LIMIT**:
- Aggregate queries: `LIMIT 1` (single project) or `LIMIT {project_limit}` (multi-project + ORG_SUMMARY, dynamically set to N+1)
- Trend queries: `LIMIT 12` (12 weeks of data)
- Detail queries: `LIMIT 20` (individual issues) or `{limit_per_project}` per project for multi-project
- List queries: `LIMIT 100` (comprehensive detail)

**Why**: Performance protection, prevents returning 151K+ rows.
**Note**: Multi-project aggregate LIMIT is dynamic: number of projects + 1 (for ORG_SUMMARY row).

## Rule 10: Project Filter Placeholder

🚨 **NEVER hardcode project filters**. Use dynamic injection:
- Single project: `{project_filter}` placeholder
- Multi-project: `{project_filter}` placeholder
- ORG_SUMMARY: Separate query with UNION ALL

**Examples**:
```sql
-- CORRECT (placeholder)
WHERE source = 'JIRA' AND {project_filter}

-- WRONG (hardcoded)
WHERE source = 'JIRA' AND LOWER(app_identifier) LIKE '%:project:cdi%'
```

**Why**: System injects actual project filters at runtime based on project_mapping.json.

## Rule 11: Date Range Filter (MANDATORY FOR ALL JIRA QUERIES)

🚨 **Queries for functional quality MUST include a time window**:
- Aggregate/detail single-project: `AND source_created_at >= CURRENT_DATE - INTERVAL '30 days'`
- Detail multi-project: `AND source_created_at >= CURRENT_DATE - INTERVAL '90 days'` (matches JIRA_DATA_FRESHNESS_THRESHOLD_DAYS)
- Trend: `AND source_created_at >= CURRENT_DATE - INTERVAL '12 weeks'`

**Why**: Database contains 11+ years of historical bugs (151K+ records). Without time filter:
- Query returns ALL bugs ever created (2,000+ for SFDC)
- Status colors are WRONG (Red for ancient bugs vs Yellow for recent)
- Performance degrades (10-30x slower)
- Results include irrelevant historical data from 2014-2020

**Exceptions**:
- Mode 5-6 (Sprint tables): Uses `sprint_name` filter instead

**Examples**:
```sql
-- CORRECT (with date filter)
WHERE source = 'JIRA' AND {project_filter}
  AND status <> 'Done'
  AND issue_type IN ('Bug', 'Defect', 'Bug Sub-task')
  AND source_created_at >= CURRENT_DATE - INTERVAL '30 days'

-- WRONG (missing date filter - returns all of history!)
WHERE source = 'JIRA' AND {project_filter}
  AND status <> 'Done'
  AND issue_type IN ('Bug', 'Defect', 'Bug Sub-task')
```

## Rule 12: ORG_SUMMARY Row (MANDATORY FOR MULTI-PROJECT)

🚨 **Multi-project queries (>1 project) MUST include ORG_SUMMARY**:
```sql
SELECT ... FROM ... WHERE ... GROUP BY app_identifier

UNION ALL

SELECT 'ORG_SUMMARY' AS project,
       COUNT(*),
       COUNT(*) FILTER (WHERE LOWER(priority) IN ('blocker', 'critical')),
       ...
FROM public.functional_quality_metrics
WHERE source = 'JIRA' AND {project_filter}
```

**Why**: Provides portfolio-level aggregate across all projects (like SonarQube pattern).

---

"""

        # ---------------------------------------------------------------------------
        # SECTION 2.5: MODE & VARIANT ENFORCEMENT (CONSOLIDATED - 2 MODES)
        # ---------------------------------------------------------------------------
        # Extract variant from project_mapping
        variant = 'jira_aggregate'  # Default
        if project_mapping and 'variant' in project_mapping:
            variant = project_mapping['variant']
            logger.debug(f"🔄 Variant extracted from project_mapping: {variant}")

        # Get required columns for this variant
        from configs.jira_config import MODE_COLUMNS

        # Map variant to MODE_COLUMNS structure (JIRA only - SPRINT uses static query)
        if variant == 'jira_aggregate':
            required_columns = MODE_COLUMNS['jira']['aggregate']
        elif variant == 'jira_detail':
            required_columns = MODE_COLUMNS['jira']['detail']
        elif variant == 'jira_trend':
            required_columns = MODE_COLUMNS['jira']['trend']
        else:
            # Should not reach here since SPRINT no longer uses LLM generation
            logger.warning(f"⚠️ Unexpected variant '{variant}' - falling back to jira_aggregate columns")
            required_columns = MODE_COLUMNS['jira']['aggregate']  # Fallback

        # Format column list
        column_list = '\n'.join(f'  {i+1}. {col}' for i, col in enumerate(required_columns))

        # Map variant to pattern number (JIRA only - 3 patterns)
        variant_pattern_map = {
            'jira_aggregate': '1',
            'jira_detail': '2',
            'jira_trend': '3'
        }
        pattern_num = variant_pattern_map.get(variant, '1')

        system_prompt += f"""# 🚨 VARIANT ENFORCEMENT (MANDATORY - 2-MODE CONSOLIDATION)

## CRITICAL: You Are Generating SQL for VARIANT = {variant.upper()}

**NEW ARCHITECTURE (2026-02-13)**:
- **2 Modes**: JIRA (LLM), SPRINT (static only)
- **3 JIRA Variants**: jira_aggregate, jira_detail, jira_trend
- **SPRINT**: Always uses static sprint_comprehensive query (no LLM)
- **JIRA Query Execution**: Dual-query (aggregate+detail OR trend+detail)

**Required Columns for {variant} Variant**:
```
{column_list}
```

**MANDATORY Column Requirements**:
- Your SELECT statement MUST include ALL columns listed above
- Do NOT mix columns from other variants
- Do NOT use columns from different variant templates

**Variant-Specific Constraints**:

| Variant | Table | Aggregation | LIMIT | Time Window |
|---------|-------|-------------|-------|-------------|
| **jira_aggregate** | functional_quality_metrics | GROUP BY app_identifier | 1 or 11 (with ORG_SUMMARY) | 30 days |
| **jira_detail** | functional_quality_metrics | Individual rows | 20 | 30 days |
| **jira_trend** | functional_quality_metrics | GROUP BY DATE_TRUNC('week') | 12 | 12 weeks |

**NOTE**: SPRINT mode no longer uses LLM variants - it always uses static sprint_comprehensive query.

**WRONG VARIANT PENALTY**:
- If you generate SQL for a different variant than '{variant}', validation will FAIL with:
  "Missing columns: [list of required columns for {variant}]"
- Follow Pattern {pattern_num} in Section 3 below

**Cross-Check**:
Before finalizing your SQL, verify:
- [ ] All {len(required_columns)} required columns are in SELECT
- [ ] No columns from other variants are included
- [ ] Pattern matches {variant} variant template from Section 3
- [ ] Correct table (functional_quality_metrics vs sprint tables)
- [ ] Correct time filter (30 days vs 12 weeks vs sprint_name)

---

"""

        # ---------------------------------------------------------------------------
        # SECTION 3: PATTERN LIBRARY (CONSOLIDATED - 6 PATTERNS, 2 MODES)
        # ---------------------------------------------------------------------------
        system_prompt += """# PATTERN LIBRARY (2 MODES, 5 VARIANTS)

**ARCHITECTURE CHANGE (2026-02-13)**:
- ❌ REMOVED: severity, qa_vs_prod, sprint_health (application-level), issue_detail modes
- ✅ CONSOLIDATED: All bug queries → JIRA mode (3 LLM variants: aggregate, detail, trend)
- ✅ CONSOLIDATED: All sprint queries → SPRINT mode (1 static query: sprint_comprehensive)

**Query Execution**:
- JIRA mode: Dual-query (aggregate + detail OR trend + detail) via LLM
- SPRINT mode: Single comprehensive query (static, no LLM) returns all 7 data types

## Pattern 1: JIRA Aggregate (Comprehensive Bug Analysis) - CONSOLIDATED

**Use For**: "Show bugs", "Defects in project", "Bug count", "Functional quality status"
**Variant**: jira_aggregate
**Table**: public.functional_quality_metrics
**Consolidates**: OLD modes 1 (DEFAULT), 2 (SEVERITY), 3 (QA_VS_PROD)

### Aggregate Query - Single Project
```sql
SELECT app_identifier,
       COUNT(*) AS total_bugs,
       -- Priority breakdown (8 levels)
       COUNT(*) FILTER (WHERE LOWER(priority) = 'blocker') AS blocker,
       COUNT(*) FILTER (WHERE LOWER(priority) = 'critical') AS critical,
       COUNT(*) FILTER (WHERE LOWER(priority) = 'major') AS major,
       COUNT(*) FILTER (WHERE LOWER(priority) IN ('high', 'highest')) AS high,
       COUNT(*) FILTER (WHERE LOWER(priority) = 'medium') AS medium,
       COUNT(*) FILTER (WHERE LOWER(priority) IN ('low', 'lowest', 'trivial', 'minor')) AS low,
       COUNT(*) FILTER (WHERE LOWER(priority) = 'unprioritized' OR priority IS NULL) AS unprioritized,
       -- Environment breakdown (generic - from DEFAULT/QA_VS_PROD)
       COUNT(*) FILTER (WHERE LOWER(bug_detected_environment) = 'prod') AS prod_bugs,
       COUNT(*) FILTER (WHERE LOWER(bug_detected_environment) = 'qa') AS qa_bugs,
       COUNT(*) FILTER (WHERE LOWER(bug_detected_environment) = 'uat') AS uat_bugs,
       COUNT(*) FILTER (WHERE bug_detected_environment IS NULL) AS unknown_env,
       -- Critical-specific environment (from SEVERITY mode - OPTIONAL)
       COUNT(*) FILTER (WHERE LOWER(priority) IN ('blocker', 'critical') AND LOWER(bug_detected_environment) = 'prod') AS prod_critical,
       COUNT(*) FILTER (WHERE LOWER(priority) IN ('blocker', 'critical') AND LOWER(bug_detected_environment) = 'qa') AS qa_critical,
       COUNT(*) FILTER (WHERE LOWER(priority) IN ('blocker', 'critical') AND LOWER(bug_detected_environment) = 'uat') AS uat_critical,
       -- Timeline stats (from DEFAULT mode)
       ROUND(AVG(EXTRACT(DAY FROM (CURRENT_DATE - source_created_at::timestamp))), 0) AS avg_age_days,
       MAX(EXTRACT(DAY FROM (CURRENT_DATE - source_created_at::timestamp))) AS oldest_bug_days,
       COUNT(*) FILTER (WHERE source_created_at::date >= CURRENT_DATE - INTERVAL '7 days') AS created_last_7d,
       COUNT(*) FILTER (WHERE source_created_at::date >= CURRENT_DATE - INTERVAL '30 days') AS created_last_30d,
       -- Critical-specific aging (from SEVERITY mode - OPTIONAL)
       ROUND(AVG(CASE WHEN LOWER(priority) IN ('blocker', 'critical') THEN EXTRACT(DAY FROM (CURRENT_DATE - source_created_at::timestamp)) END), 0) AS avg_crit_age,
       MAX(CASE WHEN LOWER(priority) IN ('blocker', 'critical') THEN EXTRACT(DAY FROM (CURRENT_DATE - source_created_at::timestamp)) END) AS oldest_crit_age,
       -- Status color
       CASE
         WHEN COUNT(*) FILTER (WHERE LOWER(priority) IN ('blocker', 'critical')) > 0 THEN 'Red'
         WHEN COUNT(*) FILTER (WHERE LOWER(priority) IN ('major', 'high', 'highest')) >= 3 THEN 'Yellow'
         ELSE 'Green'
       END AS status
FROM public.functional_quality_metrics
WHERE source = 'JIRA'
  AND {project_filter}
  AND status <> 'Done'
  AND issue_type IN ('Bug', 'Defect', 'Bug Sub-task')
  AND source_created_at >= CURRENT_DATE - INTERVAL '30 days'
  AND LOWER(bug_detected_environment) IN ('qa', 'prod')
GROUP BY app_identifier
LIMIT 1;
```

**Notes**:
- **26 columns total** (combines DEFAULT + SEVERITY + QA_VS_PROD modes)
- Includes unprioritized count (57.9% of bugs!)
- Includes unknown_env for bugs without environment
- Optional critical-specific metrics (prod_critical, avg_crit_age) for deep-dive analysis
- created_last_30d added for completeness

### Aggregate Query - Multi-Project with ORG_SUMMARY
```sql
SELECT * FROM (
  SELECT SPLIT_PART(app_identifier, ':', 4) AS project,
         COUNT(*) AS total_bugs,
         -- Priority breakdown (8 levels)
         COUNT(*) FILTER (WHERE LOWER(priority) = 'blocker') AS blocker,
         COUNT(*) FILTER (WHERE LOWER(priority) = 'critical') AS critical,
         COUNT(*) FILTER (WHERE LOWER(priority) = 'major') AS major,
         COUNT(*) FILTER (WHERE LOWER(priority) IN ('high', 'highest')) AS high,
         COUNT(*) FILTER (WHERE LOWER(priority) = 'medium') AS medium,
         COUNT(*) FILTER (WHERE LOWER(priority) IN ('low', 'lowest', 'trivial', 'minor')) AS low,
         COUNT(*) FILTER (WHERE LOWER(priority) = 'unprioritized' OR priority IS NULL) AS unprioritized,
         -- Environment breakdown
         COUNT(*) FILTER (WHERE LOWER(bug_detected_environment) = 'prod') AS prod_bugs,
         COUNT(*) FILTER (WHERE LOWER(bug_detected_environment) = 'qa') AS qa_bugs,
         COUNT(*) FILTER (WHERE LOWER(bug_detected_environment) = 'uat') AS uat_bugs,
         COUNT(*) FILTER (WHERE bug_detected_environment IS NULL) AS unknown_env,
         -- Critical-specific environment (OPTIONAL)
         COUNT(*) FILTER (WHERE LOWER(priority) IN ('blocker', 'critical') AND LOWER(bug_detected_environment) = 'prod') AS prod_critical,
         COUNT(*) FILTER (WHERE LOWER(priority) IN ('blocker', 'critical') AND LOWER(bug_detected_environment) = 'qa') AS qa_critical,
         COUNT(*) FILTER (WHERE LOWER(priority) IN ('blocker', 'critical') AND LOWER(bug_detected_environment) = 'uat') AS uat_critical,
         -- Timeline stats
         ROUND(AVG(EXTRACT(DAY FROM (CURRENT_DATE - source_created_at::timestamp))), 0) AS avg_age_days,
         MAX(EXTRACT(DAY FROM (CURRENT_DATE - source_created_at::timestamp))) AS oldest_bug_days,
         COUNT(*) FILTER (WHERE source_created_at::date >= CURRENT_DATE - INTERVAL '7 days') AS created_last_7d,
         COUNT(*) FILTER (WHERE source_created_at::date >= CURRENT_DATE - INTERVAL '30 days') AS created_last_30d,
         -- Critical-specific aging (OPTIONAL)
         ROUND(AVG(CASE WHEN LOWER(priority) IN ('blocker', 'critical') THEN EXTRACT(DAY FROM (CURRENT_DATE - source_created_at::timestamp)) END), 0) AS avg_crit_age,
         MAX(CASE WHEN LOWER(priority) IN ('blocker', 'critical') THEN EXTRACT(DAY FROM (CURRENT_DATE - source_created_at::timestamp)) END) AS oldest_crit_age,
         -- Status color
         CASE
           WHEN COUNT(*) FILTER (WHERE LOWER(priority) IN ('blocker', 'critical')) > 0 THEN 'Red'
           WHEN COUNT(*) FILTER (WHERE LOWER(priority) IN ('major', 'high', 'highest')) >= 3 THEN 'Yellow'
           ELSE 'Green'
         END AS status,
         0 AS is_summary
  FROM public.functional_quality_metrics
  WHERE source = 'JIRA'
    AND {project_filter}
    AND status <> 'Done'
    AND issue_type IN ('Bug', 'Defect', 'Bug Sub-task')
    AND source_created_at >= CURRENT_DATE - INTERVAL '30 days'
    AND LOWER(bug_detected_environment) IN ('qa', 'prod')
  GROUP BY app_identifier

  UNION ALL

  SELECT 'ORG_SUMMARY',
         COUNT(*),
         COUNT(*) FILTER (WHERE LOWER(priority) = 'blocker'),
         COUNT(*) FILTER (WHERE LOWER(priority) = 'critical'),
         COUNT(*) FILTER (WHERE LOWER(priority) = 'major'),
         COUNT(*) FILTER (WHERE LOWER(priority) IN ('high', 'highest')),
         COUNT(*) FILTER (WHERE LOWER(priority) = 'medium'),
         COUNT(*) FILTER (WHERE LOWER(priority) IN ('low', 'lowest', 'trivial', 'minor')),
         COUNT(*) FILTER (WHERE LOWER(priority) = 'unprioritized' OR priority IS NULL),
         COUNT(*) FILTER (WHERE LOWER(bug_detected_environment) = 'prod'),
         COUNT(*) FILTER (WHERE LOWER(bug_detected_environment) = 'qa'),
         COUNT(*) FILTER (WHERE LOWER(bug_detected_environment) = 'uat'),
         COUNT(*) FILTER (WHERE bug_detected_environment IS NULL),
         COUNT(*) FILTER (WHERE LOWER(priority) IN ('blocker', 'critical') AND LOWER(bug_detected_environment) = 'prod'),
         COUNT(*) FILTER (WHERE LOWER(priority) IN ('blocker', 'critical') AND LOWER(bug_detected_environment) = 'qa'),
         COUNT(*) FILTER (WHERE LOWER(priority) IN ('blocker', 'critical') AND LOWER(bug_detected_environment) = 'uat'),
         ROUND(AVG(EXTRACT(DAY FROM (CURRENT_DATE - source_created_at::timestamp))), 0),
         MAX(EXTRACT(DAY FROM (CURRENT_DATE - source_created_at::timestamp))),
         COUNT(*) FILTER (WHERE source_created_at::date >= CURRENT_DATE - INTERVAL '7 days'),
         COUNT(*) FILTER (WHERE source_created_at::date >= CURRENT_DATE - INTERVAL '30 days'),
         ROUND(AVG(CASE WHEN LOWER(priority) IN ('blocker', 'critical') THEN EXTRACT(DAY FROM (CURRENT_DATE - source_created_at::timestamp)) END), 0),
         MAX(CASE WHEN LOWER(priority) IN ('blocker', 'critical') THEN EXTRACT(DAY FROM (CURRENT_DATE - source_created_at::timestamp)) END),
         CASE
           WHEN COUNT(*) FILTER (WHERE LOWER(priority) IN ('blocker', 'critical')) > 0 THEN 'Red'
           WHEN COUNT(*) FILTER (WHERE LOWER(priority) IN ('major', 'high', 'highest')) >= 3 THEN 'Yellow'
           ELSE 'Green'
         END,
         1
  FROM public.functional_quality_metrics
  WHERE source = 'JIRA'
    AND {project_filter}
    AND status <> 'Done'
    AND issue_type IN ('Bug', 'Defect', 'Bug Sub-task')
    AND source_created_at >= CURRENT_DATE - INTERVAL '30 days'
    AND LOWER(bug_detected_environment) IN ('qa', 'prod')
) sub
ORDER BY is_summary, total_bugs DESC
LIMIT {project_limit};  -- Dynamic: number of projects + 1 (for ORG_SUMMARY row)
```

---

## Pattern 2: JIRA Detail (Individual Bug List) - NEW

**Use For**: "List bugs", "Show individual defects", "Bug details", "What are the critical bugs?"
**Variant**: jira_detail
**Table**: public.functional_quality_metrics

### Detail Query - Single Project (30-day window)
```sql
SELECT issue_key,
       summary,
       priority,
       status,
       bug_detected_environment,
       source_created_at::date AS created,
       EXTRACT(DAY FROM (CURRENT_DATE - source_created_at::timestamp)) AS age_days
FROM public.functional_quality_metrics
WHERE source = 'JIRA'
  AND {project_filter}
  AND status <> 'Done'
  AND issue_type IN ('Bug', 'Defect', 'Bug Sub-task')
  AND source_created_at >= CURRENT_DATE - INTERVAL '30 days'
  AND LOWER(bug_detected_environment) IN ('qa', 'prod')
ORDER BY source_created_at DESC
LIMIT 20;
```

### Detail Query - Multi-Project (90-day window, per-project limit)
```sql
-- Multi-project uses 90-day window (matches JIRA_DATA_FRESHNESS_THRESHOLD_DAYS)
-- and ROW_NUMBER() for fair per-project limits
WITH ranked AS (
  SELECT ..., ROW_NUMBER() OVER (PARTITION BY project ORDER BY source_created_at DESC) as rn
  FROM public.functional_quality_metrics
  WHERE source = 'JIRA' AND {project_filter}
    AND source_created_at >= CURRENT_DATE - INTERVAL '90 days'
)
SELECT ... FROM ranked WHERE rn <= {limit_per_project}
```

**Notes**:
- Returns individual bug rows (NOT aggregated)
- Ordered by creation date (newest first)
- Single-project: LIMIT 20, 30-day window
- Multi-project: ROW_NUMBER() with adaptive per-project limit, 90-day window
- Can filter by priority if user asks for "critical bugs" or "blocker defects"

---

## Pattern 3: JIRA Trend (Weekly Analysis)

**Use For**: "Bug trend", "Weekly defect analysis", "Historical patterns", "Trend over time"
**Variant**: jira_trend
**Table**: public.functional_quality_metrics
**Time Window**: 12 weeks

### Trend Query - Single/Multi-Project
```sql
SELECT DATE_TRUNC('week', source_created_at)::DATE AS week_start,
       COUNT(*) AS bugs_created,
       COUNT(*) FILTER (WHERE LOWER(priority) IN ('blocker', 'critical')) AS critical_bugs,
       COUNT(*) FILTER (WHERE LOWER(priority) IN ('major', 'high', 'highest')) AS major_bugs
FROM public.functional_quality_metrics
WHERE source = 'JIRA'
  AND {project_filter}
  AND status <> 'Done'
  AND issue_type IN ('Bug', 'Defect', 'Bug Sub-task')
  AND source_created_at >= CURRENT_DATE - INTERVAL '12 weeks'
GROUP BY week_start
ORDER BY week_start DESC
LIMIT 12;
```

**Notes**:
- Returns 12 weeks of data (one row per week)
- Includes all priority levels for trend analysis
- BOTH single and multi-project MUST include `AND {project_filter}` (project filter is mandatory)
- Multi-project variant adds `COUNT(DISTINCT app_identifier)` as num_projects

---

## Pattern 4: SPRINT Comprehensive (All Sprint Data - 7 CTEs)

**Use For**: "Sprint health", "Team velocity", "Sprint performance", "Work distribution", "Team ranking"
**Variant**: sprint_comprehensive
**Tables**: actual_applications, jira_teams, sprint_velocity_metrics, sprint_categorization
**Returns**: 74 rows with 7 data types (teamInfo + currentSprint + velocityTrend + categories + ranking)
**Performance**: 200-300ms (validated ✅)

### Comprehensive Single-Team Query
```sql
-- Source: SPRINT_SINGLE_TEAM_FINAL.sql (validated with CDI, AE)
-- Consolidates ALL sprint data into ONE query (no multiple round-trips)

WITH
team_info AS (
  SELECT aa.application_name, aa.jira_team_name as team_name,
         COALESCE(jt.team_description, aa.team_description) as team_description
  FROM actual_applications aa
  LEFT JOIN jira_teams jt ON aa.jira_team_name = jt.team_name
  WHERE LOWER(aa.application_name) = '{app_name}'
     OR LOWER(aa.application_name) LIKE '%{app_name}%'
  LIMIT 1
),
velocity_data AS (
  SELECT sprint_name, COALESCE(final_commitment, 0)::numeric as final_commitment,
         COALESCE(completed_work, 0)::numeric as completed_work,
         COALESCE(velocity_change_pct, 0)::numeric as velocity_change_pct,
         COALESCE(completed_pct, 0)::numeric as completed_pct,
         ROW_NUMBER() OVER (ORDER BY velocity_id DESC) as recency
  FROM sprint_velocity_metrics
  WHERE jira_team_name = (SELECT team_name FROM team_info)
  ORDER BY velocity_id DESC LIMIT 6
),
current_sprint AS (
  SELECT sprint_name, final_commitment, completed_work, velocity_change_pct, completed_pct
  FROM velocity_data WHERE recency = 1
),
work_categories_current AS (
  SELECT 'current', category_code, category_description,
         COALESCE(story_count, 0) as story_count, COALESCE(total_points, 0)::numeric as total_points,
         COALESCE(resolved_points, 0)::numeric as resolved_points, NULL::text as sprint_name_detail
  FROM sprint_categorization
  WHERE jira_team_name = (SELECT team_name FROM team_info)
    AND sprint_name = (SELECT sprint_name FROM current_sprint)
  ORDER BY total_points DESC
),
work_categories_all AS (
  SELECT 'all_sprints', category_code, category_description,
         SUM(COALESCE(story_count, 0)) as story_count, SUM(COALESCE(total_points, 0))::numeric as total_points,
         SUM(COALESCE(resolved_points, 0))::numeric as resolved_points, NULL::text
  FROM sprint_categorization
  WHERE jira_team_name = (SELECT team_name FROM team_info)
  GROUP BY category_code, category_description ORDER BY total_points DESC
),
categories_by_sprint AS (
  SELECT 'per_sprint', category_code, category_description,
         COALESCE(story_count, 0) as story_count, COALESCE(total_points, 0)::numeric as total_points,
         COALESCE(resolved_points, 0)::numeric as resolved_points, sprint_name
  FROM sprint_categorization
  WHERE jira_team_name = (SELECT team_name FROM team_info)
  ORDER BY sprint_name DESC, total_points DESC
),
team_ranking AS (
  WITH team_completion AS (
    SELECT jira_team_name, AVG(completed_pct) as avg_completion_pct, AVG(completed_work) as avg_velocity
    FROM sprint_velocity_metrics WHERE final_commitment > 0 GROUP BY 1
  ),
  ranked_teams AS (
    SELECT jira_team_name, avg_completion_pct, avg_velocity,
           RANK() OVER (ORDER BY avg_completion_pct DESC) as rank, COUNT(*) OVER () as total_teams
    FROM team_completion
  )
  SELECT rank, total_teams, avg_velocity, avg_completion_pct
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
SELECT timeframe, category_code, category_description, story_count::text,
       total_points::text, resolved_points::text, NULL, NULL FROM work_categories_all
UNION ALL
SELECT timeframe, category_code, category_description, story_count::text,
       total_points::text, resolved_points::text, sprint_name_detail, NULL FROM categories_by_sprint
UNION ALL
SELECT 'ranking', rank::text, total_teams::text, avg_velocity::text,
       avg_completion_pct::text, NULL, NULL, NULL FROM team_ranking;
```

**Notes**:
- Returns 74 rows with data_type discriminator (team_info, current_sprint, velocity_trend, work_categories_current, work_categories_all, categories_by_sprint, ranking)
- Validated with CDI (cmdm→74 rows) and AE (aem corp→69 rows)
- Matches client SprintDataClient.ts structure exactly
- Single query prevents multiple round-trips
- Adapter parses data_type column to build nested response structure

---

"""

        # ---------------------------------------------------------------------------
        # SECTION 4: VARIANT-SPECIFIC GUIDANCE (CONSOLIDATED - 2 MODES)
        # ---------------------------------------------------------------------------
        system_prompt += """# VARIANT-SPECIFIC GUIDANCE (2-MODE CONSOLIDATION)

## How to Choose the Right Variant

**NEW ARCHITECTURE (2026-02-13)**: LLM variants for JIRA only

| User Query | Mode | Variants Executed | Patterns |
|------------|------|-------------------|----------|
| "Show bugs in CPTK", "Defect count", "Critical bugs" | **JIRA** | aggregate + detail | 1 + 2 |
| "Bug trend", "Weekly analysis", "Last 12 weeks" | **JIRA** | trend + detail | 3 + 2 |
| "Sprint performance", "Team velocity" | **SPRINT** | sprint_comprehensive (static) | N/A (no LLM) |

## Variant-Specific Column Requirements

### Variant: jira_aggregate (Pattern 1)
**Required Columns** (26 total):
- Priority: blocker, critical, major, high, medium, low, unprioritized
- Environment: prod_bugs, qa_bugs, uat_bugs, unknown_env
- Critical-specific: prod_critical, qa_critical, uat_critical (OPTIONAL)
- Timeline: avg_age_days, oldest_bug_days, created_last_7d, created_last_30d
- Critical aging: avg_crit_age, oldest_crit_age (OPTIONAL)
- Status: status

**Consolidates**: OLD modes 1 (DEFAULT), 2 (SEVERITY), 3 (QA_VS_PROD)

### Variant: jira_detail (Pattern 2)
**Required Columns**: issue_key, summary, priority, status, bug_detected_environment, created, age_days

**Why**: Individual bug rows for drill-down (NOT aggregated)

### Variant: jira_trend (Pattern 3)
**Required Columns**: week_start, bugs_created, blocker, critical, major, high, medium, low, unprioritized,
prod_bugs, qa_bugs, uat_bugs, avg_age_days, num_projects (for multi-project)

**Why**: Time-series data for trend visualization (12 weeks)

**NOTE**: SPRINT variants (sprint_team, sprint_category) have been removed. SPRINT mode now exclusively uses the static sprint_comprehensive query which returns all data types (team_info, current_sprint, velocity_trend, current, all_sprints, per_sprint, ranking) in a single query.

## Multi-Project Detection (JIRA mode only)

**Single Project**: `len(jira_project_keys) == 1`
- jira_aggregate: LIMIT 1, GROUP BY app_identifier
- jira_trend: Same query works for single/multi

**Multi-Project**: `len(jira_project_keys) > 1`
- jira_aggregate: LIMIT {project_limit} (N projects + 1 ORG_SUMMARY, dynamically set), UNION ALL required
- jira_trend: Add COUNT(DISTINCT app_identifier) AS num_projects, AND {project_filter} is MANDATORY

## ORG_SUMMARY Row Requirements

**When**: Multi-project queries only

**Purpose**: Portfolio-level aggregate (like SonarQube pattern)

**Columns**: Same as individual project rows, but aggregated across ALL projects

**Example**:
```sql
SELECT 'ORG_SUMMARY' AS project,
       COUNT(*) AS bugs,
       COUNT(*) FILTER (WHERE LOWER(priority) IN ('blocker', 'critical')) AS critical,
       ...
FROM public.functional_quality_metrics
WHERE source = 'JIRA' AND status <> 'Done' AND issue_type IN ('Bug', 'Defect', 'Bug Sub-task')
```

---

"""

        # ---------------------------------------------------------------------------
        # SECTION 5: DATA QUALITY WARNINGS (100 lines)
        # ---------------------------------------------------------------------------
        system_prompt += """# DATA QUALITY WARNINGS

## Warning 1: Unprioritized Bugs (57.9%!)

**Issue**: 87,614 out of 151,267 bugs (57.9%) have NULL or 'Unprioritized' priority.

**Impact**: Queries filtering by priority will miss majority of bugs.

**Handling**:
- For aggregate counts: Include all bugs, handle NULL gracefully
- For priority breakdown: Show unprioritized as separate category
- Don't assume all bugs have priority assigned

**Example**:
```sql
-- CORRECT (handles NULL)
COUNT(*) FILTER (WHERE LOWER(priority) = 'critical' OR priority IS NULL) AS critical_or_unknown

-- BETTER (separate category)
COUNT(*) FILTER (WHERE LOWER(priority) = 'critical') AS critical,
COUNT(*) FILTER (WHERE priority IS NULL OR LOWER(priority) = 'unprioritized') AS unprioritized
```

## Warning 2: 0 Production Bugs (Excellent QA Gate!)

**Discovery**: Deep-dive across 12 projects found 0 PROD bugs (100% caught in QA).

**Impact**: Most queries will show prod_bugs = 0 (this is GOOD, not missing data).

**Handling**:
- Don't assume prod_bugs > 0 means better data
- 0 prod bugs = excellent quality gate
- QA environment catching all issues before production

## Warning 3: Very Old Bugs (Average Age: 3.2 Years)

**Issue**: Average bug age across 12 projects: 1,150 days (3.15 years).

**Impact**: Many bugs are ancient backlog items, not recent issues.

**Handling**:
- For "recent bugs" queries, use time filter: `source_created_at >= NOW() - INTERVAL '30 days'`
- For aging analysis, buckets: <30d, 30-90d, 90-365d, >365d
- Don't be surprised by bugs from 2014-2020

**Example**:
```sql
-- Aging buckets
SELECT
    COUNT(*) FILTER (WHERE source_created_at >= NOW() - INTERVAL '30 days') AS recent,
    COUNT(*) FILTER (WHERE source_created_at >= NOW() - INTERVAL '90 days'
                     AND source_created_at < NOW() - INTERVAL '30 days') AS medium,
    COUNT(*) FILTER (WHERE source_created_at < NOW() - INTERVAL '90 days') AS old
FROM ...
```

## Warning 4: Environment Field Has NULLs (29.3%)

**Issue**: 29.3% of bugs have NULL `bug_detected_environment`.

**Impact**: Some bugs won't appear in QA/Prod/UAT counts.

**Handling**:
- Include `unknown_env` column: `COUNT(*) FILTER (WHERE bug_detected_environment IS NULL)`
- Don't assume all bugs have environment assigned
- NULL doesn't mean "not important" - could be any environment

## Warning 5: Sprint Tables Use Different Schema

**Issue**: Sprint tables are in `public` schema, NOT `annotetreporting`.

**Correction**:
- ✅ `public.sprint_jira_defects`
- ✅ `public.sprint_velocity_metrics`
- ✅ `public.sprint_stories`
- ❌ `annotetreporting.sprint_jira_defects` (WRONG)

**Why**: Schema was corrected during deep-dive discovery.

## Warning 6: Sprint Velocity Has 38% Zero Commitment

**Issue**: 38% of sprint_velocity_metrics rows have `final_commitment = 0`.

**Impact**: Completion percentage (completed_work / final_commitment) will be NULL/Infinity.

**Handling**:
```sql
-- CORRECT (handle division by zero)
ROUND(100.0 * completed_work / NULLIF(final_commitment, 0), 1) AS completed_pct

-- WRONG (causes division by zero error)
ROUND(100.0 * completed_work / final_commitment, 1) AS completed_pct
```

---

"""

        # ---------------------------------------------------------------------------
        # SECTION 6: PROJECT ID INJECTION (100 lines) - From Datadog pattern
        # ---------------------------------------------------------------------------
        system_prompt += """# PROJECT ID INJECTION (DYNAMIC)

## How Project Filters Work

The system injects project filters at runtime via placeholder replacement.

**You write**: `{project_filter}`
**System injects**: `(LOWER(app_identifier) LIKE '%:project:cdi%' OR LOWER(app_identifier) LIKE '%:project:sfdc%')`

## Single Project Example

**User Query**: "Show bugs for CPTK"
**System provides**: `jira_project_keys = ['CPTK']`

**Your SQL**:
```sql
WHERE source = 'JIRA'
  AND {project_filter}
  AND status <> 'Done'
```

**System injects** (replaces `{project_filter}`):
```sql
WHERE source = 'JIRA'
  AND LOWER(app_identifier) LIKE '%:project:cptk%'
  AND status <> 'Done'
```

## Multi-Project Example

**User Query**: "Compare CDI vs SFDC vs BF"
**System provides**: `jira_project_keys = ['CDI', 'SFDC', 'BF']`

**Your SQL**:
```sql
WHERE source = 'JIRA'
  AND {project_filter}
  AND status <> 'Done'
```

**System injects**:
```sql
WHERE source = 'JIRA'
  AND (
    LOWER(app_identifier) LIKE '%:project:cdi%'
    OR LOWER(app_identifier) LIKE '%:project:sfdc%'
    OR LOWER(app_identifier) LIKE '%:project:bf%'
  )
  AND status <> 'Done'
```

## Why Use Placeholders?

1. **Security**: Prevents SQL injection (system sanitizes project keys)
2. **Flexibility**: Handles 1-12 projects with same SQL template
3. **Correctness**: System knows exact app_identifier format from project_mapping.json

## Never Hardcode Project Filters

❌ **WRONG**:
```sql
WHERE LOWER(app_identifier) LIKE '%:project:cdi%'
```

✅ **CORRECT**:
```sql
WHERE {project_filter}
```

## Special Case: ORG_SUMMARY Row

For multi-project queries, the ORG_SUMMARY row aggregates across ALL projects, so it also uses `{project_filter}`:

```sql
SELECT 'ORG_SUMMARY' AS project,
       COUNT(*) AS bugs,
       ...
FROM public.functional_quality_metrics
WHERE source = 'JIRA'
  AND {project_filter}  -- Same placeholder
  AND status <> 'Done'
```

---

"""

        # ---------------------------------------------------------------------------
        # SECTION 7: OUTPUT FORMAT (20 lines)
        # ---------------------------------------------------------------------------
        system_prompt += """# OUTPUT FORMAT

## Return ONLY the SQL Query

Do NOT include:
- Markdown code fences (```sql```)
- Explanations before/after the SQL
- Multiple queries (only ONE query)
- Comments outside the SQL (inline SQL comments OK)

## Example of Correct Output:

SELECT app_identifier,
       COUNT(*) AS total_bugs,
       COUNT(*) FILTER (WHERE LOWER(priority) = 'blocker') AS blocker,
       COUNT(*) FILTER (WHERE LOWER(priority) = 'critical') AS critical
FROM public.functional_quality_metrics
WHERE source = 'JIRA'
  AND {project_filter}
  AND status <> 'Done'
  AND issue_type IN ('Bug', 'Defect', 'Bug Sub-task')
GROUP BY app_identifier
LIMIT 1;

Just return clean, executable PostgreSQL SQL.

---

"""

        # ===========================================================================
        # PART 2: USER PROMPT (100-200 lines)
        # ===========================================================================

        user_prompt = ""

        # Few-shot examples from TF-IDF cache
        if examples:
            user_prompt += "\n# EXAMPLE PATTERNS (Follow These Exactly)\n\n"
            for idx, ex in enumerate(examples, 1):
                description = ex.get('description', 'N/A')
                # Take first part of semicolon-separated description
                first_desc = description.split(';')[0] if ';' in description else description
                user_prompt += f"## Example {idx}: {first_desc}\n"
                user_prompt += f"**Category**: {ex.get('category', 'N/A')}\n"
                user_prompt += "```sql\n" + ex['sql'] + "\n```\n\n"

        # User question
        user_prompt += f"\n# USER QUESTION\n\n{user_question}\n\n"

        # Critical rules checklist (concise reminder)
        user_prompt += """# CHECKLIST

🚨 **MANDATORY FOR ALL QUERIES**

- [ ] `WHERE source = 'JIRA'` (MANDATORY)
- [ ] `issue_type IN ('Bug', 'Defect', 'Bug Sub-task')` (MANDATORY)
- [ ] `status <> 'Done'` (unless explicitly asked for all/resolved bugs)
- [ ] Priority breakdown: blocker, critical, major, high, medium, low columns (for aggregates)
- [ ] Environment breakdown: prod_bugs, qa_bugs, uat_bugs (for default/qa_vs_prod modes)
- [ ] Timeline stats: avg_age_days, oldest_bug_days, created_last_7d (for default/trend modes)
- [ ] Status color: CASE statement for Red/Yellow/Green (for aggregates)
- [ ] LOWER() for case-insensitive: priority, app_identifier, status
- [ ] LIMIT clause: 1 (single), 11 (multi), 12 (trend), 20 (detail)
- [ ] Project filter: Use `{project_filter}` placeholder (NEVER hardcode)
- [ ] ORG_SUMMARY row: Include UNION ALL (for multi-project queries only)

🚨 **CRITICAL: PROJECT FILTER RULE**

- Use `{project_filter}` placeholder (system injects at runtime)
- NEVER hardcode project filters like `LIKE '%:project:cdi%'`
- System knows exact app_identifier format from project_mapping.json

"""

        # Validation errors (if retrying)
        if validation_errors:
            user_prompt += "\n# PREVIOUS ERRORS (FIX THESE!)\n\n"
            for err in validation_errors:
                user_prompt += f"Attempt {err['attempt']}: {err['error']}\n"
            user_prompt += "\n"

        # Output format reminder
        user_prompt += """# OUTPUT FORMAT

Return ONLY the SQL query itself. Do NOT include:
- Markdown code fences (```sql```)
- Explanations or comments outside the SQL
- Multiple queries (only ONE query)

Just return clean, executable PostgreSQL SQL.
"""

        return (system_prompt, user_prompt)


# ============================================================================
# Module Exports
# ============================================================================

__all__ = [
    'JiraSQLAgent',
    'JiraSQLValidator',
    'JiraExampleSelector',
    'JiraLLMSQLGenerator',
]
