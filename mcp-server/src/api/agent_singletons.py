"""
Singleton managers for SQL Agents.
=================================

Provides lazy-initialized, thread-safe singletons for Snyk, Datadog, and SonarQube adapters.
This eliminates the per-request overhead of:
- TF-IDF vectorizer initialization (~50-100ms)
- Query library JSON loading (~10ms)
- Database schema fetching (~50ms)
- Gemini/OpenAI credentials initialization (~20ms)

IMPORTANT - Schema Caching Behavior:
------------------------------------
Database table schemas are fetched ONCE during adapter initialization and cached
for the lifetime of the adapter singleton. This means:

1. Schema changes (new columns, type changes) require server restart to pick up
2. Schema is cached in: adapter.sql_agent.table_schema (List[Dict])
3. Schema fetch happens in: SnykSQLAgent._fetch_table_schema() / DatadogSQLAgent._fetch_table_schema()

To refresh schema without restart:
    from api.agent_singletons import reset_adapters, initialize_all_adapters
    reset_adapters()           # Clear cached singletons
    initialize_all_adapters()  # Re-initialize with fresh schema

Usage:
    from api.agent_singletons import get_snyk_adapter, get_datadog_adapter, get_sonar_adapter

    # In MCP tool function:
    adapter = get_snyk_adapter()  # Returns cached singleton
    result = adapter.execute_query(user_query, project_mapping)

    # Or for SonarQube:
    sonar_adapter = get_sonar_adapter()  # Returns cached singleton

    # Check adapter health:
    from api.agent_singletons import get_adapters_health
    health = get_adapters_health()  # Returns dict with status of each adapter
"""

import logging
import threading
from datetime import datetime
from typing import Optional, Dict, Any

from api.snyk_adapter import SnykSQLAdapter
from api.datadog_adapter import DatadogSQLAdapter
from api.sonar_adapter import SonarSQLAdapter
from api.jira_adapter import JiraAdapter
from settings import app_settings

logger = logging.getLogger(__name__)

# Track initialization timestamps for health reporting
_init_timestamps: Dict[str, datetime] = {}

# Thread-safe singleton locks
_snyk_lock = threading.Lock()
_datadog_lock = threading.Lock()
_sonar_lock = threading.Lock()
_jira_lock = threading.Lock()

# Singleton instances
_snyk_adapter: Optional[SnykSQLAdapter] = None
_datadog_adapter: Optional[DatadogSQLAdapter] = None
_sonar_adapter: Optional[SonarSQLAdapter] = None
_jira_adapter: Optional[JiraAdapter] = None


def get_snyk_adapter() -> SnykSQLAdapter:
    """
    Get or create singleton SnykSQLAdapter.

    Thread-safe with double-check locking pattern.
    First call initializes the adapter; subsequent calls return cached instance.

    Returns:
        SnykSQLAdapter: Cached singleton instance

    Raises:
        Exception: If adapter initialization fails
    """
    global _snyk_adapter

    # Fast path: already initialized
    if _snyk_adapter is not None:
        return _snyk_adapter

    # Slow path: need to initialize (thread-safe)
    with _snyk_lock:
        # Double-check after acquiring lock
        if _snyk_adapter is not None:
            return _snyk_adapter

        logger.debug("Initializing Snyk SQL Adapter singleton...")

        adapter_params = {
            "db_host": app_settings.pg_host,
            "db_port": app_settings.pg_port,
            "db_name": app_settings.pg_database,
            "db_user": app_settings.pg_user,
            "db_password": app_settings.pg_password.get_secret_value(),
            "provider": app_settings.llm_provider,
            "model_name": app_settings.llm_model,
            "disable_cache": False
        }

        # Add provider-specific credentials
        if app_settings.llm_provider == "openai":
            adapter_params["openai_api_key"] = (
                app_settings.openai_api_key.get_secret_value()
                if app_settings.openai_api_key else None
            )
        elif app_settings.llm_provider == "gemini":
            adapter_params["gemini_api_key"] = (
                app_settings.gemini_api_key.get_secret_value()
                if app_settings.gemini_api_key else None
            )
            adapter_params["gemini_client_email"] = app_settings.gemini_client_email
            adapter_params["gemini_project_id"] = app_settings.gemini_project_id
            adapter_params["gemini_location"] = app_settings.gemini_location

        _snyk_adapter = SnykSQLAdapter(**adapter_params)
        _init_timestamps['snyk'] = datetime.now()
        logger.debug("Snyk SQL Adapter singleton initialized")

        return _snyk_adapter


