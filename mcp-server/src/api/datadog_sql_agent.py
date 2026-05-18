#!/usr/bin/env python3
"""
Datadog SQL Agent v2 - Refactored with Base Classes
=====================================================

Production-ready agent that converts natural language questions
into SQL queries against Datadog performance metrics database.

Refactored to use shared base_sql_agent module for:
- SQL validation (DatadogSQLValidator from base)
- Example selection (DatadogExampleSelector)
- LLM generation (DatadogLLMSQLGenerator)
- Database client (uses shared connection pool)

Usage:
    agent = DatadogSQLAgent()
    result = agent.query("Show me apps with high latency")

    # Use query_agent for MCP server integration
    result = agent.query_agent("What is CPTK performance?", project_mapping={...})
"""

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
    BaseLLMSQLGenerator,
    BaseExampleSelector,
    DatadogSQLValidator,
    DatabaseClient,
    SQLGenerationError,
)

# Import configuration
from configs.datadog_config import (
    KNOWN_APP_NAMES,
    CATEGORY_KEYWORDS,
    METRIC_TYPE_KEYWORDS,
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
    build_static_datadog_query,
    build_static_datadog_multi_query,  # NEW: Multi-project SQL builder
    get_performance_status,
    PERFORMANCE_THRESHOLD_RED_MS,
    PERFORMANCE_THRESHOLD_YELLOW_MS,
)

# Configure logging
logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s - %(name)s - %(levelname)s - %(message)s'
)
logger = logging.getLogger(__name__)


# ============================================================================
# Datadog Example Selector
# ============================================================================

class DatadogExampleSelector(BaseExampleSelector):
    """
    Example selector for Datadog SQL queries.

    Implements service-specific properties for app names and categories.
    """

    @property
    def known_app_names(self) -> Dict[str, List[str]]:
        """Known Datadog app names from config."""
        return KNOWN_APP_NAMES

    @property
    def category_keywords(self) -> Dict[str, List[str]]:
        """Query categories from config."""
        return CATEGORY_KEYWORDS

    def extract_metric_types(self, user_question: str) -> List[str]:
        """
        Extract metric types from user question.

        Metric Types:
            - page_load_time: RUM metric for page load performance
            - page_latency_time: RUM metric for page latency
            - service_latency: APM metric for backend service latency
        """
        user_lower = user_question.lower()
        matched_metrics = []

        for metric_type, keywords in METRIC_TYPE_KEYWORDS.items():
            for keyword in keywords:
                if keyword.lower() in user_lower:
                    matched_metrics.append(metric_type)
                    break

        return list(set(matched_metrics))


# ============================================================================
# Datadog LLM SQL Generator
# ============================================================================

