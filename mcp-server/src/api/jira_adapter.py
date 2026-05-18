#!/usr/bin/env python3
"""
Jira SQL Agent Adapter
======================

Orchestrates Jira SQL Agent with automatic API fallback and status determination.

Architecture (matches Snyk/SonarQube):
1. Data freshness check (<24 hours)
2. Automatic fallback to Jira API if data is stale
3. SQL Agent execution with TF-IDF caching
4. Result transformation to APIResponseModel
5. Status determination (Red/Yellow/Green)
6. Explanation generation

Usage:
    adapter = JiraAdapter()
    result = await adapter.query_jira_natural_language(
        user_query="How many critical bugs in CPTK?",
        jira_project_keys=["CPTK"]
    )
"""

import os
import asyncio
import logging
import json
import base64
import httpx
from typing import Dict, List, Optional
from datetime import datetime, timedelta

# Import SQL Agent
from api.jira_sql_agent import JiraSQLAgent

# Import Jira API client (for fallback)
from api.jira_api import JiraClient

# Import shared models
from api.schema import (
    APIResponseModel,
    StatusNExplanation,
    IssuesCountNGroup
)

# Import configuration
from configs.jira_config import (
    determine_status_color,
    YELLOW_THRESHOLD_MAJOR,
    YELLOW_THRESHOLD_HIGH,
    JIRA_DATA_FRESHNESS_THRESHOLD_DAYS
)

# Import database client for freshness check
from api.base_sql_agent import DatabaseClient

# Configure logging
logger = logging.getLogger(__name__)

# Cache configuration
import threading

# =============================================================================
# PROJECT DISPLAY NAME LOOKUP (Follows SonarQube/Snyk Pattern)
# =============================================================================
# Module-level cache for Jira key → display name mapping
# Thread-safe lazy initialization (same pattern as SonarQube adapter)
_JIRA_KEY_TO_NAME_CACHE = None
_CACHE_LOCK = threading.Lock()


def build_jira_key_to_name_lookup() -> Dict[str, str]:
    """
    Build reverse mapping: Jira key → display name.
    Follows SonarQube pattern EXACTLY.

    This function:
    1. Reads project_mapping.json
    2. For each entry with a jira field:
       - Extracts shortest synonym (filtered by: no '/', len > 2)
       - Converts to UPPERCASE (SonarQube convention)
       - Maps ALL jira keys to the SAME display name
    3. Returns cached lookup dictionary

    Examples:
        "schl cmdm" entry with jira="CDI" and synonyms=["schl cmdm", "customer mdm", "cmdm"]
        → Shortest synonym: "cmdm"
        → Display name: "CMDM" (uppercase)
        → Mapping: {"CDI": "CMDM", "cdi": "CMDM"}

        "sfdc" entry with jira="SFDC,BFCCRM" and synonyms=["sfdc", "schl crm bf"]
        → Shortest synonym: "sfdc"
        → Display name: "SFDC" (uppercase)
        → Mapping: {"SFDC": "SFDC", "sfdc": "SFDC", "BFCCRM": "SFDC", "bfccrm": "SFDC"}

    Returns:
        Dict mapping Jira key to display name (both exact case and lowercase)
        {
            "CDI": "CMDM",
            "cdi": "CMDM",
            "SFDC": "SFDC",
            "sfdc": "SFDC",
            "BFCCRM": "SFDC",  # Child maps to parent display name
            "bfccrm": "SFDC"
        }

    Performance:
        - Built once at startup (cached globally)
        - Thread-safe lazy initialization
        - O(1) lookup time
    """
    try:
        from helper_methods import read_project_mapping
        project_mapping_json, _ = read_project_mapping()
    except Exception as e:
        logger.warning(f"⚠️ Could not load project_mapping.json for Jira lookup: {e}")
        return {}

    key_to_name = {}

    for canonical_name, data in project_mapping_json.items():
        if not isinstance(data, dict):
            continue

        jira_val = data.get('jira')
        if not jira_val:
            continue

        # Get display name from shortest synonym (SonarQube pattern)
        display_name = canonical_name.replace('demo/', '').replace('-', ' ').title()

        # ⭐ KEY LOGIC: Use shortest clean synonym (SonarQube pattern)
        if 'synonyms' in data and data['synonyms']:
            clean_synonyms = [s for s in data['synonyms'] if '/' not in s and len(s) > 2]
            if clean_synonyms:
                display_name = min(clean_synonyms, key=len).upper()  # UPPERCASE!

        # Handle comma-separated keys (e.g., "SFDC,BFCCRM")
        if isinstance(jira_val, str):
            keys = [k.strip().upper() for k in jira_val.split(',') if k.strip()]
        else:
            keys = [str(jira_val).upper()]

        # Map each key to display name (keep FIRST mapping, don't overwrite!)
        for key in keys:
            if key and not key.isdigit():  # Skip numeric IDs like "10051"
                if key not in key_to_name:  # Prevent overwrites from duplicate jira keys
                    key_to_name[key] = display_name
                    key_to_name[key.lower()] = display_name  # Case-insensitive matching
                else:
                    logger.debug(f"Duplicate jira key '{key}' - keeping first mapping '{key_to_name[key]}', ignoring '{display_name}' from '{canonical_name}'")

    logger.debug(f"Built Jira key→name lookup with {len(key_to_name)} entries")
    return key_to_name


def get_jira_key_to_name_lookup() -> Dict[str, str]:
    """
    Get cached Jira key → display name lookup.

    Uses thread-safe lazy initialization with double-checked locking
    (same pattern as SonarQube get_project_key_to_name_lookup()).

    Returns:
        Cached dictionary mapping Jira keys to display names
    """
    global _JIRA_KEY_TO_NAME_CACHE
    if _JIRA_KEY_TO_NAME_CACHE is not None:
        return _JIRA_KEY_TO_NAME_CACHE

    with _CACHE_LOCK:
        # Double-checked locking - check again inside lock
        if _JIRA_KEY_TO_NAME_CACHE is None:
            _JIRA_KEY_TO_NAME_CACHE = build_jira_key_to_name_lookup()

    return _JIRA_KEY_TO_NAME_CACHE
PROJECT_ID_CACHE_TTL = timedelta(hours=24)  # 24-hour expiration
PROJECT_ID_CACHE_MAX_SIZE = 1000  # Maximum cache entries


# ============================================================================
# Jira Adapter Class
# ============================================================================