def get_datadog_adapter() -> DatadogSQLAdapter:
    """
    Get or create singleton DatadogSQLAdapter.

    Thread-safe with double-check locking pattern.
    First call initializes the adapter; subsequent calls return cached instance.

    Returns:
        DatadogSQLAdapter: Cached singleton instance

    Raises:
        Exception: If adapter initialization fails
    """
    global _datadog_adapter

    # Fast path: already initialized
    if _datadog_adapter is not None:
        return _datadog_adapter

    # Slow path: need to initialize (thread-safe)
    with _datadog_lock:
        # Double-check after acquiring lock
        if _datadog_adapter is not None:
            return _datadog_adapter

        logger.debug("Initializing Datadog SQL Adapter singleton...")

        adapter_params = {
            "db_host": app_settings.pg_host,
            "db_port": app_settings.pg_port,
            "db_name": app_settings.pg_database,
            "db_user": app_settings.pg_user,
            "db_password": app_settings.pg_password.get_secret_value(),
            "provider": app_settings.llm_provider,
            "model_name": app_settings.llm_model,
            "disable_cache": False
        }

        # Add provider-specific credentials
        if app_settings.llm_provider == "openai":
            adapter_params["openai_api_key"] = (
                app_settings.openai_api_key.get_secret_value()
                if app_settings.openai_api_key else None
            )
        elif app_settings.llm_provider == "gemini":
            adapter_params["gemini_api_key"] = (
                app_settings.gemini_api_key.get_secret_value()
                if app_settings.gemini_api_key else None
            )
            adapter_params["gemini_client_email"] = app_settings.gemini_client_email
            adapter_params["gemini_project_id"] = app_settings.gemini_project_id
            adapter_params["gemini_location"] = app_settings.gemini_location

        _datadog_adapter = DatadogSQLAdapter(**adapter_params)
        _init_timestamps['datadog'] = datetime.now()
        logger.debug("Datadog SQL Adapter singleton initialized")

        return _datadog_adapter


def get_sonar_adapter() -> SonarSQLAdapter:
    """
    Get or create singleton SonarSQLAdapter.

    Thread-safe with double-check locking pattern.
    First call initializes the adapter; subsequent calls return cached instance.

    Returns:
        SonarSQLAdapter: Cached singleton instance

    Raises:
        Exception: If adapter initialization fails
    """
    global _sonar_adapter

    # Fast path: already initialized
    if _sonar_adapter is not None:
        return _sonar_adapter

    # Slow path: need to initialize (thread-safe)
    with _sonar_lock:
        # Double-check after acquiring lock
        if _sonar_adapter is not None:
            return _sonar_adapter

        logger.debug("Initializing SonarQube SQL Adapter singleton...")

        adapter_params = {
            "db_host": app_settings.pg_host,
            "db_port": app_settings.pg_port,
            "db_name": app_settings.pg_database,
            "db_user": app_settings.pg_user,
            "db_password": app_settings.pg_password.get_secret_value(),
            "provider": app_settings.llm_provider,
            "model_name": app_settings.llm_model,
            "disable_cache": False
        }

        # Add provider-specific credentials
        if app_settings.llm_provider == "openai":
            adapter_params["openai_api_key"] = (
                app_settings.openai_api_key.get_secret_value()
                if app_settings.openai_api_key else None
            )
        elif app_settings.llm_provider == "gemini":
            adapter_params["gemini_api_key"] = (
                app_settings.gemini_api_key.get_secret_value()
                if app_settings.gemini_api_key else None
            )
            adapter_params["gemini_client_email"] = app_settings.gemini_client_email
            adapter_params["gemini_project_id"] = app_settings.gemini_project_id
            adapter_params["gemini_location"] = app_settings.gemini_location

        _sonar_adapter = SonarSQLAdapter(**adapter_params)
        _init_timestamps['sonar'] = datetime.now()
        logger.debug("SonarQube SQL Adapter singleton initialized")

        return _sonar_adapter


def get_jira_adapter() -> JiraAdapter:
    """
    Get or create singleton JiraAdapter.

    Thread-safe with double-check locking pattern.
    First call initializes the adapter; subsequent calls return cached instance.

    NOTE: JiraAdapter does NOT require database credentials in constructor
    (unlike Snyk/Datadog/SonarQube) because it uses DatabaseClient.from_pool()
    internally which relies on the shared connection pool initialized in app.py.

    The adapter contains:
    - JiraSQLAgent with TF-IDF vectorizer (120+ queries)
    - Query library cached in memory
    - Database client from shared pool
    - Lazy-initialized Jira API client (for fallback)

    Returns:
        JiraAdapter: Cached singleton instance

    Raises:
        Exception: If adapter initialization fails

    Performance:
        - First call: ~150ms (TF-IDF initialization)
        - Subsequent calls: <1ms (cached instance)
    """
    global _jira_adapter

    # Fast path: already initialized (no lock needed)
    if _jira_adapter is not None:
        return _jira_adapter

    # Slow path: need to initialize (thread-safe)
    with _jira_lock:
        # Double-check after acquiring lock (prevents race condition)
        if _jira_adapter is not None:
            return _jira_adapter

        logger.debug("Initializing Jira SQL Adapter singleton...")

        # JiraAdapter constructor takes NO parameters
        # It uses DatabaseClient.from_pool() internally
        _jira_adapter = JiraAdapter()
        _init_timestamps['jira'] = datetime.now()
        logger.debug("Jira SQL Adapter singleton initialized")

        return _jira_adapter