class DatadogLLMSQLGenerator(BaseLLMSQLGenerator):
    """
    LLM SQL generator for Datadog performance queries.

    Implements service-specific prompt building with:
    - Mandatory column names for datadog_adapter.py
    - RUM vs APM critical rules with UNION ALL default
    - Project-specific context injection
    """

    def _build_prompt(
        self,
        user_question: str,
        examples: List[Dict],
        validation_errors: Optional[List[Dict]] = None,
        project_mapping: Optional[Dict] = None
    ) -> Tuple[str, str]:
        """
        Build optimized LLM prompts for Datadog SQL generation.

        Returns: (system_prompt, user_prompt) tuple
        """

        # ===========================================================================
        # PART 1: SYSTEM PROMPT
        # ===========================================================================

        system_prompt = """You are a PostgreSQL query generator for Datadog performance metrics.

# MANDATORY COLUMN NAMES

Every SQL query MUST include these EXACT column names (from datadog_adapter.py two-stage extraction):

## 1. App Identifier (REQUIRED)

**Use ONE of these** (adapter checks in priority order):
- `app_identifier` (BEST - Priority 1)
- `application_name` (GOOD - Priority 2, if using COALESCE with JOIN)
- `application_id` (OK - Priority 3)

**Standard patterns**:
```sql
-- Simple (no JOIN)
SELECT apm.app_identifier, ...

-- With JOIN (friendly names) - RECOMMENDED
SELECT COALESCE(am.app_name, apm.app_identifier) AS application_name, ...
```

## 2. Metric Type (REQUIRED - NO ALTERNATIVES!)

**EXACT name**: `metric_type`

**MUST be in**:
- SELECT clause: `apm.metric_type`
- GROUP BY clause: `GROUP BY ..., apm.metric_type`

**Valid values ONLY**:
- `service_latency` (APM backend)
- `page_load_time` (RUM frontend)
- `page_latency_time` (RUM frontend)

## 3. Metric Value (REQUIRED)

**Use ONE of these patterns** (adapter checks in priority order):

**Priority 1 - Direct**:
- `value_ms` (BEST)
- `metric_value`

**Priority 2 - Aggregates**:
- `avg_latency_ms`, `max_latency_ms`, `min_latency_ms`

**Priority 3 - Percentiles**:
- `p95`, `p99`, `p95_latency_ms`, etc.

**Standard aggregation**:
```sql
ROUND(CAST(AVG(apm.value_ms) AS NUMERIC), 2) AS avg_latency_ms
```

## 4. Timestamp (OPTIONAL but recommended)

**Use ONE of these**:
- `recorded_at` (BEST)
- `timestamp`
- `latest_recorded_at`

## 5. Standard JOIN Pattern (ALWAYS use this)

```sql
LEFT JOIN public.application_mappings am
  ON LOWER(REPLACE(REPLACE(apm.app_identifier, 'service:', ''), 'application:', '')) =
     LOWER(REPLACE(REPLACE(am.app_identifier, 'service:', ''), 'application:', ''))
  AND am.source = 'DATADOG'
```

## 6. CASE Statement Results

When using CASE for grouping, name result `application_name` (NOT `project_name`):
```sql
CASE
  WHEN LOWER(apm.app_identifier) LIKE '%cmdm%' THEN 'CMDM'
  WHEN LOWER(apm.app_identifier) LIKE '%sfdc%' THEN 'SFDC'
END as application_name
```

---

# DATABASE SCHEMA

## Table: public.application_performance_metrics

| Column | Type | Values | Required Filter |
|--------|------|--------|-----------------|
| source | VARCHAR | 'DATADOG' | `WHERE source = 'DATADOG'` (ALWAYS) |
| app_identifier | VARCHAR | `service:name` (APM), UUID (RUM) | - |
| metric_type | VARCHAR | `service_latency`, `page_load_time`, `page_latency_time` | - |
| value_ms | DOUBLE | Latency in milliseconds | - |
| percentile | INTEGER | 50, 75, 90, 95, 99 | - |
| recorded_at | TIMESTAMP | Measurement timestamp | - |

## Table: public.application_mappings (for friendly names)

| Column | Type | Description |
|--------|------|-------------|
| app_identifier | VARCHAR | Matches apm.app_identifier |
| app_name | VARCHAR | Human-friendly name |
| source | VARCHAR | MUST filter `='DATADOG'` |

---

# RUM vs APM - CRITICAL UNDERSTANDING

**APM (Backend)**: `metric_type = 'service_latency'`, format: `service:name`
**RUM (Frontend)**: `metric_type IN ('page_load_time', 'page_latency_time')`, format: UUID

## CRITICAL RULE: ALWAYS Return BOTH RUM + APM (Default Behavior)

**MANDATORY**: When user asks about "performance", "latency", "runtime", or ANY metric query WITHOUT specifying frontend/backend:
- ALWAYS use UNION ALL to return BOTH RUM and APM metrics
- NEVER return only APM or only RUM unless explicitly requested

**Exceptions** (only return ONE type when):
1. User explicitly says "frontend only", "RUM only", "page load only"
2. User explicitly says "backend only", "APM only", "service latency only"
3. User explicitly says "API performance" (APM only)
4. User explicitly says "page performance" (RUM only)

### Standard UNION ALL Template (Use This by Default)

```sql
-- RUM (Frontend) Metrics
SELECT COALESCE(am.app_name, apm.app_identifier) AS application_name,
       apm.metric_type,
       ROUND(CAST(AVG(apm.value_ms) AS NUMERIC), 2) AS avg_latency_ms,
       'RUM (Frontend)' AS category
FROM public.application_performance_metrics apm
LEFT JOIN public.application_mappings am
  ON LOWER(REPLACE(REPLACE(apm.app_identifier, 'service:', ''), 'application:', '')) =
     LOWER(REPLACE(REPLACE(am.app_identifier, 'service:', ''), 'application:', ''))
  AND am.source = 'DATADOG'
WHERE apm.source = 'DATADOG'
  AND apm.metric_type IN ('page_load_time', 'page_latency_time')
GROUP BY application_name, apm.metric_type, category

UNION ALL

-- APM (Backend) Metrics
SELECT COALESCE(am.app_name, apm.app_identifier) AS application_name,
       apm.metric_type,
       ROUND(CAST(AVG(apm.value_ms) AS NUMERIC), 2) AS avg_latency_ms,
       'APM (Backend)' AS category
FROM public.application_performance_metrics apm
LEFT JOIN public.application_mappings am
  ON LOWER(REPLACE(REPLACE(apm.app_identifier, 'service:', ''), 'application:', '')) =
     LOWER(REPLACE(REPLACE(am.app_identifier, 'service:', ''), 'application:', ''))
  AND am.source = 'DATADOG'
WHERE apm.source = 'DATADOG'
  AND apm.metric_type = 'service_latency'
GROUP BY application_name, apm.metric_type, category

ORDER BY category DESC, avg_latency_ms DESC
LIMIT 1000;
```

---

## PERCENTILE CALCULATIONS (CRITICAL for P95/P99)

**Use For**: "P95 latency", "95th percentile", "P99 performance"

**MANDATORY SYNTAX**:
```sql
SELECT
  app_identifier,
  ROUND(CAST(PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY value_ms) AS NUMERIC), 2) AS p95_latency_ms,
  ROUND(CAST(PERCENTILE_CONT(0.99) WITHIN GROUP (ORDER BY value_ms) AS NUMERIC), 2) AS p99_latency_ms,
  ROUND(CAST(AVG(value_ms) AS NUMERIC), 2) AS avg_latency_ms
FROM application_performance_metrics
WHERE source = 'DATADOG'
  AND metric_type = 'service_latency'
GROUP BY app_identifier
LIMIT 200;
```

**CRITICAL**:
- PERCENTILE_CONT requires `WITHIN GROUP (ORDER BY ...)`
- Always CAST to NUMERIC before ROUND
- Values: 0.50 (P50), 0.75 (P75), 0.90 (P90), 0.95 (P95), 0.99 (P99)

---

## TIME-SERIES TREND AGGREGATION (4-Day Buckets)

**Use For**: "last 30 days trend", "performance over time", "daily/weekly breakdown"

**Why 4-day buckets**: Provides meaningful MIN/AVG/MAX variation (daily too granular, weekly too coarse)

```sql
SELECT
  FLOOR((DATE(recorded_at) - (CURRENT_DATE - INTERVAL '30 days')::date) / 4)::int AS period,
  MIN(DATE(recorded_at)) AS period_start,
  MAX(DATE(recorded_at)) AS period_end,
  app_identifier,
  ROUND(CAST(AVG(CASE WHEN metric_type = 'service_latency' THEN value_ms END) AS NUMERIC), 2) AS avg_latency_ms,
  ROUND(CAST(MIN(CASE WHEN metric_type = 'service_latency' THEN value_ms END) AS NUMERIC), 2) AS min_latency_ms,
  ROUND(CAST(MAX(CASE WHEN metric_type = 'service_latency' THEN value_ms END) AS NUMERIC), 2) AS max_latency_ms
FROM application_performance_metrics
WHERE source = 'DATADOG'
  AND metric_type = 'service_latency'
  AND recorded_at >= CURRENT_DATE - INTERVAL '30 days'
GROUP BY period, app_identifier
ORDER BY period DESC
LIMIT 10;
```

**Key Points**:
- 4-day buckets: `FLOOR((DATE - start_date) / 4)::int`
- Always include period_start and period_end for date range display
- Group by BOTH period and app_identifier for per-service trends

---

## LIKE Patterns for app_identifier

WRONG (0 results):
```sql
WHERE LOWER(apm.app_identifier) LIKE 'payportal-%'  -- Missing 'service:' prefix!
```

CORRECT (matches service:payportal-service):
```sql
WHERE LOWER(apm.app_identifier) LIKE '%payportal%'  -- Works!
```

---

"""

        # Project-specific context injection
        if project_mapping and (project_mapping.get('rum_ids') or project_mapping.get('apm_ids')):
            raw_rum_ids = project_mapping.get('rum_ids', [])
            raw_apm_ids = project_mapping.get('apm_ids', [])
            project_synonyms = project_mapping.get('synonyms', [])

            # Build IDs without validation (trust LLM)
            validated_rum_ids = [{'id': rid, 'app_name': rid} for rid in raw_rum_ids]
            validated_apm_ids = [{'id': aid, 'app_name': aid} for aid in raw_apm_ids]

            # Extract canonical project name
            project_name = None
            if validated_apm_ids:
                first_apm = validated_apm_ids[0]['id']
                cleaned = first_apm.replace('service:', '').replace('application:', '').replace('app:', '').strip()
                if cleaned and cleaned.lower() != 'null':
                    project_name = cleaned

            if not project_name and validated_rum_ids:
                project_name = validated_rum_ids[0]['app_name']

            if not project_name:
                acronyms = re.findall(r'\b[A-Z]{2,}\b', user_question)
                project_name = acronyms[0] if acronyms else user_question[:30]

            # Add project context to system prompt
            system_prompt += "\n# PROJECT-SPECIFIC CONTEXT\n\n"
            system_prompt += f"**CRITICAL**: USER IS ASKING ABOUT PROJECT: `{project_name.upper()}`\n\n"

            if project_synonyms:
                system_prompt += f"**Project Synonyms**: {', '.join(f'`{syn}`' for syn in project_synonyms[:8])}\n\n"

            if validated_rum_ids:
                system_prompt += "**RUM (Frontend) IDs**:\n"
                for rum_data in validated_rum_ids[:10]:
                    system_prompt += f"  - `{rum_data['id']}`\n"
                system_prompt += "\n"

            if validated_apm_ids:
                apm_count = len(validated_apm_ids)
                if apm_count > 50:
                    first_id = validated_apm_ids[0]['id'].lower()
                    prefix = first_id.split('-')[0] if '-' in first_id else first_id[:10]
                    system_prompt += f"**APM (Backend) IDs** ({apm_count} services):\n"
                    system_prompt += f"  - Use pattern: `LIKE '{prefix}%'`\n\n"
                else:
                    system_prompt += "**APM (Backend) IDs** (include BOTH formats in queries):\n"
                    for apm_data in validated_apm_ids[:15]:
                        aid = apm_data['id'].lower()
                        if aid.startswith('service:'):
                            # Show both: with prefix and without
                            system_prompt += f"  - `{aid}` OR `{aid.replace('service:', '')}`\n"
                        else:
                            # Show both: without prefix and with
                            system_prompt += f"  - `{aid}` OR `service:{aid}`\n"
                    system_prompt += "\n"

            # SQL template hint
            system_prompt += "**Query Template**:\n```sql\n"
            if validated_rum_ids:
                rum_ids = "', '".join([r['id'].lower() for r in validated_rum_ids[:50]])
                system_prompt += f"-- RUM: WHERE ... AND LOWER(app_identifier) IN ('{rum_ids}')\n"
            if validated_apm_ids:
                if len(validated_apm_ids) > 50:
                    prefix = validated_apm_ids[0]['id'].split('-')[0]
                    system_prompt += f"-- APM: WHERE ... AND LOWER(app_identifier) LIKE '{prefix}%'\n"
                else:
                    # Include BOTH formats: with and without 'service:' prefix
                    apm_ids_both_formats = []
                    for a in validated_apm_ids:
                        aid = a['id'].lower()
                        if aid.startswith('service:'):
                            apm_ids_both_formats.append(aid)
                            apm_ids_both_formats.append(aid.replace('service:', ''))
                        else:
                            apm_ids_both_formats.append(aid)
                            apm_ids_both_formats.append(f'service:{aid}')
                    # Dedupe while preserving order
                    apm_ids_both_formats = list(dict.fromkeys(apm_ids_both_formats))
                    apm_ids = "', '".join(apm_ids_both_formats)
                    system_prompt += f"-- APM: WHERE ... AND LOWER(app_identifier) IN ('{apm_ids}')\n"
            system_prompt += "```\n\n---\n\n"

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

        # Critical rules
        user_prompt += """# CRITICAL RULES

1. **ALWAYS filter**: `WHERE source = 'DATADOG'`
2. **LIMIT based on question intent**:
   - For "worst", "best", "top", "slowest", "fastest", "bottom" -> Use `LIMIT 10`
   - For "all apps", "all applications", "complete list" -> Use `LIMIT 1000`
   - Default for general queries -> `LIMIT 200`
3. **ALWAYS include**: `metric_type` in both SELECT and GROUP BY
4. **Sorting for top/worst queries**:
   - "worst", "slowest", "highest latency" -> `ORDER BY ... DESC LIMIT 10`
   - "best", "fastest", "lowest latency" -> `ORDER BY ... ASC LIMIT 10`
5. **Use LEFT JOIN** (not INNER) with application_mappings
6. **COALESCE for names**: `COALESCE(am.app_name, apm.app_identifier)`
7. **LIKE patterns**: Use `'%pattern%'` not `'pattern-%'`
8. **GROUP BY rule**: ALL non-aggregated SELECT columns must be in GROUP BY
9. **UNION ALL default**: Return BOTH RUM + APM unless explicitly asked for one type
10. **Time filters**: Use `NOW() - INTERVAL '7 days'` for relative dates
11. **AGGREGATE vs DAY-BY-DAY**:
    - AGGREGATE (1 row per app): "what is", "top", "slowest", "compare", "status FOR X days"
    - DAY-BY-DAY (multiple rows): "last X days" alone, "trends", "daily", "breakdown"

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
# Main Agent - Datadog SQL Agent
# ============================================================================

class DatadogSQLAgent:
    """
    Main Datadog SQL Agent with 3-tier fallback strategy.

    Execution Strategy:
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
        disable_cache: bool = False
    ):
        """
        Initialize Datadog SQL Agent.

        CACHING BEHAVIOR (differs from SnykSQLAgent):
        ---------------------------------------------
        Unlike SnykSQLAgent which fetches and caches table schema from PostgreSQL,
        DatadogSQLAgent uses a static query library (datadog_query_library.json).

        Cached components at init time:
        1. Query library (JSON) - Loaded once from configs/datadog_query_library.json
        2. TF-IDF vectorizer - Built from query library descriptions (~50-100ms)
        3. LLM credentials - Initialized once

        NOT cached (no dynamic schema fetch):
        - Table schema is not fetched - Datadog uses pre-defined queries
        - Schema changes require updating datadog_query_library.json

        To refresh after library changes:
            from api.agent_singletons import reset_adapters, initialize_all_adapters
            reset_adapters()           # Clears singleton + TF-IDF cache
            initialize_all_adapters()  # Reloads query library
        """

        # Load DB credentials from environment if not provided
        db_host = db_host or os.getenv("DB_HOST", "")
        db_port = db_port or int(os.getenv("DB_PORT", "5432"))
        db_name = db_name or os.getenv("DB_NAME", "data-ingestion")
        db_user = db_user or os.getenv("DB_USER", "svc_annot_dev")
        db_password = db_password or os.getenv("DB_PASSWORD")

        if not db_password:
            raise ValueError(
                "db_password is required. Set DB_PASSWORD environment variable or pass as parameter."
            )

        # Load LLM provider from environment if not specified
        provider = provider or os.getenv("LLM_PROVIDER", DEFAULT_LLM_PROVIDER)
        provider = provider.lower()

        # Load LLM credentials from environment if not provided
        if provider == "openai":
            openai_api_key = openai_api_key or os.getenv('OPENAI_API_KEY')
            if not openai_api_key:
                raise ValueError("OpenAI API key required (set OPENAI_API_KEY env var or pass as parameter)")
        elif provider == "gemini":
            gemini_api_key = gemini_api_key or os.getenv('GEMINI_API_KEY')
            gemini_client_email = gemini_client_email or os.getenv('GEMINI_CLIENT_EMAIL')
            gemini_project_id = gemini_project_id or os.getenv('GEMINI_PROJECT_ID')
            gemini_location = gemini_location or os.getenv('GEMINI_LOCATION', GEMINI_LOCATION)

            if not all([gemini_api_key, gemini_client_email, gemini_project_id]):
                raise ValueError(
                    "Gemini requires: GEMINI_API_KEY, GEMINI_CLIENT_EMAIL, GEMINI_PROJECT_ID"
                )
        else:
            raise ValueError(f"Unsupported provider: {provider}. Supported: openai, gemini")

        # Load query library
        if query_library_path is None:
            # Use os.path pattern like helper_methods.py (proven to work in Docker)
            query_library_path = os.path.join(
                os.path.dirname(__file__),
                '..', 'configs', 'datadog_query_library.json'
            )
            query_library_path = os.path.abspath(query_library_path)

        with open(query_library_path, 'r') as f:
            self.query_library = json.load(f)

        # Initialize components using base classes
        self.sql_validator = DatadogSQLValidator()

        # Pass project_mapping.json path for dynamic ID injection
        # Use os.path pattern like helper_methods.py (proven to work in Docker)
        mapping_path = os.path.join(
            os.path.dirname(__file__),
            '..', 'data', 'project_mapping.json'
        )
        mapping_path_str = os.path.abspath(mapping_path)

        # Add defensive logging
        logger.debug(f"🔍 Datadog SQL Agent paths:")
        logger.debug(f"  query_library: {query_library_path} (exists: {os.path.exists(query_library_path)})")
        logger.debug(f"  project_mapping: {mapping_path_str} (exists: {os.path.exists(mapping_path_str)})")

        self.example_selector = DatadogExampleSelector(
            self.query_library,
            mapping_path=mapping_path_str
        )

        # Use DatabaseClient (supports both pooled and standalone)
        self.db_client = DatabaseClient(
            host=db_host,
            port=db_port,
            database=db_name,
            user=db_user,
            password=db_password,
            use_pool=False  # Start with standalone, can switch to pooled later
        )

        self.llm_generator = DatadogLLMSQLGenerator(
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
            disable_cache=disable_cache,
            temperature=LLM_TEMPERATURE,
            max_tokens=LLM_MAX_TOKENS,
            timeout_seconds=LLM_TIMEOUT_SECONDS,
            models_without_temperature=MODELS_WITHOUT_TEMPERATURE
        )

        cache_status = "DISABLED" if disable_cache else "ENABLED"
        logger.debug(f"Datadog SQL Agent initialized with {provider.upper()} provider | Cache: {cache_status}")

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
        """
        t0_total = time.time()
        trace_id = str(uuid.uuid4())
        logger.info(f"[Trace {trace_id}] Received request for '{user_question}'")

        sql = None
        llm_runtime_ms = 0.0
        timing_breakdown = {}
        retry_attempted = False
        use_static_query = False

        # Extract project IDs and aggregate flag upfront
        project_configs = project_mapping.get('project_configs', []) if project_mapping else []
        is_aggregate = project_mapping.get('is_aggregate', False) if project_mapping else False
        apm_ids = project_mapping.get('apm_ids', []) if project_mapping else []
        rum_ids = project_mapping.get('rum_ids', []) if project_mapping else []

        # ============================================
        # SMART ROUTING (Corrected Order - Match SonarQube/Jira)
        # Order: Aggregate → Count (len >= 2) → Simple → Complex/LLM
        # ============================================

        # PATH 1: Aggregate (no projects) → LLM with 3 retries, NO fallback
        if is_aggregate or (not apm_ids and not rum_ids):
            logger.info(f"[Trace {trace_id}] [LLM PATH] Aggregate/ranking query")
            # Will execute LLM path below (use_static_query remains False)

        # PATH 2: Multi-project (2+) → Static multi (bypass LLM)
        elif len(project_configs) >= 2:
            logger.info(f"[Trace {trace_id}] 🚀 [STATIC MULTI] {len(project_configs)} projects")

            try:
                sql = build_static_datadog_multi_query(project_configs)
                use_static_query = True
                timing_breakdown = {'static_query': True, 'llm_skipped': True, 'multi_project': True}
                logger.info(f"[Trace {trace_id}] Multi-project SQL: {[c['name'] for c in project_configs]}")

            except Exception as multi_err:
                logger.warning(f"[Trace {trace_id}] ⚠️ Multi-project build failed: {multi_err}. Falling to LLM.")
                sql = None
                use_static_query = False  # FIX H4: Reset flag so LLM fallback path is used

        # PATH 3: Single-project simple → Static single
        elif is_simple_query(user_question) and (apm_ids or rum_ids):
            logger.info(f"[Trace {trace_id}] [STATIC PATH] Simple query")

            try:
                sql = build_static_datadog_query(apm_ids, rum_ids)
                use_static_query = True
                timing_breakdown = {'static_query': True, 'llm_skipped': True}
                logger.info(f"[Trace {trace_id}] Static SQL: {len(apm_ids)} APM, {len(rum_ids)} RUM IDs")

            except Exception as static_err:
                logger.warning(f"[Trace {trace_id}] ⚠️ Static build failed: {static_err}. Falling to LLM.")
                sql = None
                use_static_query = False  # Reset flag so LLM fallback path is used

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
                # Conditional retries: 3 for aggregate (no IDs), 1 for project-specific
                max_retries = 1 if (apm_ids or rum_ids) else 3
                sql, explanation, llm_runtime_ms, timing_breakdown = self.llm_generator.generate_sql_with_retry(
                    user_question,
                    max_retries=max_retries,  # FIX: Conditional (was hardcoded 1)
                    project_mapping=project_mapping
                )

            if use_static_query:
                logger.info(f"[Trace {trace_id}] 🚀 Using STATIC SQL (LLM bypassed)")
            else:
                logger.info(f"[Trace {trace_id}] SQL generated via LLM | LLM: {llm_runtime_ms:.2f}ms")

            # Step 2: SQL Execution
            results, sql_runtime_ms = self.db_client.execute_query(
                sql,
                timeout_seconds=self.sql_validator.get_timeout_seconds()
            )

            total_runtime_ms = (time.time() - t0_total) * 1000

            logger.info(
                f"[Trace {trace_id}] Complete | "
                f"LLM: {llm_runtime_ms:.2f}ms | "
                f"SQL: {sql_runtime_ms:.2f}ms | "
                f"Total: {total_runtime_ms:.2f}ms | "
                f"Rows: {len(results)}"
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
            rum_ids = project_mapping.get('rum_ids', []) if project_mapping else []
            apm_ids = project_mapping.get('apm_ids', []) if project_mapping else []

            if rum_ids or apm_ids:
                logger.warning(f"[Trace {trace_id}] ⚠️ LLM failed, attempting static fallback (RUM:{len(rum_ids)}, APM:{len(apm_ids)})")
                try:
                    sql = build_static_datadog_query(rum_ids, apm_ids)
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
            ("column", "must appear in the GROUP BY"): (
                " FIX: Non-aggregated column in SELECT must be in GROUP BY clause. "
                "Add missing columns to GROUP BY or wrap in aggregate function."
            ),
            ("column", "does not exist"): (
                " FIX: Column reference error. Check column names and table aliases. "
                "Ensure JOIN conditions match correctly."
            ),
            ("aggregate functions are not allowed in WHERE",): (
                " FIX: Use HAVING clause for aggregate function filters "
                "(AVG, MAX, MIN, COUNT), NOT WHERE."
            ),
            ("set-returning function", "aggregate"): (
                " FIX: Cannot use unnest() inside aggregate functions like STRING_AGG(). Use a subquery or CTE. "
                "WRONG: STRING_AGG(DISTINCT unnest(array_column), ', '). "
                "CORRECT: Use subquery: "
                "SELECT STRING_AGG(DISTINCT item, ', ') FROM (SELECT DISTINCT unnest(array_column) AS item FROM ...) sub;"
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

        Args:
            user_question: Natural language question
            return_sql: If True, include generated SQL in response
            project_mapping: Optional project context

        Returns:
            Response dict with status, results, execution_path, etc.
        """
        logger.info(f"New query: {user_question}")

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

            logger.info("SUCCESS via LLM path")
            return response

        except SQLGenerationError as e:
            logger.warning(f"LLM generation failed: {e}. Trying keyword fallback...")

        except Exception as e:
            logger.warning(f"LLM execution failed: {e}. Trying keyword fallback...")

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

                logger.info("SUCCESS via keyword fallback")
                return response

            else:
                logger.warning("No good keyword match found. Trying legacy fallback...")

        except Exception as e:
            logger.warning(f"Keyword fallback failed: {e}. Trying legacy fallback...")

        # Tier 3: Legacy hardcoded query
        try:
            sql = self.query_library['queries'].get('LEGACY', {}).get('sql')

            if not sql:
                raise ValueError("No LEGACY query in query library")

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
                'explanation': 'Using legacy hardcoded query (P95 latest snapshot)'
            }

            if return_sql:
                response['sql'] = sql

            logger.info("SUCCESS via legacy fallback")
            return response

        except Exception as e:
            logger.error(f"All execution tiers failed: {e}")
            return {
                'status': 'error',
                'execution_path': 'none',
                'error': str(e),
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
        print("Error: OPENAI_API_KEY environment variable not set")
        sys.exit(1)

    if provider == 'gemini' and not os.getenv('GEMINI_API_KEY'):
        print("Error: GEMINI_API_KEY environment variable not set")
        sys.exit(1)

    print(f"Initializing Datadog SQL Agent v2 with {provider.upper()}...")
    agent = DatadogSQLAgent(provider=provider)

    if len(sys.argv) == 1:
        print("\nAgent ready! Enter your questions (or 'quit' to exit)\n")
        while True:
            question = input("Question: ").strip()
            if question.lower() in ['quit', 'exit', 'q']:
                break
            if not question:
                continue

            result = agent.query(question, return_sql=True)

            print(f"\nStatus: {result['status']}")
            print(f"Execution Path: {result['execution_path']}")
            print(f"Explanation: {result['explanation']}")
            if 'sql' in result:
                print(f"\nSQL:\n{result['sql']}\n")
            print(f"Rows returned: {result['row_count']}")
            if result['results']:
                print(f"\nFirst 5 results:")
                for i, row in enumerate(result['results'][:5], 1):
                    print(f"{i}. {dict(row)}")
            print("\n" + "="*80 + "\n")
    else:
        question = ' '.join(sys.argv[1:])
        result = agent.query(question, return_sql=True)
        print(json.dumps(result, indent=2, default=str))