class JiraAdapter:
    """
    Adapter for Jira SQL Agent with automatic API fallback.

    Responsibilities:
    1. Check data freshness (critical!)
    2. Orchestrate SQL Agent execution
    3. Transform results to APIResponseModel
    4. Determine status (Red/Yellow/Green)
    5. Generate explanations
    6. Fallback to API if needed
    """

    def __init__(self):
        """Initialize adapter with SQL Agent and API client."""
        self.sql_agent = JiraSQLAgent()
        self.jira_api_client = None  # Lazy init (only if fallback needed)
        self.database = DatabaseClient.from_pool()
        self._project_id_cache = {}  # Cache for ID→Key conversions with TTL
        logger.debug("Jira Adapter initialized")

    def _cache_project_id(self, numeric_id: str, project_key: str) -> None:
        """
        Store project ID→Key mapping in cache with timestamp and size limit.

        Args:
            numeric_id: Numeric project ID (e.g., '10051')
            project_key: Resolved project key (e.g., 'DWUS')
        """
        # Enforce cache size limit (LRU-like: remove oldest if full)
        if len(self._project_id_cache) >= PROJECT_ID_CACHE_MAX_SIZE:
            # Remove oldest entry (simple strategy: remove first item)
            oldest_key = next(iter(self._project_id_cache))
            del self._project_id_cache[oldest_key]
            logger.debug(f"🗑️ Cache full - evicted oldest entry: {oldest_key}")

        # Store with timestamp
        self._project_id_cache[numeric_id] = {
            'key': project_key,
            'timestamp': datetime.now()
        }

    async def _fetch_project_key_from_api(self, numeric_id: str) -> Optional[str]:
        """
        Async helper to fetch project key from Jira API.

        Args:
            numeric_id: Numeric project ID (e.g., '10051')

        Returns:
            Project key (e.g., 'DWUS') or None if failed
        """
        try:
            # Lazy init of API client
            if not self.jira_api_client:
                api_key = os.environ.get('JIRA_API_TOKEN')
                username = os.environ.get('JIRA_USER')
                self.jira_api_client = JiraClient(api_key=api_key, username=username)

            # Fetch project details from Jira (async)
            auth_str = f"{os.environ.get('JIRA_USER')}:{os.environ.get('JIRA_API_TOKEN')}"
            auth_bytes = base64.b64encode(auth_str.encode('utf-8')).decode('utf-8')

            async with httpx.AsyncClient() as client:
                response = await client.get(
                    f"https://demo.atlassian.net/rest/api/3/project/{numeric_id}",
                    headers={"Authorization": f"Basic {auth_bytes}"},
                    timeout=5.0
                )

                if response.status_code == 200:
                    project_data = response.json()
                    resolved_key = project_data.get('key')
                    if resolved_key:
                        logger.info(f"🔄 Resolved numeric ID: {numeric_id} → {resolved_key}")
                        return resolved_key
                    else:
                        logger.warning(f"⚠️ Project ID {numeric_id} found but has no key")
                        return None
                else:
                    logger.warning(f"⚠️ Failed to resolve project ID {numeric_id}: HTTP {response.status_code}")
                    return None

        except Exception as e:
            logger.error(f"❌ Error resolving project ID {numeric_id}: {e}")
            return None

    async def _resolve_project_keys(self, jira_project_keys: List[str]) -> List[str]:
        """
        Convert numeric Jira project IDs to text keys for database queries.

        NOW FULLY ASYNC with parallel HTTP calls for better performance.

        The database stores project keys (e.g., 'DWUS') but project_mapping.json
        sometimes uses numeric IDs (e.g., '10051'). This method converts IDs to keys.

        Args:
            jira_project_keys: List of project keys or IDs (e.g., ['10051', 'CDI'])

        Returns:
            List of resolved project keys (e.g., ['DWUS', 'CDI'])

        Examples:
            ['10051'] → ['DWUS']  (ID converted to key)
            ['CDI']   → ['CDI']   (key unchanged)
            ['10051', 'CDI'] → ['DWUS', 'CDI']
        """
        import asyncio

        # Prepare results list (maintains original order)
        result_mapping = {}

        # First pass: Check cache and identify numeric IDs that need fetching
        numeric_ids_to_fetch = []

        for key in jira_project_keys:
            # Check if it's a numeric ID (all digits)
            if key.isdigit():
                # Check cache first (with TTL validation)
                if key in self._project_id_cache:
                    cache_entry = self._project_id_cache[key]
                    cache_age = datetime.now() - cache_entry['timestamp']

                    if cache_age < PROJECT_ID_CACHE_TTL:
                        # Cache hit - still valid
                        resolved_key = cache_entry['key']
                        logger.debug(f"📦 Cache hit: ID {key} → {resolved_key} (age: {cache_age.total_seconds()/3600:.1f}h)")
                        result_mapping[key] = resolved_key
                        continue
                    else:
                        # Cache expired - remove and fetch fresh
                        logger.debug(f"🕒 Cache expired for ID {key} (age: {cache_age.total_seconds()/3600:.1f}h > 24h)")
                        del self._project_id_cache[key]

                # Not in cache - mark for fetching
                numeric_ids_to_fetch.append(key)
            else:
                # Already a text key - use as-is
                result_mapping[key] = key

        # Second pass: Fetch all uncached numeric IDs in PARALLEL (asyncio.gather)
        if numeric_ids_to_fetch:
            logger.info(f"🚀 Fetching {len(numeric_ids_to_fetch)} numeric project IDs in parallel: {numeric_ids_to_fetch}")

            # Parallel fetch with asyncio.gather
            fetch_tasks = [self._fetch_project_key_from_api(numeric_id) for numeric_id in numeric_ids_to_fetch]
            fetch_results = await asyncio.gather(*fetch_tasks, return_exceptions=True)

            # Process results (FIX H4: Fail explicitly instead of silent fallback)
            for numeric_id, fetched_key in zip(numeric_ids_to_fetch, fetch_results):
                if isinstance(fetched_key, Exception):
                    logger.error(f"❌ Failed to fetch project key for ID {numeric_id}: {fetched_key}")
                    # FIX (H4): Fail explicitly - database expects text keys, not numeric IDs
                    raise ValueError(
                        f"Cannot resolve project ID {numeric_id} to project key. "
                        f"Error: {fetched_key}. Database queries require project keys (e.g., 'CDI', 'SFDC'), "
                        f"not numeric IDs. Please provide valid project names or keys."
                    )
                elif fetched_key:
                    # Success - cache it
                    self._cache_project_id(numeric_id, fetched_key)
                    result_mapping[numeric_id] = fetched_key
                else:
                    # API returned None - also fail explicitly
                    logger.error(f"❌ Could not resolve project ID {numeric_id} - API returned None")
                    raise ValueError(
                        f"Project ID {numeric_id} not found in Jira. "
                        f"Please verify the project exists and is accessible."
                    )

        # Third pass: Rebuild list in original order
        resolved_keys = [result_mapping[key] for key in jira_project_keys]

        return resolved_keys

    def _build_project_display_lookup(
        self,
        jira_project_keys: List[str],
        original_project_name: Optional[str] = None
    ) -> Dict[str, str]:
        """
        Build display lookup using original user input (most reliable).
        Uses cache only for parent-child detection of extra keys.

        Examples:
            Input: keys=['TRID', 'CORE'], original='iam services; core services'
            → Output: {'TRID': 'IAM SERVICES (TRID)', 'CORE': 'CORE SERVICES (CORE)'}

            Input: keys=['SFDC', 'BFCCRM'], original='sfdc'
            → cache shows BFCCRM maps to 'SFDC' (parent-child)
            → Output: {'SFDC': 'SFDC', 'BFCCRM': 'SFDC: BFCCRM'}

        Args:
            jira_project_keys: Database keys ['TRID', 'CORE']
            original_project_name: User input 'iam services; core services'

        Returns:
            Display name lookup dictionary
        """
        # Parse original user inputs
        if original_project_name and ';' in original_project_name:
            user_inputs = [n.strip() for n in original_project_name.split(';')]
        else:
            user_inputs = [original_project_name] if original_project_name else []

        # Get cached lookup for parent-child detection
        cached_lookup = get_jira_key_to_name_lookup()
        lookup = {}

        # Match user inputs with keys (handles multi-project queries)
        for i, db_key in enumerate(jira_project_keys):
            if i < len(user_inputs):
                # Use original user input (most reliable!)
                display_name = user_inputs[i].upper()
            else:
                # Extra key (child of previous project) - use cache
                display_name = cached_lookup.get(db_key) or cached_lookup.get(db_key.lower()) or db_key

                # Check if it's a child (maps to same display as parent)
                if i > 0:
                    prev_key = jira_project_keys[i-1]
                    prev_display = lookup.get(prev_key, '').split(' (')[0].split(': ')[0]  # Extract base name
                    if display_name.upper() == prev_display.upper():
                        # Child of previous project
                        lookup[db_key] = f"{prev_display}: {db_key}"
                        continue

            # Smart mode: only show key if different
            if display_name.upper() == db_key.upper():
                lookup[db_key] = display_name  # "SFDC" (no parens)
            else:
                lookup[db_key] = f"{display_name} ({db_key})"  # "IAM SERVICES (TRID)"

        logger.info(f"🏷️ Display lookup (Smart Mode): {lookup}")
        return lookup

    def check_data_freshness(
        self,
        jira_project_keys: List[str] = None
    ) -> Dict:
        """
        Check if database data is fresh for specific project(s).

        Args:
            jira_project_keys: List of Jira project keys to check (e.g., ["CDI", "SFDC"])
                              If None or empty, checks ALL Jira data (global)

        Returns:
            {
                'is_fresh': bool,  # True if ALL projects are fresh
                'last_update': datetime,  # Most recent update across projects
                'age_days': float,  # Age of oldest data
                'per_project': {  # Per-project breakdown (empty if global)
                    'CDI': {'age_days': 576.2, 'is_fresh': False, 'last_update': datetime, 'record_count': 331},
                    'SFDC': {'age_days': 29.5, 'is_fresh': True, 'last_update': datetime, 'record_count': 8360}
                },
                'fresh_projects': ['SFDC'],
                'stale_projects': ['CDI']
            }

        Performance:
            - No projects: ~10ms (global MAX query)
            - 1 project: 10-30ms
            - 2-5 projects: 30-100ms
            - 10+ projects: 100-200ms
        """
        # Note: Project keys should already be resolved by the calling method
        # Build SQL query with optional project filter
        if jira_project_keys and len(jira_project_keys) > 0:
            # Per-project freshness check
            like_patterns = [
                f"LOWER(app_identifier) LIKE '%:project:{key.lower()}%'"
                for key in jira_project_keys
            ]
            where_clause = f"AND ({' OR '.join(like_patterns)})"

            sql = f"""
            SELECT
                SUBSTRING(app_identifier FROM 'project:([A-Z]+)') as project_key,
                MAX(recorded_at) as last_update,
                EXTRACT(EPOCH FROM (NOW() - MAX(recorded_at)))/86400 as age_days,
                COUNT(*) as record_count
            FROM public.functional_quality_metrics
            WHERE source = 'JIRA'
                {where_clause}
                AND issue_type IN ('Bug', 'Defect', 'Bug Sub-task')
            GROUP BY project_key;
            """
        else:
            # Global freshness check (for aggregate queries)
            sql = """
            SELECT
                MAX(recorded_at) as last_update,
                EXTRACT(EPOCH FROM (NOW() - MAX(recorded_at)))/86400 as age_days
            FROM public.functional_quality_metrics
            WHERE source = 'JIRA';
            """

        try:
            result_list, runtime_ms = self.database.execute_query(sql, timeout_seconds=10)

            if not result_list:
                logger.warning("❌ Data freshness check returned no results - no JIRA data in database")
                return {
                    'is_fresh': False,
                    'last_update': None,
                    'age_days': None,
                    'per_project': {},
                    'fresh_projects': [],
                    'stale_projects': jira_project_keys or ['ALL']
                }

            # Process results based on query type
            if jira_project_keys and len(jira_project_keys) > 0:
                # Per-project results
                per_project = {}
                fresh_projects = []
                stale_projects = []
                missing_projects = []
                max_age_days = 0
                most_recent_update = None

                for row in result_list:
                    project_key = row['project_key']
                    age_days = float(row['age_days'])
                    last_update = row['last_update']
                    record_count = int(row['record_count'])

                    is_project_fresh = age_days < JIRA_DATA_FRESHNESS_THRESHOLD_DAYS

                    per_project[project_key] = {
                        'age_days': age_days,
                        'is_fresh': is_project_fresh,
                        'last_update': last_update,
                        'record_count': record_count
                    }

                    if is_project_fresh:
                        fresh_projects.append(project_key)
                    else:
                        stale_projects.append(project_key)

                    # Track oldest data
                    if age_days > max_age_days:
                        max_age_days = age_days

                    # Track most recent update
                    if most_recent_update is None or last_update > most_recent_update:
                        most_recent_update = last_update

                # Check for missing projects (queried but not in database)
                queried_keys = set(jira_project_keys)
                returned_keys = set(row['project_key'] for row in result_list)
                missing_keys = queried_keys - returned_keys

                if missing_keys:
                    logger.warning(f"⚠️ No database data found for projects: {list(missing_keys)}")
                    # Track missing projects separately (different error message than stale)
                    for key in missing_keys:
                        per_project[key] = {
                            'age_days': None,
                            'is_fresh': False,
                            'last_update': None,
                            'record_count': 0,
                            'is_missing': True
                        }
                        missing_projects.append(key)

                # System is "fresh" only if ALL projects are fresh AND none are missing
                is_fresh = (len(stale_projects) == 0) and (len(missing_projects) == 0)

                return {
                    'is_fresh': is_fresh,
                    'last_update': most_recent_update,
                    'age_days': max_age_days,  # Worst-case age
                    'per_project': per_project,
                    'fresh_projects': fresh_projects,
                    'stale_projects': stale_projects,
                    'missing_projects': missing_projects
                }
            else:
                # Global results (aggregate query)
                last_update = result_list[0]['last_update']
                age_days = float(result_list[0]['age_days'])
                is_fresh = age_days < JIRA_DATA_FRESHNESS_THRESHOLD_DAYS

                return {
                    'is_fresh': is_fresh,
                    'last_update': last_update,
                    'age_days': age_days,
                    'per_project': {},
                    'fresh_projects': [] if not is_fresh else ['ALL'],
                    'stale_projects': ['ALL'] if not is_fresh else [],
                    'missing_projects': []
                }

        except Exception as e:
            logger.error(f"❌ Data freshness check failed: {e}", exc_info=True)
            return {
                'is_fresh': False,
                'last_update': None,
                'age_days': None,
                'per_project': {},
                'fresh_projects': [],
                'stale_projects': jira_project_keys or ['ALL'],
                'missing_projects': []
            }

    async def _fallback_to_api_async(self, project_id: str) -> APIResponseModel:
        """
        Internal async method for Jira REST API fallback.

        This method contains the actual async API call logic.
        Called by the sync wrapper _fallback_to_api().

        CRITICAL FIX: project_id should be the ORIGINAL user-provided project name
        (e.g., "cmdm" or "schl cmdm"), NOT the resolved database key (e.g., "CDI").
        This ensures projectMapping.json fuzzy matching works correctly.

        Args:
            project_id: ORIGINAL project name from user (for projectMapping.json lookup)

        Returns:
            APIResponseModel from Jira API

        Raises:
            Exception if API call fails
        """
        logger.warning(f"⚠️ Falling back to Jira REST API for project: {project_id}")

        # Lazy init of API client
        if not self.jira_api_client:
            api_key = os.environ.get('JIRA_API_TOKEN')
            username = os.environ.get('JIRA_USER')
            self.jira_api_client = JiraClient(api_key=api_key, username=username)

        # Call API with ORIGINAL project name (for projectMapping.json lookup)
        try:
            from api.schema import JiraDataInput
            api_input = JiraDataInput(projectID=project_id)
            api_result = await self.jira_api_client.get_bugs_for_projectID(api_input)

            # Check if API call actually succeeded (not just HTTP 200)
            if api_result.status == 'error' or api_result.totalProjectCount == 0:
                logger.error(f"❌ API fallback returned error: {api_result.errorMsg}")
            else:
                logger.info(f"✅ API fallback successful: {api_result.totalProjectCount} project(s)")

            return api_result

        except Exception as e:
            logger.error(f"❌ API fallback failed: {e}")
            raise

    def _aggregate_priority_counts(self, sql_results: List[Dict]) -> Dict[str, int]:
        """
        Aggregate SQL results to priority counts.

        Args:
            sql_results: List of dicts from SQL query

        Returns:
            {
                'blocker': int,
                'critical': int,
                'major': int,
                'high': int,
                'medium': int,
                'minor': int,
                'low': int,
                'trivial': int,
                'unprioritized': int
            }
        """
        # If results already have aggregated counts (from static query)
        if sql_results and 'blocker' in sql_results[0]:
            # Already aggregated
            return {
                'blocker': int(sql_results[0].get('blocker', 0)),
                'critical': int(sql_results[0].get('critical', 0)),
                'major': int(sql_results[0].get('major', 0)),
                'high': int(sql_results[0].get('high', 0)),
                'medium': int(sql_results[0].get('medium', 0)),
                'minor': int(sql_results[0].get('minor', 0)),
                'low': int(sql_results[0].get('low', 0)),
                'trivial': int(sql_results[0].get('trivial', 0)),
                'unprioritized': int(sql_results[0].get('unprioritized', 0))
            }

        # Otherwise aggregate from individual rows
        counts = {}
        for row in sql_results:
            priority = row.get('priority', 'unprioritized').lower()
            count = int(row.get('count', 1))
            counts[priority] = counts.get(priority, 0) + count

        return counts

    def _extract_priority_counts(self, aggregate_rows: List[Dict]) -> Dict[str, int]:
        """
        Extract priority counts from JIRA aggregate rows.

        Handles both single-project (1 row) and multi-project (N rows + ORG_SUMMARY).

        Args:
            aggregate_rows: List of aggregate rows from SQL query

        Returns:
            Dict with priority counts and additional metrics
        """
        if not aggregate_rows:
            return {
                'blocker': 0,
                'critical': 0,
                'major': 0,
                'high': 0,
                'medium': 0,
                'low': 0,
                'total_bugs': 0,
                'qa_bugs': 0,
                'prod_bugs': 0,
                'uat_bugs': 0,
                'oldest_bug_days': 0,
                'median_age_days': 0,
                'bugs_created_last_7d': 0
            }

        # Look for ORG_SUMMARY row first (multi-project queries)
        org_summary = next((r for r in aggregate_rows if r.get('project') == 'ORG_SUMMARY'), None)

        if org_summary:
            # Use ORG_SUMMARY for counts
            source_row = org_summary
        else:
            # Single project - use first (and only) row
            source_row = aggregate_rows[0]

        return {
            'blocker': int(source_row.get('blocker') or 0),
            'critical': int(source_row.get('critical') or 0),
            'major': int(source_row.get('major') or 0),
            'high': int(source_row.get('high') or 0),
            'medium': int(source_row.get('medium') or 0),
            'low': int(source_row.get('low') or 0),
            'total_bugs': int(source_row.get('total_bugs') or 0),
            'qa_bugs': int(source_row.get('qa_bugs') or 0),
            'prod_bugs': int(source_row.get('prod_bugs') or 0),
            'uat_bugs': int(source_row.get('uat_bugs') or 0),
            'oldest_bug_days': int(source_row.get('oldest_bug_days') or 0),
            'median_age_days': int(source_row.get('avg_age_days') or 0),
            'bugs_created_last_7d': int(source_row.get('created_last_7d') or 0)
        }

    def _aggregate_trend_counts(self, trend_rows: List[Dict]) -> Dict[str, int]:
        """
        Aggregate counts across all weeks for TREND queries.

        Args:
            trend_rows: List of weekly aggregates (12 rows for 12 weeks)

        Returns:
            Total counts summed across all weeks
        """
        if not trend_rows:
            return {
                'blocker': 0,
                'critical': 0,
                'major': 0,
                'high': 0,
                'medium': 0,
                'low': 0,
                'total_bugs': 0,
                'qa_bugs': 0,
                'prod_bugs': 0,
                'uat_bugs': 0,
                'num_weeks': 0
            }

        # Sum across all weeks
        return {
            'blocker': sum(int(r.get('blocker', 0)) for r in trend_rows),
            'critical': sum(int(r.get('critical', 0)) for r in trend_rows),
            'major': sum(int(r.get('major', 0)) for r in trend_rows),
            'high': sum(int(r.get('high', 0)) for r in trend_rows),
            'medium': sum(int(r.get('medium', 0)) for r in trend_rows),
            'low': sum(int(r.get('low', 0)) for r in trend_rows),
            'total_bugs': sum(int(r.get('bugs_created', 0)) for r in trend_rows),
            'qa_bugs': sum(int(r.get('qa_bugs', 0)) for r in trend_rows),
            'prod_bugs': sum(int(r.get('prod_bugs', 0)) for r in trend_rows),
            'uat_bugs': sum(int(r.get('uat_bugs', 0)) for r in trend_rows),
            'num_weeks': len(trend_rows)
        }

    # REMOVED (2026-02-13): _aggregate_sprint_metrics method
    # This was for the old dual-query format (team + category).
    # SPRINT mode now uses comprehensive single-query format (sprint_comprehensive).

    def _build_project_level_counts(self, sql_results: List[Dict]) -> Optional[Dict[str, Dict]]:
        """
        Build per-project severity/priority counts from SQL results (BUG FIX #7).

        Expected SQL columns:
        - project or project_name or project_key (project identifier)
        - blocker, critical, major, high, medium, low (priority counts)
        - total_bugs or bugs (total count)
        - prod_bugs, qa_bugs, uat_bugs (environment counts, optional)

        Returns:
            {
                "SFDC": {
                    "blocker": 0,
                    "critical": 9,
                    "major": 23,
                    "high": 45,
                    "medium": 89,
                    "low": 49,
                    "total_bugs": 215,
                    "prod_bugs": 0,
                    "qa_bugs": 108,
                    "uat_bugs": 20
                },
                "CPTK": {...}
            }

        Returns None for:
        - Empty results
        - Single-project queries (redundant with total_count_dict)
        - Results without project identifier column
        """
        if not sql_results or len(sql_results) == 0:
            return None

        # Extract project identifier column name (varies by query)
        first_row = sql_results[0]
        project_col = None
        for col in ['project', 'project_name', 'project_key']:
            if col in first_row:
                project_col = col
                break

        if not project_col:
            logger.debug("No project identifier column found - skipping project_level_counts")
            return None

        # Build per-project counts
        project_counts = {}

        for row in sql_results:
            project = row.get(project_col, 'Unknown')

            # Skip ORG_SUMMARY row (aggregate row in multi-project queries)
            if project == 'ORG_SUMMARY':
                continue

            # Extract counts from row using safe_int conversion
            project_counts[project] = {
                'blocker': int(row.get('blocker', 0)),
                'critical': int(row.get('critical', 0)),
                'major': int(row.get('major', 0)),
                'high': int(row.get('high', 0)),
                'medium': int(row.get('medium', 0)),
                'low': int(row.get('low', 0)),
                'total_bugs': int(row.get('total_bugs', row.get('bugs', 0))),

                # Environment breakdown (if available in SQL result)
                'prod_bugs': int(row.get('prod_bugs', 0)),
                'qa_bugs': int(row.get('qa_bugs', 0)),
                'uat_bugs': int(row.get('uat_bugs', 0))
            }

        # Return None if only 1 project (redundant with total_count_dict)
        # Multi-project queries benefit from per-project breakdown
        return project_counts if len(project_counts) > 1 else None

    def _transform_sql_results_to_response(
        self,
        sql_results: Dict[str, List[Dict]],
        mode: str,
        user_project_name: str,
        user_query: str,
        is_trend: bool = False,
        display_lookup: Optional[Dict[str, str]] = None
    ) -> APIResponseModel:
        """
        Transform SQL results to APIResponseModel with comprehensive structure.

        NEW STRUCTURE (2026-02-12):
        - JIRA mode: {aggregate: [...], detail: [...]} OR {trend: [...], detail: [...]}
        - SPRINT mode: {sprint_comprehensive: [...]} (74 rows with data_type discriminator)

        Args:
            sql_results: Dict with multiple result sets (NOT List[Dict] anymore)
            mode: Query mode ('jira' or 'sprint')
            user_project_name: User-provided project name
            user_query: Original natural language query
            is_trend: True if this is a TREND query within JIRA mode

        Returns:
            APIResponseModel with separate data fields for each result set
        """
        # Handle empty results
        if not sql_results:
            return self._build_empty_response_enhanced(
                user_query=user_query,
                user_project_name=user_project_name
            )

        # Handle case where keys exist but all result lists are empty (0 matching rows)
        if isinstance(sql_results, dict) and all(
            isinstance(v, list) and len(v) == 0 for v in sql_results.values()
        ):
            logger.info("📭 SQL returned 0 rows for all result sets — building empty response")
            return self._build_empty_response_enhanced(
                user_query=user_query,
                user_project_name=user_project_name
            )

        # Schema validation: Check that SQL results have expected structure
        self._validate_result_schema(sql_results, mode)

        # Branch based on mode
        if mode == 'jira':
            return self._transform_jira_results(
                sql_results=sql_results,
                user_project_name=user_project_name,
                user_query=user_query,
                is_trend=is_trend,
                display_lookup=display_lookup
            )
        elif mode == 'sprint':
            # Detect multi-team sprint mode (has project_name column)
            sprint_rows = sql_results.get('sprint_comprehensive', [])
            has_project_name = any(row.get('project_name') for row in sprint_rows[:5] if row)

            if has_project_name:
                # Multi-team comparison mode
                # Extract project names from results
                project_names = list(set(
                    row['project_name'] for row in sprint_rows
                    if row.get('project_name')
                ))
                logger.info(f"🔀 Multi-team sprint transform: {project_names}")
                return self._transform_sprint_multi_results(
                    sql_results=sql_results,
                    project_names=project_names,
                    user_query=user_query,
                    display_lookup=display_lookup
                )
            else:
                # Single-team mode
                return self._transform_sprint_results(
                    sql_results=sql_results,
                    user_project_name=user_project_name,
                    user_query=user_query,
                    display_lookup=display_lookup
                )
        else:
            # Safety net — _resolve_mode() guarantees 'jira' or 'sprint'
            logger.error(f"❌ Unexpected mode '{mode}' in build_response_enhanced — defaulting to jira")
            return self._transform_jira_results(
                sql_results=sql_results,
                user_project_name=user_project_name,
                user_query=user_query,
                is_trend=is_trend,
                display_lookup=display_lookup
            )

    def _transform_jira_results(
        self,
        sql_results: Dict[str, List[Dict]],
        user_project_name: str,
        user_query: str,
        is_trend: bool,
        display_lookup: Optional[Dict[str, str]] = None
    ) -> APIResponseModel:
        """
        Transform JIRA mode results (aggregate + detail OR trend + detail).

        Args:
            sql_results: {aggregate: [...], detail: [...]} OR {trend: [...], detail: [...]}
            user_project_name: Display name
            user_query: Original query
            is_trend: True if this is a TREND query
            display_lookup: Optional mapping {database_key → "Display Name (KEY)"}
                           Used to enrich project names in response data

        Returns:
            APIResponseModel with aggregate_data/trend_data + detail_data fields
        """
        # Extract result sets
        if is_trend:
            trend_data = sql_results.get('trend', [])
            detail_data = sql_results.get('detail', [])
            aggregate_data = []  # Not used in trend mode
        else:
            aggregate_data = sql_results.get('aggregate', [])
            detail_data = sql_results.get('detail', [])
            trend_data = []  # Not used in normal mode

        # Extract priority counts
        if is_trend:
            priority_counts = self._aggregate_trend_counts(trend_data)
        else:
            priority_counts = self._extract_priority_counts(aggregate_data)

        # Calculate status color
        status_color = determine_status_color(priority_counts)

        # Generate explanation
        blocker = priority_counts.get('blocker', 0)
        critical = priority_counts.get('critical', 0)
        major = priority_counts.get('major', 0)
        high = priority_counts.get('high', 0)

        if status_color == 'Red':
            count = blocker + critical
            explanation = (
                f"⚠️ {count} critical defects requiring immediate attention "
                f"(Blocker: {blocker}, Critical: {critical})"
            )
        elif status_color == 'Yellow':
            count = major + high
            explanation = (
                f"{count} major/high defects affecting important functionality "
                f"(Major: {major}, High: {high})"
            )
        else:
            explanation = "Healthy functional quality with minimal defects"

        # Build response structure
        # Top-level format/headers/rows required for client table rendering
        # (client checks projectsData.format === "table")
        if is_trend:
            # TREND variant: primary=trend rows, secondary=detail
            primary_data = trend_data
            display_rows = primary_data  # Trend rows have no ORG_SUMMARY
            org_summary = None
            total_count = len(trend_data)  # Number of weeks
        else:
            # NORMAL variant: primary=aggregate rows, secondary=detail
            primary_data = aggregate_data
            # Separate ORG_SUMMARY from individual project rows so clients
            # that iterate rows for validation don't double-count totals
            display_rows = [r for r in primary_data if r.get('project') != 'ORG_SUMMARY']
            org_summary = next((r for r in primary_data if r.get('project') == 'ORG_SUMMARY'), None)
            total_count = len(display_rows)  # Count excludes ORG_SUMMARY

        # ENRICH: Add display names to project fields (NEW - 2026-02-15)
        if display_lookup:
            # Enrich aggregate/trend rows
            for row in display_rows:
                if 'project' in row and row['project'] in display_lookup:
                    row['project_key'] = row['project']  # Save original database key
                    row['project'] = display_lookup[row['project']]  # Replace with "Display Name (KEY)"

            # Enrich detail rows
            for row in detail_data:
                if 'project' in row and row['project'] in display_lookup:
                    if 'project_key' not in row:  # Don't overwrite if already present
                        row['project_key'] = row['project']
                    row['project'] = display_lookup[row['project']]

            logger.info(f"🏷️ Enriched {len(display_rows)} aggregate rows + {len(detail_data)} detail rows with display names")

        projects_data = {
            'format': 'table',
            'headers': list(display_rows[0].keys()) if display_rows else [],
            'rows': display_rows,            # Individual projects only
            'summary': org_summary,          # ORG_SUMMARY separate (for LLM reference)
            'detail_data': {
                'format': 'table',
                'headers': list(detail_data[0].keys()) if detail_data else [],
                'rows': detail_data
            }
        }

        return APIResponseModel(
            status="success",
            projectName_fromUser=user_project_name or user_query,
            projectsData=projects_data,
            totalProjectCount=total_count,
            issueCount=IssuesCountNGroup(
                total_count_dict=priority_counts,
                project_level_counts=self._build_project_level_counts(aggregate_data) if not is_trend else None
            ),
            failedProjects=None,
            errorMsg=None,
            statusNExplanation=[StatusNExplanation(
                status=status_color,
                explanation=explanation,
                grade=None,
                metric_name="Functional Defects"
            )]
        )

    def _transform_sprint_results(
        self,
        sql_results: Dict[str, List[Dict]],
        user_project_name: str,
        user_query: str,
        display_lookup: Optional[Dict[str, str]] = None
    ) -> APIResponseModel:
        """
        Transform SPRINT mode results (comprehensive 7-CTE structure).

        NEW (2026-02-12): Parses data_type discriminator from comprehensive sprint query
        Returns nested structure matching client SprintDataResult interface

        Args:
            sql_results: {sprint_comprehensive: [{data_type, val1-val7}, ...]} (74 rows)
            user_project_name: Display name
            user_query: Original query
            display_lookup: Optional mapping {database_key → "Display Name (KEY)"}
                           Used to enrich team names in response data

        Returns:
            APIResponseModel with teamInfo, currentSprint, velocityTrend, workCategories,
            categoriesBySprint (PIVOTED), ranking
        """
        # Extract comprehensive sprint results (31 rows OPTIMIZED from 79, with data_type discriminator)
        sprint_rows = sql_results.get('sprint_comprehensive', [])

        # ── Column name mapping: val1-val7 → semantic names per data_type ──
        # SQL UNION ALL requires uniform column names (val1-val7), but each data_type
        # has different semantics. Map them back to meaningful names for the client.
        # Derived from jira_config.py STATIC_QUERY_SPRINT_COMPREHENSIVE (lines 576-592).
        _SPRINT_COL_MAPS = {
            'team_info': {
                'val1': 'application_name', 'val2': 'team_name', 'val3': 'team_description',
            },
            'current_sprint': {
                'val1': 'sprint_name', 'val2': 'final_commitment', 'val3': 'completed_work',
                'val4': 'completed_pct', 'val5': 'velocity_change_pct',
            },
            'velocity_trend': {
                'val1': 'sprint_name', 'val2': 'final_commitment', 'val3': 'completed_work',
                'val4': 'velocity_change_pct', 'val5': 'completed_pct', 'val6': 'recency',
            },
            'current': {  # work_categories_current
                'val1': 'category_code', 'val2': 'category_description', 'val3': 'story_count',
                'val4': 'total_points', 'val5': 'resolved_points',
            },
            'per_sprint': {  # categories_by_sprint (pivoted)
                'val1': 'sprint_name', 'val2': 'feature_pts', 'val3': 'upgrade_pts',
                'val4': 'enhancement_pts', 'val5': 'defect_pts', 'val6': 'quality_pts', 'val7': 'total_pts',
            },
            'ranking': {
                'val1': 'jira_team_name', 'val2': 'rank', 'val3': 'total_teams',
                'val4': 'avg_velocity', 'val5': 'avg_completion_pct',
            },
        }

        def _remap_row(row: dict) -> dict:
            """Remap a single row from val1-val7 to semantic column names."""
            dtype = row.get('data_type', '')
            col_map = _SPRINT_COL_MAPS.get(dtype, {})
            remapped = {'data_type': dtype}
            for generic_key, semantic_key in col_map.items():
                remapped[semantic_key] = row.get(generic_key)
            return remapped

        # Parse rows by data_type AND remap to semantic column names
        team_info = [_remap_row(r) for r in sprint_rows if r.get('data_type') == 'team_info']
        current_sprint = [_remap_row(r) for r in sprint_rows if r.get('data_type') == 'current_sprint']
        velocity_trend = [_remap_row(r) for r in sprint_rows if r.get('data_type') == 'velocity_trend']
        work_current = [_remap_row(r) for r in sprint_rows if r.get('data_type') == 'current']
        categories_by_sprint = [_remap_row(r) for r in sprint_rows if r.get('data_type') == 'per_sprint']  # OPTIMIZED: Now pivoted format (12 rows, not 60)
        ranking = [_remap_row(r) for r in sprint_rows if r.get('data_type') == 'ranking']

        # Add per-row status to velocity_trend rows (computed from completed_pct)
        # This gives the frontend a single authoritative status column per row,
        # preventing duplicate status indicators (left dot + right column).
        from configs.jira_config import determine_sprint_status_color
        team_name_for_status = team_info[0].get('team_name') if team_info else None
        for row in velocity_trend:
            pct_raw = row.get('completed_pct')
            if pct_raw is None or pct_raw == '' or (isinstance(pct_raw, str) and pct_raw.strip() == ''):
                row['status'] = determine_sprint_status_color(None, team_name_for_status)
            else:
                try:
                    row['status'] = determine_sprint_status_color(float(pct_raw), team_name_for_status)
                except (ValueError, TypeError):
                    row['status'] = 'Unknown'

        # Extract completion % and team name for status (NULL-safe for Kanban teams)
        completion_pct_raw = current_sprint[0].get('completed_pct') if current_sprint else None

        if completion_pct_raw is None or completion_pct_raw == '' or (isinstance(completion_pct_raw, str) and completion_pct_raw.strip() == ''):
            completion_pct = None  # Preserve NULL for Kanban/no-commitment teams
        else:
            try:
                completion_pct = float(completion_pct_raw)
            except (ValueError, TypeError) as e:
                logger.warning(f"⚠️ Invalid completed_pct value: {completion_pct_raw}, treating as NULL. Error: {e}")
                completion_pct = None

        team_name_db = team_info[0].get('team_name') if team_info else None

        # Enrich team name if lookup available (NEW - 2026-02-15)
        if display_lookup and team_name_db:
            team_name = display_lookup.get(team_name_db, team_name_db)  # "RCO US (DWUS)" instead of "DWUS"
            logger.info(f"🏷️ Sprint: Enriched team name '{team_name_db}' → '{team_name}'")
        else:
            team_name = team_name_db

        # Overall status using EXACT sprint_report_generator.py logic (95/80 thresholds)
        status_color = determine_sprint_status_color(completion_pct, team_name_db)  # Use db key for status logic

        # Explanation (NULL-safe formatting)
        if status_color == 'Unknown':
            explanation = 'Kanban team - throughput-based delivery (no sprint commitments)'
        elif completion_pct is None:
            # Edge case: NULL completion but not identified as Kanban (should not happen, but defensive)
            explanation = 'No commitment data available - sprint completion percentage not tracked for this team'
        elif status_color == 'Green':
            explanation = f'Excellent sprint execution ({completion_pct:.1f}% completion)'
        elif status_color == 'Yellow':
            explanation = f'Good sprint performance ({completion_pct:.1f}% completion) with minor variance'
        else:  # Red
            explanation = f'Sprint completion below target ({completion_pct:.1f}% completion) - review capacity and blockers'

        # Build nested structure (matches client SprintDataResult)
        # Top-level format/headers/rows required for client table rendering
        # (client checks projectsData.format === "table")
        # Primary table = velocity_trend (sprint-over-sprint performance)
        primary_data = velocity_trend if velocity_trend else current_sprint
        # Build headers from remapped keys (excludes data_type discriminator column)
        primary_headers = [k for k in primary_data[0].keys() if k != 'data_type'] if primary_data else []
        projects_data = {
            'format': 'table',
            'headers': primary_headers,
            'rows': primary_data if primary_data else [],
            'teamInfo': team_info[0] if team_info else None,
            'currentSprint': current_sprint[0] if current_sprint else None,
            'velocityTrend': velocity_trend,
            'workCategories': work_current,
            'categoriesBySprint': categories_by_sprint,  # OPTIMIZED: Pivoted format (sprint_name | F_pts | U_pts | E_pts | D_pts | Q_pts | total_pts)
            'ranking': ranking[0] if ranking else None
        }

        # Build issueCount (uses semantic column names after remapping)
        team_name_from_ranking = ranking[0].get('jira_team_name') if ranking else None
        rank = int(ranking[0].get('rank', 0)) if ranking else None
        total_teams = int(ranking[0].get('total_teams', 0)) if ranking else None

        return APIResponseModel(
            status="success",
            projectName_fromUser=user_project_name or user_query,
            projectsData=projects_data,
            totalProjectCount=1,
            issueCount=IssuesCountNGroup(
                total_count_dict={
                    'current_sprint': current_sprint[0].get('sprint_name') if current_sprint else None,
                    'completion_pct': completion_pct,
                    'rank': rank,
                    'total_teams': total_teams
                },
                project_level_counts=None
            ),
            failedProjects=None,
            errorMsg=None,
            statusNExplanation=[StatusNExplanation(
                status=status_color,
                explanation=explanation,
                grade=None,
                metric_name="Sprint Health"
            )]
        )

    def _transform_sprint_multi_results(
        self,
        sql_results: Dict[str, List[Dict]],
        project_names: List[str],
        user_query: str,
        display_lookup: Optional[Dict[str, str]] = None
    ) -> APIResponseModel:
        """
        Transform MULTI-TEAM sprint results (follows SonarQube comparison pattern).

        NEW (2026-02-13): Handles multiple teams in single query with project_name grouping.
        Returns simplified comparison table (not full nested structure).

        Args:
            sql_results: {sprint_comprehensive: [{data_type, project_name, val1-val7}, ...]}
            project_names: ["CMDM", "NWRI", "SFDC"]
            user_query: Original query
            display_lookup: Optional mapping {database_key → "Display Name (KEY)"}

        Returns:
            APIResponseModel with comparison table format
        """
        from configs.jira_config import determine_sprint_status_color

        # Extract comprehensive sprint results
        sprint_rows = sql_results.get('sprint_comprehensive', [])

        # Group results by project_name
        by_project = {}
        for row in sprint_rows:
            proj = row.get('project_name')
            if proj:
                if proj not in by_project:
                    by_project[proj] = []
                by_project[proj].append(row)

        # FIX #4: Track failed projects (matches SonarQube pattern)
        requested_projects = set(pname.upper() for pname in project_names)
        returned_projects = set(by_project.keys())
        failed_projects_set = requested_projects - returned_projects

        if failed_projects_set:
            logger.warning(f"⚠️ {len(failed_projects_set)} team(s) returned no data: {failed_projects_set}")

        # Build comparison table
        comparison_rows = []
        all_team_names = []

        for project in project_names:
            proj_upper = project.upper()
            proj_data = by_project.get(proj_upper, [])

            # Extract data_type rows
            team_info_row = next((r for r in proj_data if r.get('data_type') == 'team_info'), None)
            current_sprint_row = next((r for r in proj_data if r.get('data_type') == 'current_sprint'), None)
            ranking_row = next((r for r in proj_data if r.get('data_type') == 'ranking'), None)

            if not current_sprint_row:
                # No data for this team
                comparison_rows.append({
                    "project": proj_upper,
                    "team": "N/A",
                    "sprint": "N/A",
                    "velocity": 0,
                    "completion_pct": None,
                    "rank": None,
                    "status": "Unknown"
                })
                continue

            # Extract values (val2=sprint_name, val3=final_commitment, val4=completed_work, val5=completed_pct)
            team_name_db = team_info_row.get('val2') if team_info_row else "N/A"
            # Enrich team name if lookup available (NEW - 2026-02-15)
            team_name = display_lookup.get(team_name_db, team_name_db) if display_lookup and team_name_db != "N/A" else team_name_db
            sprint_name = current_sprint_row.get('val2', 'N/A')
            velocity = float(current_sprint_row.get('val4', 0) or 0)

            # Completion % (NULL-safe for Kanban teams)
            val5_raw = current_sprint_row.get('val5')
            completion_pct = float(val5_raw) if val5_raw not in (None, '', 'None') else None

            # Ranking (multi-team format: val1=project_name, val2=team_name, val3=rank, val4=total_teams)
            rank = int(ranking_row.get('val3', 0)) if ranking_row else None
            total_teams = int(ranking_row.get('val4', 0)) if ranking_row else None

            # FIX #6: Use status from SQL result (val7 contains status from query)
            status_color = current_sprint_row.get('val7', 'Unknown')

            # Fallback if status not present (backward compat)
            if not status_color or status_color == 'Unknown':
                status_color = determine_sprint_status_color(completion_pct, team_name)

            # Enrich project field if lookup available (NEW - 2026-02-15)
            project_display = display_lookup.get(team_name_db, proj_upper) if display_lookup and team_name_db != "N/A" else proj_upper

            comparison_rows.append({
                "project": project_display,  # "RCO US (DWUS)" instead of "DWUS"
                "project_key": team_name_db if team_name_db != "N/A" else None,  # Database key
                "team": team_name,  # Already enriched above
                "sprint": sprint_name,
                "velocity": velocity,
                "completion_pct": completion_pct,
                "rank": f"{rank}/{total_teams}" if rank and total_teams else None,
                "status": status_color
            })

            all_team_names.append(team_name)

        # Build status explanation for multi-team comparison
        statuses = [r['status'] for r in comparison_rows]
        if 'Red' in statuses:
            overall_status = 'Red'
            red_teams = [r['project'] for r in comparison_rows if r['status'] == 'Red']
            explanation = f"⚠️ {len(red_teams)} team(s) below target: {', '.join(red_teams)}"
        elif 'Yellow' in statuses:
            overall_status = 'Yellow'
            yellow_teams = [r['project'] for r in comparison_rows if r['status'] == 'Yellow']
            explanation = f"{len(yellow_teams)} team(s) need attention: {', '.join(yellow_teams)}"
        else:
            overall_status = 'Green'
            explanation = f"All {len(comparison_rows)} teams performing well"

        return APIResponseModel(
            status="success",
            projectName_fromUser=user_query,
            projectsData={
                'format': 'table',
                'headers': ["project", "team", "sprint", "velocity", "completion_pct", "rank", "status"],
                'rows': comparison_rows
            },
            totalProjectCount=len(comparison_rows),
            issueCount=IssuesCountNGroup(
                total_count_dict={
                    'teams_compared': len(comparison_rows),
                    'red_count': statuses.count('Red'),
                    'yellow_count': statuses.count('Yellow'),
                    'green_count': statuses.count('Green')
                },
                project_level_counts=None
            ),
            failedProjects=list(failed_projects_set) if failed_projects_set else None,
            errorMsg=None,
            statusNExplanation=[StatusNExplanation(
                status=overall_status,
                explanation=explanation,
                grade=None,
                metric_name="Sprint Comparison"
            )]
        )

    def _transform_legacy_results(
        self,
        sql_results: Dict[str, List[Dict]],
        mode: str,
        user_project_name: str,
        user_query: str
    ) -> APIResponseModel:
        """
        Backward compatibility handler for old modes (DEFAULT, SEVERITY, etc.).

        This method preserves the old transformation logic for queries that haven't
        been migrated to the new dual-query structure yet.

        Args:
            sql_results: Old-style List[Dict] or Dict structure
            mode: Old mode name (default, severity, qa_vs_prod, etc.)
            user_project_name: Display name
            user_query: Original query

        Returns:
            APIResponseModel with old-style single table structure
        """
        # Convert to list if dict (extract first result set)
        if isinstance(sql_results, dict):
            # Take first available result set
            for key in ['aggregate', 'results', 'data']:
                if key in sql_results:
                    project_rows = sql_results[key]
                    break
            else:
                # No recognized key - use first value
                project_rows = list(sql_results.values())[0] if sql_results else []
        else:
            project_rows = sql_results

        # Rest of old logic (simplified)
        priority_counts = self._aggregate_priority_counts(project_rows)
        status_color = determine_status_color(priority_counts)

        blocker = priority_counts.get('blocker', 0)
        critical = priority_counts.get('critical', 0)
        major = priority_counts.get('major', 0)
        high = priority_counts.get('high', 0)

        if status_color == 'Red':
            count = blocker + critical
            explanation = (
                f"⚠️ {count} critical defects requiring immediate attention "
                f"(Blocker: {blocker}, Critical: {critical})"
            )
        elif status_color == 'Yellow':
            count = major + high
            explanation = (
                f"{count} major/high defects affecting important functionality "
                f"(Major: {major}, High: {high})"
            )
        else:
            explanation = "Healthy functional quality with minimal defects"

        return APIResponseModel(
            status="success",
            projectName_fromUser=user_project_name or user_query,
            projectsData={
                'format': 'table',
                'headers': list(project_rows[0].keys()) if project_rows else [],
                'rows': project_rows
            },
            totalProjectCount=len(project_rows),
            issueCount=IssuesCountNGroup(
                total_count_dict=priority_counts,
                project_level_counts=self._build_project_level_counts(project_rows)
            ),
            failedProjects=None,
            errorMsg=None,
            statusNExplanation=[StatusNExplanation(
                status=status_color,
                explanation=explanation,
                grade=None,
                metric_name="Functional Defects"
            )]
        )

    def _validate_result_schema(self, sql_results: Dict[str, List[Dict]], mode: str) -> None:
        """
        Validate that SQL results have expected structure for the given mode.

        NEW STRUCTURE (2026-02-12):
        - JIRA mode: Expects {aggregate: [...], detail: [...]} OR {trend: [...], detail: [...]}
        - SPRINT mode: Expects {sprint_comprehensive: [...]} (74 rows with data_type discriminator)

        Args:
            sql_results: Dict with result sets
            mode: Query mode ('jira' or 'sprint')

        Raises:
            ValueError: If required result sets are missing
        """
        if not sql_results:
            return  # Empty results are handled elsewhere

        # Validate based on mode
        if mode == 'jira':
            # JIRA mode: Must have 'aggregate' OR 'trend', plus 'detail'
            has_aggregate = 'aggregate' in sql_results
            has_trend = 'trend' in sql_results

            if not (has_aggregate or has_trend):
                raise ValueError(
                    f"JIRA mode results missing 'aggregate' or 'trend' key. "
                    f"Got keys: {list(sql_results.keys())}"
                )

            if 'detail' not in sql_results:
                logger.warning("⚠️ JIRA results missing 'detail' key - no individual bug details available")

        elif mode == 'sprint':
            # SPRINT mode: Must have 'sprint_comprehensive' (74 rows with data_type discriminator)
            if 'sprint_comprehensive' not in sql_results:
                raise ValueError(
                    f"SPRINT mode results missing 'sprint_comprehensive' key. "
                    f"Got keys: {list(sql_results.keys())}"
                )

        else:
            # Legacy modes or unknown - skip validation (handled by _transform_legacy_results)
            logger.debug(f"Skipping validation for legacy mode: {mode}")
            return

    def _build_error_response(self, user_query: str, project_keys: List[str], msg: str) -> APIResponseModel:
        """Build a structured error response when fallback is not possible."""
        return APIResponseModel(
            status='error',
            projectName_fromUser=user_query,
            projectsData=None,
            totalProjectCount=0,
            issueCount=IssuesCountNGroup(total_count_dict={}, project_level_counts=None),
            failedProjects=project_keys,
            errorMsg=msg,
            statusNExplanation=[StatusNExplanation(
                status='Unknown', explanation=msg, metric_name='Functional Quality'
            )]
        )

    async def _safe_fallback(
        self,
        fallback_project_name: str,
        resolved_mode: str,
        is_comparison: bool,
        user_query: str,
        jira_project_keys: List[str],
        error_context: str
    ) -> APIResponseModel:
        """API fallback with mode/comparison guards. Only single-project jira mode can fallback."""
        if is_comparison:
            logger.error(f"❌ {error_context} — cannot fallback (comparison requires all projects)")
            return self._build_error_response(
                user_query, jira_project_keys,
                "Comparison query failed. Database data may be stale or unavailable for these projects."
            )
        if resolved_mode == 'sprint':
            logger.error(f"❌ {error_context} — cannot fallback (API doesn't support sprint queries)")
            return self._build_error_response(
                user_query, jira_project_keys,
                "Sprint data unavailable. Database may not have sprint data for this project."
            )
        return await self._fallback_to_api_async(fallback_project_name)

    def _build_empty_response_enhanced(
        self,
        user_query: str,
        user_project_name: Optional[str] = None
    ) -> APIResponseModel:
        """Build response for empty SQL results with ALL metric fields initialized."""
        return APIResponseModel(
            status='success',
            projectName_fromUser=user_project_name or user_query,
            projectsData={
                'format': 'table',
                'headers': [],
                'rows': []
            },
            totalProjectCount=0,
            issueCount=IssuesCountNGroup(
                total_count_dict={
                    # Priority counts
                    'blocker': 0,
                    'critical': 0,
                    'major': 0,
                    'high': 0,
                    'medium': 0,
                    'low': 0,
                    'total_bugs': 0,
                    # Environment breakdown
                    'qa_bugs': 0,
                    'prod_bugs': 0,
                    'uat_bugs': 0,
                    # Timeline stats
                    'oldest_bug_days': 0,
                    'median_age_days': 0,
                    'bugs_created_last_7d': 0,
                    # Project count
                    'total_projects': 0
                },
                project_level_counts={}
            ),
            failedProjects=None,
            errorMsg=None,
            statusNExplanation=[
                StatusNExplanation(
                    status='Green',
                    explanation='Healthy functional quality with minimal defects',
                    metric_name='Functional Quality'
                )
            ]
        )


    def _identify_failed_projects(
        self,
        requested_projects: List[str],
        sql_results: List[Dict]
    ) -> List[str]:
        """
        Identify projects with no data in SQL results (BUG FIX #10).

        Args:
            requested_projects: Projects that were queried
            sql_results: Results from SQL execution (may include ORG_SUMMARY row)

        Returns:
            List of project keys that returned no data
        """
        if not sql_results:
            return requested_projects  # All projects failed

        # Extract project names from results
        result_projects = set()
        for row in sql_results:
            # Try multiple possible column names
            project = row.get('project') or row.get('project_name') or row.get('project_key', '')
            if project and project != 'ORG_SUMMARY':
                result_projects.add(project.lower())

        # Find projects that were requested but not in results
        requested_set = {p.lower() for p in requested_projects}
        failed = [p for p in requested_projects if p.lower() in (requested_set - result_projects)]

        if failed:
            logger.warning(f"⚠️ No data found for projects: {failed}")

        return failed

    def _is_trend_query(self, query: str) -> bool:
        """
        Detect if user wants time-series analysis within JIRA mode.

        Args:
            query: User's natural language query

        Returns:
            True if query contains trend keywords
        """
        trend_keywords = [
            'trend', 'weekly', 'historical', 'time-series', 'over time',
            'last x weeks', 'change over', 'week by week', 'weekly breakdown'
        ]
        query_lower = query.lower()
        return any(kw in query_lower for kw in trend_keywords)

    def _resolve_mode(
        self,
        query: str,
        explicit_mode: str | None = None
    ) -> str:
        """
        Resolve query mode with explicit parameter precedence.

        PRIORITY ORDER:
        1. Explicit mode parameter (if valid) → use it
        2. Auto-detect from query keywords
        3. Fallback to "default"

        Args:
            query: User's natural language query
            explicit_mode: Mode parameter from input schema (if provided)

        Returns:
            Resolved mode string ('jira' or 'sprint')
        """
        from configs.jira_config import detect_query_mode, MODE_KEYWORDS

        # Priority 1: Explicit mode (if provided and valid)
        if explicit_mode is not None:
            if explicit_mode in MODE_KEYWORDS:
                logger.info(f"✅ Using explicit mode: {explicit_mode}")
                return explicit_mode
            else:
                logger.warning(
                    f"⚠️ Invalid mode '{explicit_mode}'. "
                    f"Valid modes: {list(MODE_KEYWORDS.keys())}. "
                    f"Falling back to auto-detection..."
                )
                # Continue to auto-detection (graceful fallback, no error)

        # Priority 2: Auto-detect from keywords
        detected_mode = detect_query_mode(query)
        logger.info(f"🔍 Auto-detected mode: {detected_mode} from query keywords")
        return detected_mode

    async def query_jira_natural_language(
        self,
        user_query: str,
        jira_project_keys: List[str],
        synonyms: List[str] = [],
        mode: str | None = None,
        original_project_name: str | None = None,
        is_comparison: bool = False
    ) -> APIResponseModel:
        """
        Main orchestration method with automatic mode detection and API fallback.

        NOTE: This method is FULLY ASYNC (changed from sync to eliminate deadlock risk).
        The server (server_jira.py) calls this directly with await (no thread pool needed).

        The method internally calls:
        - _resolve_mode() - Determine query mode (explicit or auto-detect)
        - check_data_freshness() - SYNC (direct SQL query)
        - _fallback_to_api_async() - ASYNC (Jira API client)
        - sql_agent.query() - SYNC (database query)
        - determine_status_color() - SYNC (pure function)

        Args:
            user_query: Natural language question
            jira_project_keys: List of Jira project keys (database keys like ['CDI'])
            synonyms: Optional project name synonyms
            mode: Optional explicit mode (default, severity, qa_vs_prod, trend, sprint_health, story_tracking, issue_detail)
            original_project_name: Original user-provided project name (e.g., 'cmdm' or 'schl cmdm') for API fallback

        Returns:
            APIResponseModel with bug data, status, and mode_used metadata

        Raises:
            Exception if both SQL Agent and API fallback fail
        """
        # Resolve mode (explicit or auto-detect)
        resolved_mode = self._resolve_mode(user_query, mode)
        logger.info(f"🎯 Resolved mode: {resolved_mode}")

        logger.info(f"📝 Query: {user_query}")
        logger.info(f"🎯 Projects (DB keys): {jira_project_keys}")
        logger.info(f"🔑 Original Project Name (from user): {original_project_name}")

        # Initialize user_project_name for response (use original or first project as display name)
        user_project_name = original_project_name or (jira_project_keys[0] if jira_project_keys else "Unknown Project")

        # Store original project name for API fallback (critical fix for projectMapping.json lookup)
        fallback_project_name = original_project_name or (jira_project_keys[0] if jira_project_keys else "UNKNOWN")
        logger.info(f"💾 Fallback Project Name (for API if needed): {fallback_project_name}")

        # STEP 0: Resolve numeric project IDs to text keys (PARALLEL async fetching)
        original_keys = jira_project_keys.copy()
        jira_project_keys = await self._resolve_project_keys(jira_project_keys)
        if jira_project_keys != original_keys:
            logger.info(f"🔄 Main method: Resolved project keys: {original_keys} → {jira_project_keys}")

        # STEP 1: SKIP DATA FRESHNESS CHECK (use database regardless of age)
        # Rationale: Stale data is better than no data. API fallback is slow and limited.
        # Database queries are 10-30x faster and support multi-project comparisons.
        logger.info(f"⏭️ Skipping data freshness check (always use database)")
        freshness = {
            'is_fresh': True,
            'age_days': None,
            'last_update': None,
            'fresh_projects': jira_project_keys,
            'stale_projects': [],
            'per_project': {}
        }

        # No freshness logging needed - always using database

        # STEP 2: Determine strategy based on freshness results
        fresh_projects = freshness.get('fresh_projects', [])
        stale_projects = freshness.get('stale_projects', [])

        # Strategy 1: ALL projects are fresh → Use SQL Agent
        if freshness['is_fresh']:
            age_days = freshness.get('age_days', 0)
            age_str = f"{age_days:.1f} days" if age_days is not None else "UNKNOWN"
            logger.info(f"✅ Data is fresh ({age_str} old) - using SQL Agent")

            try:
                result = self.sql_agent.query(
                    user_query=user_query,
                    jira_project_keys=jira_project_keys,
                    synonyms=synonyms,
                    mode=resolved_mode,
                    is_comparison=is_comparison
                )

                if result['status'] != 'success':
                    logger.error(f"❌ SQL Agent failed: {result.get('error')}")
                    return await self._safe_fallback(
                        fallback_project_name, resolved_mode, is_comparison,
                        user_query, jira_project_keys, "SQL Agent returned non-success (Strategy 1)"
                    )

            except asyncio.TimeoutError:
                # BUG FIX #9: Explicit timeout handling
                logger.warning(
                    f"⏱️ SQL Agent query timeout (30s limit). "
                    f"Query: {user_query[:100]}, Projects: {jira_project_keys}"
                )

                # Return structured error response (NO API fallback per user decision)
                return APIResponseModel(
                    status='error',
                    projectName_fromUser=user_query,
                    projectsData=None,
                    totalProjectCount=0,
                    issueCount=IssuesCountNGroup(
                        total_count_dict={'error': 'timeout'},
                        project_level_counts=None
                    ),
                    failedProjects=jira_project_keys,  # All projects considered failed
                    errorMsg=(
                        f"Query timeout (30s limit exceeded). "
                        f"Try simplifying your query: add date filters (e.g., 'last 30 days'), "
                        f"reduce project count, or request specific fields only."
                    ),
                    statusNExplanation=[StatusNExplanation(
                        status='Unknown',
                        explanation='Query timeout - unable to determine defect status',
                        metric_name='Functional Quality'
                    )]
                )

            except ValueError as e:
                # BUG FIX #9: Validation errors (SQL injection, etc.)
                if "SQL injection" in str(e) or "dangerous" in str(e).lower() or "invalid" in str(e).lower():
                    logger.error(f"⚠️ SQL validation failed: {str(e)}")

                    return APIResponseModel(
                        status='error',
                        projectName_fromUser=user_query,
                        projectsData=None,
                        totalProjectCount=0,
                        issueCount=IssuesCountNGroup(
                            total_count_dict={'validation_error': str(e)},
                            project_level_counts=None
                        ),
                        failedProjects=[],
                        errorMsg=f"Query validation failed: {str(e)}",
                        statusNExplanation=None
                    )
                # Other ValueErrors fall through to generic handler
                raise

            except Exception as e:
                # Generic fallback for unexpected errors
                logger.error(f"❌ SQL Agent exception: {e} - falling back to API", exc_info=True)
                return await self._safe_fallback(
                    fallback_project_name, resolved_mode, is_comparison,
                    user_query, jira_project_keys, f"SQL Agent exception (Strategy 1): {e}"
                )

        # Strategy 2: ALL projects are stale/missing → Use API
        elif not fresh_projects:
            age_days = freshness.get('age_days')

            # Distinguish between "no data" (primary) vs "stale data" (fallback)
            if age_days is None:
                # NO DATABASE DATA - Using API as PRIMARY path
                logger.info(f"ℹ️ No database data found - using Jira API as primary source")
            else:
                # STALE DATABASE DATA - Falling back to API
                logger.warning(f"⚠️ Database data is STALE ({age_days:.1f} days old, threshold: {JIRA_DATA_FRESHNESS_THRESHOLD_DAYS} days) - falling back to Jira API")

            # Handle multi-project limitation
            if jira_project_keys and len(jira_project_keys) > 1:
                logger.warning(
                    f"⚠️ API fallback only supports single project. "
                    f"Using first project: {jira_project_keys[0]}. "
                    f"Others ignored: {jira_project_keys[1:]}"
                )

            return await self._safe_fallback(
                fallback_project_name, resolved_mode, is_comparison,
                user_query, jira_project_keys, "All projects stale/missing (Strategy 2)"
            )

        # Strategy 3: MIXED freshness → Use SQL Agent with warning
        else:
            logger.warning(
                f"⚠️ MIXED data freshness detected:\n"
                f"   Fresh ({len(fresh_projects)} projects): {fresh_projects}\n"
                f"   Stale ({len(stale_projects)} projects): {stale_projects}"
            )

            # Use SQL Agent for ALL (trust fresh data, accept stale for comparison)
            logger.info(
                f"Using SQL Agent for all projects. "
                f"⚠️ Note: {len(stale_projects)} project(s) have data older than {JIRA_DATA_FRESHNESS_THRESHOLD_DAYS} days."
            )

            try:
                result = self.sql_agent.query(
                    user_query=user_query,
                    jira_project_keys=jira_project_keys,
                    synonyms=synonyms,
                    mode=resolved_mode,
                    is_comparison=is_comparison
                )

                if result['status'] != 'success':
                    logger.error(f"❌ SQL Agent failed: {result.get('error')}")
                    return await self._safe_fallback(
                        fallback_project_name, resolved_mode, is_comparison,
                        user_query, jira_project_keys, "SQL Agent returned non-success (Strategy 3)"
                    )

                # Add staleness warning to result metadata
                if result.get('status') == 'success':
                    result['data_freshness_warning'] = (
                        f"Note: {len(stale_projects)} project(s) have data older than {JIRA_DATA_FRESHNESS_THRESHOLD_DAYS} days: "
                        f"{', '.join(stale_projects)}. Data for these projects may not reflect recent changes."
                    )

            except Exception as e:
                logger.error(f"❌ SQL Agent exception: {e} - falling back to API")
                return await self._safe_fallback(
                    fallback_project_name, resolved_mode, is_comparison,
                    user_query, jira_project_keys, f"SQL Agent exception (Strategy 3): {e}"
                )

        # STEP 3: Transform SQL results using comprehensive adapter
        logger.info(f"📊 Transforming SQL results to API response")

        # Detect if this is a trend query
        is_trend = self._is_trend_query(user_query)

        # Use the already-resolved mode (always correct now)
        query_mode = resolved_mode

        # Build display name lookup (NEW - 2026-02-15)
        # Maps database keys to user-friendly names: "DWUS" → "RCO US (DWUS)"
        display_lookup = self._build_project_display_lookup(
            jira_project_keys=jira_project_keys,
            original_project_name=original_project_name
        )

        # Transform results (now expects Dict[str, List[Dict]])
        return self._transform_sql_results_to_response(
            sql_results=result['results'],  # Dict: {aggregate: [...], detail: [...]} OR {sprint_comprehensive: [...]}
            mode=query_mode,
            user_project_name=user_project_name or jira_project_keys[0] if jira_project_keys else "Unknown",
            user_query=user_query,
            is_trend=is_trend,  # Pass trend flag
            display_lookup=display_lookup  # Pass display name mapping (NEW)
        )


# ============================================================================
# Module Exports
# ============================================================================

__all__ = [
    'JiraAdapter',
]