def initialize_all_adapters() -> Dict[str, bool]:
    """
    Eagerly initialize all SQL adapters at startup.

    Server continues in DEGRADED mode if some adapters fail.
    The /health endpoint returns 503 when adapters are unhealthy
    (already implemented via get_adapters_health()).

    Call this during server setup() to ensure all adapters are ready
    before the first request. This moves initialization overhead from
    request-time to startup-time.

    Returns:
        Dict mapping adapter name to initialization success status

    Example:
        # In app.py setup()
        async def setup():
            await main_mcp.import_server(mcp_snyk, prefix="snyk")
            ...
            results = initialize_all_adapters()  # Pre-warm adapters
            # results = {'snyk': True, 'datadog': False}
    """
    logger.debug("Eagerly initializing all SQL adapters...")

    init_results = {}

    try:
        get_snyk_adapter()
        init_results['snyk'] = True
        logger.debug("  Snyk adapter ready")

        # EAGER INIT: Build UUID→name lookup cache at startup (not first request)
        # This moves the "✅ Built Snyk UUID→name lookup with N entries" log to startup
        try:
            from api.snyk_adapter import get_uuid_to_name_lookup, get_org_to_name_lookup
            get_uuid_to_name_lookup()  # Triggers build, caches result
            get_org_to_name_lookup()   # Triggers build, caches result
        except Exception as lookup_err:
            logger.warning(f"  ⚠️ Snyk lookup cache warm-up failed: {lookup_err}")

    except Exception as e:
        init_results['snyk'] = False
        logger.error(f"  ❌ Snyk adapter failed: {e}")

    try:
        get_datadog_adapter()
        init_results['datadog'] = True
        logger.debug("  Datadog adapter ready")
    except Exception as e:
        init_results['datadog'] = False
        logger.error(f"  ❌ Datadog adapter failed: {e}")

    try:
        get_sonar_adapter()
        init_results['sonar'] = True
        logger.debug("  SonarQube adapter ready")

        # EAGER INIT: Build project key→name lookup cache at startup (not first request)
        # This moves the "✅ Built SonarQube key→name lookup with N entries" log to startup
        try:
            from api.sonar_adapter import get_project_key_to_name_lookup
            get_project_key_to_name_lookup()  # Triggers build, caches result
        except Exception as lookup_err:
            logger.warning(f"  ⚠️ SonarQube lookup cache warm-up failed: {lookup_err}")

    except Exception as e:
        init_results['sonar'] = False
        logger.error(f"  ❌ SonarQube adapter failed: {e}")

    try:
        get_jira_adapter()
        init_results['jira'] = True
        logger.debug("  Jira adapter ready")

        # NOTE: Jira doesn't need lookup cache warm-up (uses simple project keys, not UUIDs)

    except Exception as e:
        init_results['jira'] = False
        logger.error(f"  ❌ Jira adapter failed: {e}")

    # Accurate summary with degraded mode messaging
    successful = sum(1 for v in init_results.values() if v)
    total = len(init_results)

    if successful == total:
        logger.info(f"✅ All {total} SQL adapters initialized successfully")
    elif successful > 0:
        logger.warning(
            f"⚠️ {successful}/{total} SQL adapters initialized "
            f"(DEGRADED MODE - /health returns 503)"
        )
    else:
        logger.error(
            f"❌ All {total} SQL adapters FAILED to initialize "
            f"(DEGRADED MODE - /health returns 503)"
        )

    return init_results


def reset_adapters() -> None:
    """
    Reset all singletons (for testing/config reload).

    Use this when:
    - Running tests that need fresh adapter instances
    - Reloading configuration without restarting the server
    - Debugging adapter initialization issues

    NOTE: This also clears cached database schemas. After reset,
    next initialization will fetch fresh schema from PostgreSQL.
    """
    global _snyk_adapter, _datadog_adapter, _sonar_adapter

    with _snyk_lock:
        _snyk_adapter = None
        _init_timestamps.pop('snyk', None)

    with _datadog_lock:
        _datadog_adapter = None
        _init_timestamps.pop('datadog', None)

    with _sonar_lock:
        _sonar_adapter = None
        _init_timestamps.pop('sonar', None)

    with _jira_lock:
        _jira_adapter = None
        _init_timestamps.pop('jira', None)

    logger.info("🔄 All adapter singletons reset (schema cache cleared)")


def get_adapters_health() -> Dict[str, Any]:
    """
    Get health status of all SQL adapters.

    Returns detailed status for monitoring and health check endpoints.
    Use this in /health endpoint to verify adapter initialization.

    Returns:
        Dict with structure:
        {
            "status": "healthy" | "degraded" | "unhealthy",
            "adapters": {
                "snyk": {
                    "initialized": True/False,
                    "initialized_at": "2025-12-01T10:30:00" | None,
                    "schema_cached": True/False,
                    "schema_columns": 45 | 0,
                    "llm_provider": "gemini" | "openai",
                    "error": None | "error message"
                },
                "datadog": { ... }
            },
            "summary": "All adapters healthy" | "Some adapters failed"
        }

    Example usage in health endpoint:
        health = get_adapters_health()
        if health["status"] != "healthy":
            return JSONResponse(health, status_code=503)
        return JSONResponse(health, status_code=200)
    """
    health_report = {
        "status": "healthy",
        "adapters": {},
        "summary": ""
    }

    failed_adapters = []

    # Check Snyk adapter
    snyk_health = _get_adapter_health("snyk", _snyk_adapter, _init_timestamps.get('snyk'))
    health_report["adapters"]["snyk"] = snyk_health
    if not snyk_health["initialized"]:
        failed_adapters.append("snyk")

    # Check Datadog adapter
    datadog_health = _get_adapter_health("datadog", _datadog_adapter, _init_timestamps.get('datadog'))
    health_report["adapters"]["datadog"] = datadog_health
    if not datadog_health["initialized"]:
        failed_adapters.append("datadog")

    # Check SonarQube adapter
    sonar_health = _get_adapter_health("sonar", _sonar_adapter, _init_timestamps.get('sonar'))
    health_report["adapters"]["sonar"] = sonar_health
    if not sonar_health["initialized"]:
        failed_adapters.append("sonar")

    # Check Jira adapter
    jira_health = _get_adapter_health("jira", _jira_adapter, _init_timestamps.get('jira'))
    health_report["adapters"]["jira"] = jira_health
    if not jira_health["initialized"]:
        failed_adapters.append("jira")

    # Determine overall status
    if len(failed_adapters) == 0:
        health_report["status"] = "healthy"
        health_report["summary"] = "All SQL adapters initialized and ready"
    elif len(failed_adapters) < 4:  # Now 4 adapters total (Snyk, Datadog, SonarQube, Jira)
        health_report["status"] = "degraded"
        health_report["summary"] = f"Adapter(s) not ready: {', '.join(failed_adapters)}"
    else:
        health_report["status"] = "unhealthy"
        health_report["summary"] = "All SQL adapters failed to initialize"

    return health_report


def _get_adapter_health(
    name: str,
    adapter: Optional[Any],
    init_time: Optional[datetime]
) -> Dict[str, Any]:
    """
    Get health details for a single adapter.

    Args:
        name: Adapter name (snyk/datadog/sonar)
        adapter: The adapter instance or None
        init_time: When the adapter was initialized

    Returns:
        Dict with adapter health details
    """
    if adapter is None:
        return {
            "initialized": False,
            "initialized_at": None,
            "schema_cached": False,
            "schema_columns": 0,
            "llm_provider": None,
            "error": "Adapter not initialized"
        }

    try:
        # Extract schema info from adapter's sql_agent
        sql_agent = getattr(adapter, 'sql_agent', None)
        schema_columns = 0
        llm_provider = None

        if sql_agent:
            # Get cached schema column count
            table_schema = getattr(sql_agent, 'table_schema', None)
            if table_schema:
                schema_columns = len(table_schema)

            # Get LLM provider from generator
            generator = getattr(sql_agent, 'llm_generator', None)
            if generator:
                llm_provider = getattr(generator, 'provider', None)

        return {
            "initialized": True,
            "initialized_at": init_time.isoformat() if init_time else None,
            "schema_cached": schema_columns > 0,
            "schema_columns": schema_columns,
            "llm_provider": llm_provider,
            "error": None
        }

    except Exception as e:
        logger.error(f"Error checking {name} adapter health: {e}")
        return {
            "initialized": True,
            "initialized_at": init_time.isoformat() if init_time else None,
            "schema_cached": False,
            "schema_columns": 0,
            "llm_provider": None,
            "error": str(e)
        }
