"""
Run from the repository root:
    uv run examples/snippets/servers/oauth_server.py
"""

import os
import asyncio
import logging
from typing import Any, List, Dict, Optional

from dotenv import load_dotenv

logging.basicConfig(level=logging.INFO, format="%(asctime)s - %(levelname)s - %(message)s")
logger = logging.getLogger(__name__)
from mcp.server.auth.provider import AccessToken, TokenVerifier
from mcp.server.auth.settings import AuthSettings
from fastmcp import FastMCP
from pydantic import ValidationError, BaseModel
from api.jira_api import JiraClient
from api.schema import JiraDataInput, ServerResponseModel, PromptResponseInput, NaturalLanguageJiraQueryInput
from servers.input_validaton import pydantic_error_handling
from settings import app_settings

# Import Jira SQL Agent (NEW)
from api.jira_adapter import JiraAdapter

# Import query type detection utilities (NEW)
from api.query_type_detector import is_aggregate_query

# Import project mapping utilities (NEW)
from helper_methods import (
    check_for_project_name_mapping,
    truncate,
    truncate_list
)

# Feature flag for SQL Agent
JIRA_USE_SQL_AGENT_ONLY = os.environ.get("JIRA_USE_SQL_AGENT_ONLY", "true").lower() == "true"

# =============================================================================
# SPRINT MODE: Hardcoded Team Names (Bypass project_mapping.json)
# =============================================================================
# These 34 teams have sprint data in sprint_velocity_metrics table
# For sprint mode queries, these bypass project_mapping.json fuzzy matching
# and work directly as Jira team keys (case-insensitive)
SPRINT_TEAM_NAMES = [
    'AE', 'BF', 'BFCCRM', 'BOW', 'BY', 'CDI', 'CORE', 'DSB', 'DSE',
    'DSEAUTO', 'DSEPE', 'DWUS', 'DX', 'EA', 'ECMS', 'EPIC', 'FOIS',
    'GG', 'HF', 'MEN', 'OTCEBS', 'OTM', 'PMDM', 'POS', 'PRODENG',
    'RCOCA', 'RR', 'SB', 'SCHAIN', 'SFCC', 'SFDC', 'SLE', 'SWAT', 'TRID'
]


def _lookup_sprint_team_from_db(application_name: str) -> Optional[str]:
    """
    Look up jira_team_name from actual_applications by application name.
    Fully mirrors SprintDataClient.getTeamForApplication() (SprintDataClient.ts:78-160).
    Called as fallback when input doesn't match SPRINT_TEAM_NAMES directly
    (e.g. user types "rco us" instead of the team key "DWUS").

    Three strategies (same order as client):
      1. Exact match:   WHERE LOWER(application_name) = input
      2. Partial match: WHERE LOWER(application_name) LIKE '%input%'
      3. Prefix strip:  Remove 'schl '/'demo ' prefix, retry LIKE + exact
    """
    import re as _re
    from api.base_sql_agent import DatabaseClient
    try:
        db = DatabaseClient.from_pool()
        normalized = application_name.lower().strip()

        # Strategy 1: exact match on application_name
        rows, _ = db.execute_query(
            "SELECT jira_team_name FROM actual_applications "
            "WHERE LOWER(application_name) = %s LIMIT 1",
            params=(normalized,)
        )
        if rows and rows[0].get('jira_team_name'):
            return rows[0]['jira_team_name']

        # Strategy 2: partial match (LIKE)
        rows, _ = db.execute_query(
            "SELECT jira_team_name FROM actual_applications "
            "WHERE LOWER(application_name) LIKE %s LIMIT 1",
            params=(f'%{normalized}%',)
        )
        if rows and rows[0].get('jira_team_name'):
            return rows[0]['jira_team_name']

        # Strategy 3: strip common prefixes ("schl ", "demo ") and retry
        # Mirrors SprintDataClient.ts:132 — .replace(/^(schl\s+|demo\s+)/i, '')
        without_prefix = _re.sub(r'^(schl\s+|demo\s+)', '', normalized)
        if without_prefix != normalized:
            rows, _ = db.execute_query(
                "SELECT jira_team_name FROM actual_applications "
                "WHERE LOWER(application_name) LIKE %s OR LOWER(application_name) = %s LIMIT 1",
                params=(f'%{without_prefix}%', without_prefix)
            )
            if rows and rows[0].get('jira_team_name'):
                return rows[0]['jira_team_name']

        return None
    except Exception as e:
        logger.warning(f"_lookup_sprint_team_from_db('{application_name}') failed: {e}")
        return None


# =============================================================================
# Project Resolution Utility Functions
# =============================================================================

def _resolve_jira_keys_from_mapping(mapped_project) -> List[str]:
    """
    Extract Jira project keys from ProjectNameMapping object.

    The mapping comes from check_for_project_name_mapping() which returns
    a ProjectNameMapping Pydantic model with:
    - projectNames: str | List | None (e.g., "CDI,SFDC" or ["CDI", "SFDC"])
    - serviceNotConfigured: bool (True if jira field is null in mapping)
    - projectNotFound: bool (True if fuzzy match failed)

    Args:
        mapped_project: ProjectNameMapping object from check_for_project_name_mapping()

    Returns:
        List of Jira project keys (uppercase, cleaned)
        Empty list if mapping is invalid or service not configured

    Examples:
        >>> mapping = check_for_project_name_mapping("CMDM", "jira")
        >>> _resolve_jira_keys_from_mapping(mapping)
        ['CDI']

        >>> mapping = check_for_project_name_mapping("SFDC", "jira")
        >>> _resolve_jira_keys_from_mapping(mapping)
        ['SFDC', 'BFCCRM']  # Multiple keys for one project
    """
    if not mapped_project:
        logger.warning("_resolve_jira_keys_from_mapping: mapped_project is None")
        return []

    # Check if service is configured (could be null in mapping)
    if hasattr(mapped_project, 'serviceNotConfigured') and mapped_project.serviceNotConfigured:
        logger.warning(
            f"Jira not configured for project: "
            f"{getattr(mapped_project, 'matchedProjectName', 'unknown')}"
        )
        return []

    # Check if projectNames exists and is not None
    if not hasattr(mapped_project, 'projectNames') or mapped_project.projectNames is None:
        logger.warning("_resolve_jira_keys_from_mapping: projectNames is None or missing")
        return []

    jira_keys = mapped_project.projectNames
    keys = []

    # Handle multiple format types
    if isinstance(jira_keys, str):
        # Format: "CDI,SFDC" or "CDI" or "10065"
        for key in jira_keys.split(','):
            key_clean = key.strip().upper()
            # Filter out null/empty strings
            if key_clean and key_clean not in ('NULL', 'NONE', ''):
                keys.append(key_clean)

    elif isinstance(jira_keys, list):
        # Format: ["CDI", "SFDC"] (rare but possible)
        for key in jira_keys:
            key_clean = str(key).strip().upper()
            if key_clean and key_clean not in ('NULL', 'NONE', ''):
                keys.append(key_clean)

    else:
        # Single value (not string or list)
        key_clean = str(jira_keys).strip().upper()
        if key_clean and key_clean not in ('NULL', 'NONE', ''):
            keys.append(key_clean)

    if keys:
        logger.debug(f"Resolved Jira keys: {keys}")
    else:
        logger.warning(f"No valid Jira keys extracted from: {jira_keys}")

    return keys


def _build_project_mapping_for_jira(
    project_name: str,
    jira_keys: List[str],
    synonyms: List[str] = None
) -> Dict:
    """
    Build standardized project mapping dictionary for SQL Agent.

    This creates a format that matches what Snyk/SonarQube adapters expect,
    adapted for Jira's simpler project key structure.

    Args:
        project_name: User-provided project name (e.g., "CMDM")
        jira_keys: List of resolved Jira project keys (e.g., ["CDI", "SFDC"])
        synonyms: List of project name synonyms for LLM context (optional)

    Returns:
        Dictionary with standardized structure:
        {
            'jira_project_keys': ['CDI', 'SFDC'],
            'synonyms': ['CMDM', 'Customer MDM', 'CDI']
        }

    Example:
        >>> _build_project_mapping_for_jira("CMDM", ["CDI"], ["CMDM", "Customer MDM"])
        {
            'jira_project_keys': ['CDI'],
            'synonyms': ['CMDM', 'Customer MDM']
        }
    """
    return {
        'jira_project_keys': jira_keys,
        'synonyms': synonyms or [],
        'user_provided_name': project_name  # For error messages
    }


class SimpleTokenVerifier(TokenVerifier):
    """Simple token verifier for demonstration."""

    async def verify_token(self, token: str) -> AccessToken | None:
        pass  # This is where you would implement actual token validation


# Create FastMCP instance as a Resource Server
mcp_jira = FastMCP("Jira Server")  ## port parameter here


# =============================================================================
# LEGACY API TOOL IMPLEMENTATION (Conditionally Registered)
# =============================================================================

async def _get_bugs_ticket_for_projectID_impl(input_data: JiraDataInput) -> Dict:
    """
    [LEGACY] Jira API tool implementation.

    Fetches defects and bugs details from JIRA REST API including status,
    priority, severity, and environment info.

    NOTE: This is the OLD implementation. Use jira_query_natural_language
    (SQL Agent) instead for 10-40x better performance.

    Args:
        input_data: JiraDataInput with projectID, orgID, jiraJQL

    Returns:
        ServerResponseModel dict with bug data from Jira API
    """
    # Validate Input
    try:
        JiraDataInput.model_validate(input_data)
    except ValidationError as e:
        # Parse the validation errors
        error_details = pydantic_error_handling(e, input_data.model_dump())

        return ServerResponseModel(
            status="error",
            data=error_details,
            required_schema=JiraDataInput.model_json_schema()
        )

    except Exception as err:
        return ServerResponseModel(
            status="error",
            data=str(err),
            required_schema=JiraDataInput.model_json_schema()
        )


    jira_client = JiraClient(api_key=app_settings.jira_api.get_secret_value(),
                             username=app_settings.jira_user.get_secret_value())

    # Call async client method directly (no executor needed - truly async now)
    try:
        resp = await jira_client.get_bugs_for_projectID(data=input_data)
    except Exception as e:
        logger.error(f"Jira tool execution failed: {e}", exc_info=True)
        return ServerResponseModel(
            status="error",
            data={"error": str(e)},
            relevant_prompt="jira_prompt_application_issues"
        )

    return ServerResponseModel(
        status=resp.status,
        data=resp,
        relevant_prompt="jira_prompt_application_issues"
    )


# =============================================================================
# CONDITIONAL REGISTRATION OF LEGACY API TOOL
# =============================================================================
# Only register the legacy API tool if JIRA_USE_SQL_AGENT_ONLY is False.
# This allows gradual migration while maintaining backward compatibility.
# =============================================================================

if not JIRA_USE_SQL_AGENT_ONLY:
    # Register legacy tool with decorator
    get_bugs_ticket_for_projectID = mcp_jira.tool(
        description=(
            "[LEGACY - DEPRECATED] Jira tool that fetches defects and bug details "
            "from JIRA REST API including status, priority, severity, and environment info.\n\n"
            "⚠️ PERFORMANCE WARNING: This tool uses direct Jira API calls (1-3s latency).\n\n"
            "✅ RECOMMENDED ALTERNATIVE: Use jira_query_natural_language instead for:\n"
            "   - 10-40x faster performance (50-200ms vs 1-3s)\n"
            "   - Natural language queries\n"
            "   - Multi-project support\n"
            "   - Automatic data freshness validation\n\n"
            "This legacy tool is maintained for backward compatibility only and may be "
            "removed in a future release."
        ),
        tags={"jira", "bugs", "defects", "legacy", "deprecated"}
    )(_get_bugs_ticket_for_projectID_impl)

    logger.info("📋 Registered 1 legacy API tool (get_bugs_ticket_for_projectID)")
else:
    logger.debug("Legacy API tool NOT registered (SQL Agent only mode)")


# =============================================================================
# SQL Agent Tool (NEW) - 10-40x faster than API
# =============================================================================

@mcp_jira.tool(
    description=(
        "JIRA is the PRIMARY SOURCE for all functional defect and bug tracking data.\n"
        "Tracks EVERY bug, defect, and quality issue across all projects and environments (22 columns).\n"
        "Data: priorities (Blocker→Trivial), status, environment (PROD/QA/UAT), sprint context, labels, components, temporal data, ownership.\n"
        "\n"
        "WHEN TO USE (MANDATORY)\n"
        "\n"
        "| Category | Example Questions |\n"
        "|----------|-------------------|\n"
        "| Defects & Bug Counts | 'How many critical bugs does CPTK have?' · 'Show blocker defects for eWallet' · 'Open high-priority bugs in SFDC?' |\n"
        "| Defect Trends | 'How has bug count changed over last 90 days?' · 'Defect discovery rate for Q4' · 'Bug resolution velocity for CMDM' |\n"
        "| Environment Analysis | 'How many bugs in production vs QA?' · 'Production defect leakage rate' · 'QA effectiveness?' |\n"
        "| Sprint Defects | 'How many bugs found in current sprint?' · 'Sprint defect tracking for Team X' |\n"
        "| Status Distribution | 'How many bugs are To Do vs In Progress?' · 'Resolved vs open bugs ratio' |\n"
        "| Multi-Project | 'Compare bug counts for CPTK; eWallet; SFDC' · 'Which project has the most critical defects?' · 'Rank all projects' |\n"
        "| Priority Analysis | 'What are the blocker bugs?' · 'Critical defects requiring immediate action' · 'Severity breakdown?' |\n"
        "\n"
        "DO NOT USE FOR:\n"
        "- Code quality metrics (use SonarQube) · Dependency vulnerabilities (use Snyk) · Performance/latency (use Datadog)\n"
        "\n"
        "⚠️ CRITICAL: CALL THIS TOOL ONCE PER QUESTION - NEVER TWICE\n"
        "\n"
        "MODE SELECTION - KEYWORD → MODE → TOOL CALL\n"
        "\n"
        "| User Question Contains | Mode | Example Tool Call |\n"
        "|------------------------|------|-------------------|\n"
        "| Bug counts, defects, priorities, environment, age | JIRA | jira_query_natural_language(query='critical bugs in CPTK', mode='JIRA', project_id='CPTK') |\n"
        "| Multi-project defect comparison | JIRA | jira_query_natural_language(query='compare bugs CPTK vs CMDM', mode='JIRA', project_id='CPTK; CMDM; SFDC') |\n"
        "| Sprint health, velocity, story points, team perf | SPRINT | jira_query_natural_language(query='sprint velocity for CPTK', mode='SPRINT', project_id='CPTK') |\n"
        "| Story categorization (F/U/E/D/Q), sprint compare | SPRINT | jira_query_natural_language(query='compare sprints CPTK; eWallet', mode='SPRINT', project_id='CPTK; eWallet') |\n"
        "\n"
        "JIRA mode returns 2 datasets: aggregate_data (always) + detail_data (when user asks for specific bugs, max 100 rows).\n"
        "SPRINT mode auto-detects from keywords: 'sprint', 'velocity', 'story points'. Default = JIRA mode.\n"
        "\n"
        "MODE DATA RETURNED\n"
        "\n"
        "| Mode | Data Structure |\n"
        "|------|----------------|\n"
        "| JIRA (default) | aggregate_data: total_bugs, blocker, critical, major, high, medium, low, prod_bugs, qa_bugs, uat_bugs, avg_age_days, oldest_bug_days · detail_data: issue_key, summary, priority, status, environment, created, age_days (max 100 rows) |\n"
        "| SPRINT | team_info (1 row) · current_sprint (1 row: sprint_name, commitment, completed, completion_%) · velocity_trend (12 sprints) · workCategories (5 rows: F/U/E/D/Q) · categoriesBySprint (12 rows PIVOTED: sprint_name, F_pts, U_pts, E_pts, D_pts, Q_pts, total_pts) · ranking (1 row: rank/total, avg_velocity, avg_completion_%) |\n"
        "\n"
        "KEY RULES (MANDATORY)\n"
        "\n"
        "1. ANY question about BUGS, DEFECTS, or FUNCTIONAL QUALITY must use this tool\n"
        "2. Keywords: bugs, defects, issues, priority, blocker, critical, major, jira\n"
        "3. For MULTIPLE projects: Use semicolon (;) separator — project_id='CPTK; CMDM; SFDC'\n"
        "4. Priority levels: Blocker > Critical > Major > High > Medium > Low > Trivial\n"
        "5. Status colors: Red (1+ Blocker/Critical), Yellow (3+ Major/High), Green (others)\n"
        "6. NULL priorities (~60% of bugs) EXCLUDED from status color. Empty results = Green (healthy)\n"
        "\n"
        "CRITICAL FORMAT: ALWAYS use semicolon (;) to separate multiple project names!\n"
        "Example: 'CPTK; eWallet; SFDC' NOT 'CPTK, eWallet' or 'CPTK vs eWallet'\n"
    ),
    tags={"jira", "bugs", "defects", "natural-language", "sql-agent"}
)
async def jira_query_natural_language(input_data: NaturalLanguageJiraQueryInput) -> Dict:
    """
    Natural language query interface for Jira bug data with intelligent SQL generation.

    Features:
    - 10-40x faster than REST API (50-200ms vs 1-3s)
    - TF-IDF caching with 70%+ hit rate
    - Automatic API fallback if data is stale (>24 hours)
    - Dual-path routing (static SQL for simple queries, LLM for complex)

    Examples:
        - "How many critical bugs in CPTK?"
        - "Compare CPTK vs CMDM bugs"
        - "Show me bugs created in the last 7 days for CDI"
        - "QA bugs in SFDC"
    """
    # Validate input
    try:
        NaturalLanguageJiraQueryInput.model_validate(input_data)
    except ValidationError as e:
        error_details = pydantic_error_handling(e, input_data.model_dump())
        return ServerResponseModel(
            status="error",
            data=error_details,
            required_schema=NaturalLanguageJiraQueryInput.model_json_schema()
        ).model_dump()
    except Exception as err:
        return ServerResponseModel(
            status="error",
            data=str(err),
            required_schema=NaturalLanguageJiraQueryInput.model_json_schema()
        ).model_dump()

    # ==========================================================================
    # STEP 2: GET SINGLETON ADAPTER
    # ==========================================================================

    try:
        from api.agent_singletons import get_jira_adapter
        adapter = get_jira_adapter()
    except Exception as e:
        logger.error(f"Failed to get Jira adapter: {e}", exc_info=True)
        return ServerResponseModel(
            status="error",
            data={"error": f"Jira adapter initialization failed: {str(e)}"},
            required_schema=NaturalLanguageJiraQueryInput.model_json_schema()
        ).model_dump()

    # ==========================================================================
    # STEP 3: SMART PROJECT RESOLUTION
    # Priority: 1. Sprint team shortcut (sprint mode only), 2. Two-project comparison,
    #           3. Multi-project semicolon, 4. Single project, 5. Aggregate
    # ==========================================================================

    project_keys = []
    project_mapping = None

    # -------------------------------------------------------------------------
    # STEP 3A: SPRINT MODE SHORTCUT - Hardcoded team names (bypass fuzzy matching)
    # -------------------------------------------------------------------------
    # For sprint mode ONLY, check if project_id matches known sprint teams
    # This allows direct team name queries like "cdi", "core", "fois" without project_mapping.json
    if input_data.mode == 'sprint' and input_data.project_id:
        potential_teams = [t.strip() for t in input_data.project_id.split(';')]
        matched_teams = []

        for team_input in potential_teams:
            team_upper = team_input.strip().upper()
            if team_upper in SPRINT_TEAM_NAMES:
                matched_teams.append(team_upper)
                logger.info(f"✅ Sprint team matched: '{team_input}' → {team_upper}")

        # DB fallback: resolve unmatched inputs via actual_applications
        # Mirrors SprintDataClient.getTeamForApplication() — handles names like "rco us" → "DWUS"
        if len(matched_teams) < len(potential_teams):
            for team_input in potential_teams:
                team_upper = team_input.strip().upper()
                if team_upper not in matched_teams:
                    db_team = _lookup_sprint_team_from_db(team_input.strip())
                    if db_team:
                        matched_teams.append(db_team)
                        logger.info(
                            f"✅ Sprint team resolved via actual_applications: "
                            f"'{team_input}' → {db_team}"
                        )

        # If ALL inputs matched sprint teams, bypass project_mapping.json
        if matched_teams and len(matched_teams) == len(potential_teams):
            logger.info(f"🚀 Sprint mode shortcut: Using {len(matched_teams)} hardcoded team(s): {matched_teams}")
            project_keys = matched_teams
            project_mapping = {
                'jira_project_keys': matched_teams,
                'synonyms': matched_teams,
                'user_provided_name': input_data.project_id
            }
            # Skip to adapter call (bypass all fuzzy matching logic below)
            # Jump to line ~700

    # -------------------------------------------------------------------------
    # STEP 3B: Handle project resolution (single or multi-project via semicolon)
    # SIMPLE RULE: If project_id contains semicolon → multi-project comparison
    # -------------------------------------------------------------------------
    if not project_keys and input_data.project_id:
        # Split by semicolon for multi-project queries like "CPTK; CMDM; SFDC"
        project_names_list = [p.strip() for p in input_data.project_id.split(";") if p.strip()]
        resolved_keys = []
        all_synonyms = []
        failed_projects = []

        for project_name in project_names_list:
            mapping = check_for_project_name_mapping(project_name, 'jira', score_threshold=94)

            # Check if project exists in mapping
            if mapping.projectNotFound:
                failed_projects.append(project_name)
                logger.warning(f"Project not found in mapping: {project_name}")
                continue

            # Check if Jira is configured for this project
            if mapping.serviceNotConfigured:
                failed_projects.append(project_name)
                logger.warning(f"Jira not configured for: {project_name}")
                continue

            # Extract Jira keys
            keys = _resolve_jira_keys_from_mapping(mapping)
            if keys:
                resolved_keys.extend(keys)
                if mapping.synonyms:
                    all_synonyms.extend(mapping.synonyms)
                logger.info(f"Resolved '{project_name}' to {len(keys)} Jira key(s): {truncate_list(keys)}")
            else:
                failed_projects.append(project_name)
                logger.warning(f"No Jira keys found for: {project_name}")

        # If ALL projects failed, return error
        if failed_projects and not resolved_keys:
            return ServerResponseModel(
                status="error",
                data={
                    "status": "error",
                    "projectName_fromUser": input_data.project_id,
                    "projectsData": None,
                    "totalProjectCount": 0,
                    "failedProjects": failed_projects,
                    "errorMsg": (
                        f"Project(s) not found or not configured for Jira: {', '.join(failed_projects)}. "
                        f"Please verify the project names."
                    ),
                    "statusNExplanation": None
                },
                required_schema=NaturalLanguageJiraQueryInput.model_json_schema(),
                relevant_prompt="jira_prompt_sql_agent_results"
            ).model_dump()

        if resolved_keys:
            project_keys = resolved_keys
            project_mapping = _build_project_mapping_for_jira(
                project_name=input_data.project_id,
                jira_keys=resolved_keys,
                synonyms=list(set(all_synonyms))
            )
            logger.info(
                f"Multi-project: resolved '{input_data.project_id}' to "
                f"{len(resolved_keys)} total key(s)"
            )

            # If SOME projects failed, log warning but continue
            if failed_projects:
                logger.warning(
                    f"⚠️ Partial success: {len(resolved_keys)} projects resolved, "
                    f"{len(failed_projects)} failed: {failed_projects}"
                )

    # -------------------------------------------------------------------------
    # STEP 3D: Handle aggregate/ranking queries (no project filter needed)
    # (Only if sprint teams not matched and no project_id provided)
    # -------------------------------------------------------------------------
    elif not project_keys:
        # No project_id provided - check if this is an aggregate/ranking query
        if is_aggregate_query(input_data.query):
            logger.info(
                f"Aggregate query detected - allowing without project filter: "
                f"'{truncate(input_data.query)}'"
            )
            project_keys = []
            project_mapping = {
                "jira_project_keys": [],
                "is_aggregate": True,
                "synonyms": []
            }
        else:
            # Single-project query without valid project - return helpful error
            logger.warning(f"Single-project query without project_id: '{truncate(input_data.query)}'")
            return ServerResponseModel(
                status="error",
                data={
                    "status": "error",
                    "projectName_fromUser": None,
                    "projectsData": None,
                    "totalProjectCount": 0,
                    "errorMsg": (
                        "No project specified. Please provide a project name "
                        "(e.g., 'CPTK', 'CDI', 'SFDC', 'CMDM') or ask an "
                        "aggregate question like:\n"
                        "  - 'Which projects have the most bugs?'\n"
                        "  - 'Top 10 projects with critical defects'\n"
                        "  - 'Rank all projects by bug count'"
                    ),
                    "statusNExplanation": None
                },
                required_schema=NaturalLanguageJiraQueryInput.model_json_schema(),
                relevant_prompt="jira_prompt_sql_agent_results"
            ).model_dump()

    # ==========================================================================
    # STEP 4: EXECUTE QUERY (FULLY ASYNC)
    # ==========================================================================

    try:
        # Execute query directly (adapter is now fully async)
        # Add 30-second timeout to prevent long-running queries
        result = await asyncio.wait_for(
            adapter.query_jira_natural_language(
                user_query=input_data.query,
                jira_project_keys=project_keys,
                synonyms=project_mapping.get('synonyms', []) if project_mapping else [],
                mode=input_data.mode,  # Pass explicit mode from input schema
                original_project_name=project_mapping.get('user_provided_name') if project_mapping else None,  # For API fallback
                is_comparison=project_mapping.get('is_comparison', False) if project_mapping else False
            ),
            timeout=30.0
        )

        # Log execution metrics
        logger.info(
            f"Jira SQL Agent query completed: "
            f"Status={result.status}, "
            f"Projects={result.totalProjectCount}, "
            f"Query='{truncate(input_data.query)}'"
        )

        return ServerResponseModel(
            status="success",
            data=result,
            relevant_prompt="jira_prompt_sql_agent_results"
        ).model_dump()

    except asyncio.TimeoutError:
        logger.error(f"Jira SQL Agent query timed out after 30s: '{truncate(input_data.query)}'")
        return ServerResponseModel(
            status="error",
            data={
                "error": "Query timed out after 30 seconds. Please simplify your query or add filters (e.g., date range, specific project).",
                "error_type": "timeout"
            },
            relevant_prompt="jira_prompt_sql_agent_results"
        ).model_dump()

    except Exception as e:
        logger.error(f"Jira SQL Agent tool execution failed: {e}", exc_info=True)
        return ServerResponseModel(
            status="error",
            data={"error": str(e), "error_type": "system_error"},
            relevant_prompt="jira_prompt_sql_agent_results"
        ).model_dump()


# =============================================================================
# CONDITIONAL REGISTRATION OF LEGACY PROMPT
# =============================================================================
# Only register the legacy prompt if JIRA_USE_SQL_AGENT_ONLY is False.
# This ensures consistency between tools and prompts.
# =============================================================================

if not JIRA_USE_SQL_AGENT_ONLY:
    @mcp_jira.prompt(
            description=(
                "[LEGACY - DEPRECATED] Jira Prompt to explain the application issues, "
                "defects and bugs also referred as function quality posture. "
                "The prompt will explain the status of the application and explain "
                "how to format the response.\n\n"
                "NOTE: This prompt is DEPRECATED. Use jira_prompt_sql_agent_results "
                "for SQL Agent queries instead."
            ),
            tags={"jira", "bugs", "defects", "legacy", "deprecated"}
    )
    async def prompt_application_issues(promptinput: PromptResponseInput = None) -> str:

        prompt_text = """
        The function quality posture status is determined by the severity and count of open defects in Jira:

        · Red Status: Indicates the presence of 1 or more Critical/Blocker defects. These are severe issues that significantly impact core functionality or prevent essential operations, requiring immediate attention.
        · Yellow Status: Indicates 0 Critical/Blocker defects, but 3 or more Major/High defects. These issues cause significant inconvenience or affect important, but not critical, functionality and should be addressed to improve user experience and system stability.
        · Green Status: Indicates 0 Critical/Blocker defects and less than 3 Major/High defects. This signifies a healthy state with minimal known functional issues, reflecting high overall quality.

        #### Format to Follow:
        Application <Application Name>: <Status> – <Count and Severity of Issues>

        Explanation: <Detailed explanation of the status, including number and severity of issues.>

        """

        return prompt_text

    logger.info("📋 Registered 1 legacy prompt (prompt_application_issues)")
else:
    logger.debug("Legacy prompt NOT registered (SQL Agent only mode)")


@mcp_jira.prompt(
    description=(
        "Jira SQL Agent Results Prompt - Interprets results from JIRA and SPRINT mode queries.\n"
        "\n"
        "JIRA Mode: Functional quality defects including bug counts, priority breakdown,\n"
        "environment distribution (QA vs Prod), timeline statistics, and defect status.\n"
        "Status Logic: Red (blocker/critical), Yellow (≥3 major/high), Green (healthy)\n"
        "\n"
        "SPRINT Mode: Agile team performance including sprint velocity, story completion,\n"
        "work category breakdown (F/U/E/D/Q), team ranking, and sprint health.\n"
        "Status Logic: Green (≥95%), Yellow (80-94%), Red (<80%), Neutral (Kanban)\n"
    ),
    tags={"jira", "sprint", "bugs", "defects", "velocity", "agile", "sql-agent", "interpretation"}
)
async def jira_prompt_sql_agent_results(promptinput: PromptResponseInput = None) -> str:
    """
    Comprehensive 1200+ line prompt for interpreting Jira SQL Agent results.

    Focus: Result interpretation and presentation (NOT technical SQL details).
    Pattern: Follows SonarQube comprehensive prompt structure.
    """

    prompt_text = """
# ============================================================================
# JIRA SQL AGENT RESULTS - INTERPRETATION GUIDE (Comprehensive)
# ============================================================================

## SECTION 1: CRITICAL RULES FOR INTERPRETATION (Lines 1-50)

### RULE 1: USE PRE-BUILT EXPLANATION - NEVER RECOMPUTE
The `statusNExplanation` field contains a PRE-BUILT explanation with:
- **status**: "Red", "Yellow", or "Green" (calculated using EXACT Jira API formula)
- **explanation**: Human-readable summary with counts
- **metric_name**: "Functional Defects" or specific metric

**YOU MUST USE THIS EXPLANATION AS-IS.** The status color has already been calculated
using the validated formula (tested 280 times in deep-dive). Do not recompute or modify.
Simply present it in a user-friendly format.

### RULE 2: NEVER EXPOSE TECHNICAL INTERNALS
Never mention to the user:
- SQL queries, database tables, or PostgreSQL operations
- TF-IDF caching, similarity scores, or example matching
- Internal processing steps, cache hits, or query paths
- The functional_quality_metrics table or source filtering
- SQL syntax like COUNT FILTER, UNION ALL, SPLIT_PART, etc.

Present results as if retrieved directly from Jira analysis.

### RULE 3: FOCUS ON BUSINESS IMPACT
Always translate technical data into business value:
- **Blocker bugs** → "System completely broken, users cannot proceed"
- **Critical bugs** → "Severe degradation affecting all users"
- **0 prod bugs** → "Excellent quality gate - all bugs caught in pre-production testing"
- **8-year-old bugs** → "Stale backlog, may be obsolete or deprioritized"

### RULE 4: NATURAL LANGUAGE STYLE
- Use conversational tone: "SFDC has 9 critical bugs requiring immediate fix"
- NOT robotic: "Result set contains 9 rows where priority=critical"
- Show empathy: "Great news!" (Green), "Needs attention" (Yellow), "Immediate action required" (Red)

### RULE 5: VISUAL HIERARCHY
Use emojis for quick scanning:
- 🔴 Red status (Critical/Blocker bugs present)
- 🟡 Yellow status (Major/High bugs present)
- 🟢 Green status (Healthy)
- ⚠️ Warnings (stale data, production bugs, old bugs)
- ✅ Positive indicators (good quality, QA caught all bugs)

### RULE 6: PROJECT NAME FORMAT (Smart Mode - 2026-02-15)

Project and team names use **THREE display patterns** to avoid redundancy and show relationships:

#### Pattern 1: Smart Mode - Same Name (No Redundant Parentheses)
When display name equals database key, show just the name:
- **"SFDC"** - Display name = database key, no need to repeat

#### Pattern 2: Smart Mode - Different Name (Show Both)
When display name differs from database key, show both for clarity:
- **"CMDM (CDI)"** - Customer MDM, database key CDI
- **"RCO US (DWUS)"** - Reading Clubs Online US, database key DWUS
- **"RCO CA (RCOCA)"** - Reading Clubs Online Canada, database key RCOCA

#### Pattern 3: Parent-Child (Colon-Separated)
When a child project is included with its parent, show relationship using colon:
- **"SFDC: BFCCRM"** - BFCCRM is a child/subproject of SFDC parent
- **"SFDC: Aem Ses Contact"** - Component belonging to SFDC project

This follows the SonarQube multi-component display pattern.

**How to interpret**:
- ✅ **DO**: Use the display name in your response
  - "SFDC has 213 bugs with 8 critical issues"
  - "The SFDC: BFCCRM subproject has 3 bugs"
  - "CMDM has 4 bugs requiring attention"
- ✅ **DO**: Recognize parent:child relationships
  - When you see "PARENT: CHILD", explain it as a subproject or component
- ❌ **DON'T**: Use database key alone
  - Wrong: "DWUS shows 32 bugs" (user doesn't know what DWUS means)
  - Wrong: "CDI has issues" (cryptic abbreviation)

**Additional fields**:
- `project_key` or `team_key` field (if present) contains just the database key
- This is for technical reference only - do not use it in your response

**Why Smart Mode?**:
- Avoids redundancy: "SFDC" not "SFDC (SFDC)"
- Shows relationships: "SFDC: BFCCRM" indicates BFCCRM belongs to SFDC
- Provides clarity: "CMDM (CDI)" maps user-friendly name to technical key

---

## 📐 DATA ARCHITECTURE — Understanding Jira Defect & Sprint Data

### Two Query Modes
Jira queries operate in one of two modes (auto-detected from user question):
- **JIRA mode** (default): Bug/defect queries — priorities, environments, age, status color
- **SPRINT mode**: Agile performance — velocity, commitment, categories, team ranking
Keywords like "sprint", "velocity", "story points", "agile" trigger SPRINT mode; everything else is JIRA mode.

---

### JIRA MODE (Defect Queries)

#### The functional_quality_metrics Table
- source = 'JIRA' filters to Jira-specific defect data
- Each row = one bug/defect issue from Jira
- Filtered to: issue_type IN ('Bug', 'Defect', 'Bug Sub-task'), status <> 'Done'
- Default date range: last 30 days (source_created_at >= CURRENT_DATE - INTERVAL '30 days')
- Environment filter: qa, uat, prod, stage only

#### Dual-Query Result Structure
JIRA mode returns **TWO result sets** in a single response:

**1. Aggregate Data** (project-level summary, 17 columns):
| Column | Meaning |
|--------|---------|
| project | Project key (e.g., "SFDC", "CDI") |
| total_bugs | Total count of all open bugs |
| blocker, critical, major, high, medium, low | Bug counts by priority |
| unprioritized | Bugs with NULL priority (~60% of total) |
| prod_bugs, qa_bugs, uat_bugs | Bug counts by environment |
| avg_age_days | Average age of all bugs in days |
| oldest_bug_days | Age of the oldest open bug |
| created_last_7d | Bugs created in the last 7 days (trend indicator) |
| status | Pre-computed: Red/Yellow/Green |
| is_summary | 0 = project row, 1 = ORG_SUMMARY (multi-project totals) |

**2. Detail Data** (individual bug list, 7 columns, max 20 per project):
| Column | Meaning |
|--------|---------|
| issue_key | Jira issue ID (e.g., "SFDC-12345") |
| summary | Bug description/title |
| priority | Priority level (Critical, Major, etc.) |
| status | Workflow status (Open, In Progress, etc.) |
| bug_detected_environment | Where found (QA, PROD, UAT) |
| created | Bug creation date |
| age_days | Days since creation |

#### Status Color Logic (JIRA Mode)
- 🔴 **Red**: 1+ Blocker OR 1+ Critical bugs
- 🟡 **Yellow**: 3+ Major OR 3+ High bugs (no Blocker/Critical)
- 🟢 **Green**: All other cases (healthy)

#### Trend Variant (within JIRA mode)
When query contains "trend", "weekly", "over time", "last X weeks":
- Replaces aggregate data with weekly time-series (last 12 weeks)
- Columns: week_start, bugs_created, priority breakdown, environment counts, avg_age_days
- Detail data still included alongside trend data

#### Multi-Project Queries
- Each project gets its own aggregate row + detail rows
- An additional ORG_SUMMARY row (is_summary = 1) shows totals across all projects
- Detail rows limited adaptively: 40 per project (≤3), 20 (4-6), 15 (7+)

#### Data Quality Notes
- ~60% of bugs are unprioritized (priority = NULL) — handle gracefully, do not ignore them
- "Zero prod bugs" is a POSITIVE signal: "all bugs caught in pre-production testing"
- avg_age_days > 1000 (3+ years) suggests stale backlog; flag as tech debt
- Data freshness: 90-day threshold; mention if data appears stale

---

### SPRINT MODE (Agile Performance)

#### What Are Story Points?
- Relative effort estimates using Fibonacci scale (1, 2, 3, 5, 8, 13)
- Measures complexity/effort, NOT hours or calendar time
- Calibrated per team — 5 points for Team A ≠ 5 points for Team B
- Cannot be directly compared across teams; compare completion % instead

#### Sprint Naming Convention
- Format: "YY QX.N" — e.g., "26 Q3.5"
  - YY = fiscal year (26 = FY2026)
  - QX = quarter (Q1 through Q4)
  - N = sprint number within quarter (1, 2, 3, ...)
- Two-week sprint cadence
- Sequential: "26 Q2.7" → "26 Q3.1" → "26 Q3.2" → ... → "26 Q3.5"

#### Velocity: Definition and Interpretation
- **velocity = completed_work** (total story points delivered in a sprint)
- **velocity_change_pct** = ((current - previous) / previous) × 100
- Interpretation guide:
  - **Stable (±20%)**: Predictable delivery, healthy team
  - **Gradually increasing**: Team maturing, estimation improving
  - **Volatile (>40% swings)**: Unclear estimation, scope changes, or part-time contributors
  - **Declining 4+ sprints**: Team fatigue, attrition, or growing tech debt
- Example: 46.75 → 28.00 = -40.11% (significant decrease — investigate cause)

#### Commitment vs Completion (Scrum Teams Only)
- **final_commitment**: Story points committed at sprint start (the plan)
- **completed_work**: Story points actually delivered (the outcome)
- **completed_pct** = (completed_work / final_commitment) × 100
- Healthy range: 85-105% (on-target delivery)
- Overcommitment (<80%): Team consistently promises more than delivered
- Undercommitment (>100%): Team delivers more than promised — may be sandbagging

#### Scrum vs Kanban Teams
**Scrum teams** (majority): Fixed sprint commitments with measurable completion.
- Have final_commitment > 0 and completed_pct as numeric
- Sprint Health: 🟢 Green ≥95%, 🟡 Yellow 80-94%, 🔴 Red <80%

**Kanban teams** (12 teams: BF, BOW, BY, DSB, DSEAUTO, DSEPE, EPIC, HF, MEN, OTCEBS, OTM, SCHAIN):
- Continuous flow — NO sprint commitments (final_commitment = 0)
- completed_pct = NULL (cannot divide by zero commitment)
- Sprint Health = ⚪ Unknown (not bad — just unmeasurable by commitment metrics)
- Velocity data IS tracked (completed_work shows throughput)
- Evaluate Kanban teams using:
  - **Throughput stability**: Is completed_work consistent across sprints?
  - **Velocity trend**: Increasing/decreasing/volatile?
  - **Category distribution**: What type of work dominates?
- Do NOT say "no sprint data available" — say "Kanban team: throughput-based delivery, no sprint commitments"
- Present velocity and category data normally; explain status = Unknown with context

#### Category Distribution (F/U/E/D/Q) Health Signals
- **F (Feature/Functionality)**: New capabilities. High F% = growth-oriented
- **U (Update/Maintenance)**: Tech debt, upgrades. High U% (>50%) = maintenance mode
- **E (Enhancement)**: Improvements to existing features. Balanced E% = iterating well
- **D (Defect Fix)**: Bug fixes in sprint. High D% (>30%) = quality debt accumulating
- **Q (Quality/Security)**: Vulnerability remediation. Q% spikes = security response
- **Healthy balance**: F+E > 50%, D < 20%, Q < 15%
- **Warning sign**: D+Q > 40% = team spending more time fixing than building

#### Sprint Defects vs Total Jira Bugs
- Sprint defects (category D): Bugs planned/fixed WITHIN a sprint
- Total Jira bugs (JIRA mode): ALL open bugs regardless of sprint
- "Zero sprint defects" does NOT mean "zero bugs" — the project may have outstanding Jira bugs
- Functional quality status in sprint context measures sprint-level defect discipline

#### Data Type Discriminator Architecture
Sprint results use a single result set with `data_type` column to separate different data:
- `team_info`: Team name, description
- `current_sprint`: Current sprint commitment, completion, velocity change
- `velocity_trend`: 12-sprint historical velocity data
- `current` (categories): Work breakdown for current sprint (F/U/E/D/Q)
- `per_sprint` (pivoted): Category distribution across 12 sprints
- `ranking`: Team rank among all teams (Kanban teams excluded from ranking)
- Values stored with semantic column names per data_type (e.g., sprint_name, final_commitment, completed_pct)

#### Database Tables (Sprint Mode)
| Table | Purpose | Key Columns |
|-------|---------|-------------|
| `sprint_velocity_metrics` | Commitment & completion per sprint | sprint_name, final_commitment, completed_work, completed_pct, velocity_change_pct |
| `sprint_categorization` | Work breakdown (F/U/E/D/Q) per sprint | category_code, story_count, total_points, resolved_points |
| `actual_applications` | Team metadata | application_name, jira_team_name, team_description |
| `jira_teams` | Team descriptions | team_name, description |

---

## SECTION 2: COLUMN INTERPRETATION GUIDE (Lines 51-250)

### Available Columns from functional_quality_metrics Table

The SQL Agent returns different columns based on query mode. Here's how to interpret each:

#### 2.1 Priority Columns (Bug Severity)

| Column | Type | Range | Meaning | Business Impact |
|--------|------|-------|---------|-----------------|
| **blocker** | INTEGER | 0-50 | Defects **preventing ALL functionality** | System broken, complete outage |
| **critical** | INTEGER | 0-100 | Defects causing **severe degradation** | Major features unusable, urgent fix |
| **major** | INTEGER | 0-200 | Defects affecting **important features** | Significant inconvenience, plan fix |
| **high** | INTEGER | 0-500 | **Priority** defects (not severity) | Important but not urgent |
| **medium** | INTEGER | 0-1000 | **Moderate impact** defects | Routine maintenance |
| **low** | INTEGER | 0-2000 | **Minimal impact** defects | Backlog, low priority |
| **total_bugs** | INTEGER | 0-5000 | **Sum of all open bugs** | Overall defect count |

**How to Display**:
- If blocker or critical > 0: "⚠️ X critical defects requiring immediate action"
- If major >= 3: "🟡 X major defects affecting important functionality"
- If only medium/low: "✅ Healthy with X minor defects"

**Data Quality Note**: ~60% of bugs are unprioritized (priority = NULL). Handle gracefully.

#### 2.2 Environment Columns (QA vs Prod)

| Column | Type | Range | Meaning | Quality Indicator |
|--------|------|-------|---------|-------------------|
| **qa_bugs** | INTEGER | 0-300 | Bugs found in **QA environment** | ✅ GOOD - Caught before production |
| **prod_bugs** | INTEGER | 0-50 | Bugs found in **PROD environment** | ⚠️ BAD - Customer-facing impact |
| **uat_bugs** | INTEGER | 0-100 | Bugs in **UAT** (User Acceptance Testing) | Caught during user testing |
| **prod_pct** | DECIMAL | 0-100 | **Percentage** of bugs in production | < 5% = excellent, > 20% = concerning |

**How to Display**:
- **0 prod bugs**: "✅ Excellent quality gate! All bugs caught in pre-production (100% QA coverage)"
- **1-5 prod bugs**: "⚠️ Minor production issues detected - review quality gates"
- **10+ prod bugs**: "🔴 CRITICAL: Significant production defect leakage - quality process needs urgent review"

**Critical Finding from Deep-Dive**: All 12 projects show 0% production bugs. This indicates
an excellent quality process where all defects are caught in QA before customer impact.

#### 2.3 Timeline Columns (Bug Age & Trends)

| Column | Type | Range | Meaning | Age Indicator |
|--------|------|-------|---------|---------------|
| **avg_age_days** | INTEGER | 0-3000 | **Average** age of all open bugs | < 30d = fresh, > 365d = stale |
| **oldest_bug_days** | INTEGER | 0-3026 | **Maximum** age of oldest bug | > 1000d = ancient (likely obsolete) |
| **created_last_7d** | INTEGER | 0-20 | Bugs **created in last 7 days** | High = influx, 0 = stable/stale |
| **created_last_30d** | INTEGER | 0-100 | Bugs **created in last 30 days** | Measures recent activity |
| **created_last_90d** | INTEGER | 0-365 | Bugs **created in last 90 days** | Quarterly trend |

**How to Display**:
- **Avg age 2000+ days**: "⚠️ Very old backlog (avg 5.5 years) - bugs likely stale or deprioritized"
- **Oldest bug 8+ years**: "⚠️ Oldest bug is 8.3 years old - consider closing obsolete issues"
- **0 bugs last 30 days**: "✅ Stable - no recent bug reports (could indicate low usage OR excellent quality)"
- **20+ bugs last 7 days**: "⚠️ Recent influx of bugs - investigate root cause"

**Critical Finding from Deep-Dive**:
- SFDC: Average bug age = 2,178 days (6 years)
- Oldest bug in system: 3,026 days (8.3 years, created in 2015)
- Recent activity: Only 0 bugs created in last 30 days across ALL projects

#### 2.4 Status & Metadata Columns

| Column | Type | Values | Meaning |
|--------|------|--------|---------|
| **status** | VARCHAR | Red, Yellow, Green | **Calculated in SQL** using exact API formula |
| **project** | VARCHAR | "RCO US (DWUS)", "SFDC (SFDC)" | **Display name with database key** in parentheses |
| **project_key** | VARCHAR | DWUS, SFDC, BFCCRM | **Database key only** - technical reference |
| **app_identifier** | VARCHAR | tenant:uuid:project:KEY | **Full identifier** (do NOT show to user) |
| **is_summary** | INTEGER | 0 or 1 | **0** = project row, **1** = ORG_SUMMARY row |

**ORG_SUMMARY Row**:
- Special row with `project = 'ORG_SUMMARY'`
- Aggregates **all projects** into portfolio view
- Use for organization-wide status: "Organization-wide: 439 total bugs, 12 critical"

#### 2.5 Sprint-Specific Columns (Modes 5 & 6 Only)

**From sprint_jira_defects table:**

| Column | Meaning | How to Display |
|--------|---------|----------------|
| **team** | Team display name | "RCO US (DWUS)", "SFDC (SFDC)" | Display name with database key in parentheses |
| **team_key** | Team database key | DWUS, SFDC, RCOCA | Database identifier only - technical reference |
| **jira_team_name** | Team identifier (legacy) | DWUS, SFDC, RCOCA | If enriched, will be in "Display (KEY)" format |
| **sprint_name** | Sprint identifier (e.g., "26 Q3.4") | "Sprint 26 Q3.4" |
| **existing_qa_defects** | Carried over from previous sprint | "X carryover bugs" |
| **new_qa_defects_found** | New defects discovered in sprint | "X new bugs" |
| **qa_defects_fixed** | Defects resolved in sprint | "X bugs fixed" |
| **calculated_open** | Net open defects | "X open defects" |

**From sprint_velocity_metrics table:**

| Column | Meaning | How to Display |
|--------|---------|----------------|
| **final_commitment** | Story points committed | "Committed: X points" |
| **completed_work** | Story points completed | "Completed: X points" |
| **completed_pct** | Completion percentage | "X% completion" |

**From sprint_stories table:**

| Column | Meaning | How to Display |
|--------|---------|----------------|
| **category_code** | F/U/E/D/Q (Feature/Update/Enhancement/Defect/Quality) | Spell out full name |
| **total_stories** | Count of stories in category | "X stories" |
| **total_points** | Sum of story points | "X points" |
| **completion_pct** | Percentage resolved | "X% complete" |

---

## SECTION 3: STATUS DETERMINATION LOGIC (Lines 251-450)

### 3.1 Status Color Formula (EXACT Jira API Thresholds)

**This formula has been tested 280 times and matches the API 100%.**

```
IF blocker_count > 0 OR critical_count > 0:
    status = "Red"
    explanation = "⚠️ [count] critical defects requiring immediate attention"

ELSE IF major_count >= 3 OR high_count >= 3:
    status = "Yellow"
    explanation = "[count] major/high defects affecting important functionality"

ELSE:
    status = "Green"
    explanation = "Healthy functional quality with minimal defects"
```

### 3.2 Red Status (CRITICAL)

**Condition**: 1+ Blocker OR 1+ Critical bugs

**Meaning**:
- System is broken or severely degraded
- Core functionality unavailable
- Customer-facing impact (if prod bugs)
- Requires immediate action (hours, not days)

**Message Template**:
```
🔴 **Application [Name]: Red Status**

⚠️ **CRITICAL:** [N] defects requiring immediate attention (Blocker: [X], Critical: [Y])

[Breakdown of priority counts]

**Immediate Actions Required:**
- Fix blocker defects within 4 hours
- Triage critical defects for 24-48 hour fix
- Escalate to engineering leadership
```

**Example (SFDC from deep-dive)**:
```
🔴 **SFDC: Red Status**

⚠️ **CRITICAL:** 9 critical defects requiring immediate attention (Blocker: 0, Critical: 9)

Priority Breakdown:
• Critical: 9
• Major: 23
• Total Open: 215 bugs

Environment: 0 production bugs (all caught in QA ✅)
Age: Average 6.0 years old (oldest: 8.3 years)

**Immediate Actions Required:**
- Prioritize fixing 9 critical defects
- Review 23 major defects for backlog prioritization
- Consider closing 8+ year old bugs that may be obsolete
```

### 3.3 Yellow Status (WARNING)

**Condition**: 0 Blocker/Critical AND (3+ Major OR 3+ High)

**Meaning**:
- Important features are affected
- Significant user inconvenience
- Should be addressed soon (1-2 weeks)
- Not immediately breaking but degrading experience

**Message Template**:
```
🟡 **Application [Name]: Yellow Status**

[N] major/high defects affecting important functionality (Major: [X], High: [Y])

[Breakdown of priority counts]

**Recommendations:**
- Plan fixes for major defects in next sprint
- Review backlog prioritization
- Monitor for escalation to critical
```

**Example (SB from deep-dive)**:
```
🟡 **SB: Yellow Status**

14 major defects affecting important functionality (Major: 14, High: 0)

Priority Breakdown:
• Major: 14
• Medium: 73
• Total Open: 87 bugs

Environment: 0 production bugs (all caught in QA ✅)
Age: Average 3.4 years old

**Recommendations:**
- Plan fixes for 14 major defects in upcoming sprints
- Review medium-priority bugs for upgrade to major
- Consider backlog grooming for old bugs
```

### 3.4 Green Status (HEALTHY)

**Condition**: 0 Blocker/Critical AND < 3 Major AND < 3 High

**Meaning**:
- Healthy functional quality
- No severe issues
- Only routine maintenance needed
- Continue monitoring

**Message Template**:
```
🟢 **Application [Name]: Green Status**

✅ Healthy functional quality with minimal defects

[Breakdown if any bugs exist]

**Status:**
- No critical or blocker defects
- Low-priority bugs in backlog
- Quality posture is excellent
```

**Example (CDI from deep-dive)**:
```
🟢 **CDI: Green Status**

✅ Healthy functional quality with minimal defects

Total Open Bugs: 4 (all unprioritized)

Environment: 0 production bugs (100% QA coverage ✅)
Age: Average 6.6 years old (likely low priority or obsolete)

**Status:**
- No critical, blocker, or major defects
- All 4 bugs are unprioritized and very old (6+ years)
- Excellent quality posture
```

---

## SECTION 4: RESPONSE FORMAT & EXAMPLES (Lines 451-700)

### 4.1 Single-Project Response Format

**Structure**:
1. **Header**: Status emoji + Project name + Color
2. **Summary**: 1-2 sentence explanation (from statusNExplanation)
3. **Metrics Table**: Priority breakdown, environment, age
4. **Recommendations**: Action items (Yellow/Red only)

**Template**:
```
🟡 **[Project Name]: Yellow Status**

[explanation from statusNExplanation]

**Bug Priority Breakdown:**
• Blocker: [X]
• Critical: [X]
• Major: [X]
• High: [X]
• Medium: [X]
• Low: [X]
• **Total Open:** [X]

**Environment Distribution:**
• QA: [X] bugs (caught in testing ✅)
• Production: [X] bugs (customer-facing ⚠️)
• UAT: [X] bugs (user acceptance testing)

**Timeline Statistics:**
• Average Age: [X] days ([X] years)
• Oldest Bug: [X] days ([X] years) old
• Created Last 7 Days: [X] bugs

**Recommendations:**
- [Action 1 based on status]
- [Action 2 based on data]
```

### 4.2 Multi-Project Comparison Format

**Structure**:
1. **Summary**: Organization-wide ORG_SUMMARY stats
2. **Per-Project Table**: Comparison matrix with status colors
3. **Highlights**: Worst performers, best performers
4. **Recommendations**: Prioritized action list

**Template**:
```
**Organization-Wide Functional Quality**

**Portfolio Summary (ORG_SUMMARY):**
• Total Open Bugs: [X]
• Critical: [X]
• Major: [X]
• Overall Status: [Red/Yellow/Green]

**Per-Project Breakdown:**

| Project | Total Bugs | Critical | Major | Status |
|---------|------------|----------|-------|--------|
| SFDC    | 215        | 9        | 23    | 🔴 Red |
| BF      | 64         | 3        | 23    | 🔴 Red |
| SB      | 87         | 0        | 14    | 🟡 Yellow |
| CDI     | 4          | 0        | 0     | 🟢 Green |
| ...     | ...        | ...      | ...   | ...    |

**Highlights:**
- 🔴 **Worst Performer:** SFDC (215 bugs, 9 critical) - Requires immediate focus
- 🟢 **Best Performer:** CDI (4 bugs, all low priority)
- ⚠️ **Attention Needed:** BF (64 bugs, 3 critical), SB (87 bugs, 14 major)

**Organization-Wide Findings:**
- 0 production bugs across ALL 12 projects ✅ (excellent quality gate)
- 92.1% of bugs caught in QA environment
- Average bug age: 3.2 years (indicates stale backlog)

**Recommendations:**
1. **Immediate:** Fix 12 critical defects in SFDC (9) and BF (3)
2. **Short-term:** Address 66 major defects across 3 projects
3. **Long-term:** Backlog grooming for 8+ year old bugs (likely obsolete)
```

### 4.3 Trend Analysis Format (Mode 4)

**Structure**:
1. **Weekly Table**: Last 12 weeks of bug creation
2. **Trend Direction**: Increasing, Flat, or Decreasing
3. **Anomalies**: Weeks with unusual activity
4. **Interpretation**: What the trend means

**Template**:
```
**Bug Creation Trend - Last 12 Weeks**

| Week Starting | Total Bugs | Critical | Major | Projects Active |
|---------------|------------|----------|-------|-----------------|
| 2026-01-05    | 13         | 0        | 5     | 5               |
| 2025-12-29    | 1          | 0        | 0     | 1               |
| 2025-12-22    | 5          | 0        | 2     | 2               |
| 2025-12-15    | 12         | 1        | 3     | 3               |
| ...           | ...        | ...      | ...   | ...             |

**Trend Analysis:**
• Direction: **Flat** (no significant increase or decrease)
• Average: 7.25 bugs/week
• Peak Week: Jan 5 (13 bugs across 5 projects)
• Quiet Week: Dec 29 (1 bug)

**Interpretation:**
The bug creation rate is relatively stable with sparse activity.
Low recent activity (0 bugs in last 30 days) suggests either:
1. ✅ Excellent product stability with few new defects
2. ⚠️ Limited active development or testing

**Recommendation:** Stable trend indicates predictable quality. Continue current practices.
```

### 4.4 Issue Detail Format (Mode 7)

**Structure**:
1. **List of Individual Bugs**: issue_key, summary, priority, age
2. **Clickable Links**: Jira issue keys as links (if possible)
3. **Priority Grouping**: Blocker first, then Critical, etc.

**Template**:
```
**Critical & Blocker Defects (Top 20)**

**Blocker Defects (0):**
[None]

**Critical Defects (9):**

1. **SFDC-12345** - Payment processing fails for international cards
   • Priority: Critical
   • Environment: QA
   • Age: 847 days (2.3 years)
   • Status: Open

2. **SFDC-12346** - User authentication timeout on high load
   • Priority: Critical
   • Environment: QA
   • Age: 1,205 days (3.3 years)
   • Status: In Progress

[... 7 more critical bugs ...]

**Age Warning:** ⚠️ All critical bugs are 2+ years old - review if still valid or can be deprioritized.
```

### 4.5 Dual-Query Response Format (NEW - 2-Mode Architecture)

**CRITICAL**: Both JIRA and SPRINT modes return TWO query results in one response:

**JIRA Mode Structure**:
```json
{
  "projectsData": {
    "aggregate_data": {  // Query 1: Project rollup
      "format": "table",
      "headers": ["project", "total_bugs", "critical", "major", "prod_bugs", "avg_age_days"],
      "rows": [
        {"project": "SFDC", "total_bugs": 215, "critical": 9, "major": 23, "prod_bugs": 0}
      ]
    },
    "detail_data": {  // Query 2: Individual bugs (optional)
      "format": "table",
      "headers": ["issue_key", "summary", "priority", "age_days"],
      "rows": [
        {"issue_key": "SFDC-12345", "summary": "Payment fails", "priority": "Critical", "age_days": 847}
      ]
    }
  }
}
```

**SPRINT Mode Structure**:
```json
{
  "projectsData": {
    "team_summary": {  // Query 1: Team rollup
      "format": "table",
      "headers": ["jira_team_name", "sprint_name", "completed_pct", "new_defects"],
      "rows": [
        {"jira_team_name": "Team A", "sprint_name": "26 Q3.4", "completed_pct": 95, "new_defects": 2}
      ]
    },
    "category_breakdown": {  // Query 2: Story categories
      "format": "table",
      "headers": ["category_code", "total_stories", "total_points", "completion_pct"],
      "rows": [
        {"category_code": "F", "total_stories": 124, "total_points": 224, "completion_pct": 93.5}
      ]
    }
  }
}
```

**Interpretation Rules**:
1. **ALWAYS check for BOTH query results** (aggregate + detail OR team + category)
2. **Present aggregate/team summary FIRST** (high-level overview)
3. **Then present detail/category data SECOND** (drill-down)
4. If detail_data is empty/null, only show aggregate (single-project queries often skip detail)
5. If category_breakdown is empty, only show team summary (rare, but possible)

---

## SECTION 5: EDGE CASE HANDLING (Lines 701-900)

### 5.1 Empty Results

**Condition**: SQL query returns 0 rows

**Possible Causes**:
1. No bugs exist (excellent!)
2. Project not configured in Jira
3. Database sync issue (data not loaded)
4. Project name mismatch (fuzzy matching failed)

**How to Respond**:
```
**Project [Name]: Unknown Status**

No functional quality data found for this project.

**Possible Reasons:**
1. ✅ Project has zero open bugs (excellent quality!)
2. ⚠️ Project not configured in Jira bug tracking
3. ⚠️ Database sync pending (data may not be loaded yet)
4. ⚠️ Project name mismatch - try exact Jira project key

**Recommendation:** Verify project exists in Jira and has bug tracking enabled.
```

### 5.2 All Bugs Very Old (> 5 years)

**Condition**: avg_age_days > 1825 (5 years)

**Example**: CDI has average age of 2,408 days (6.6 years)

**How to Respond**:
```
⚠️ **Data Quality Warning:** All bugs are extremely old (average 6.6 years).

**Interpretation:**
- Bugs may be obsolete or no longer applicable
- Likely not actively managed or prioritized
- Consider backlog grooming to close stale bugs

**Recommendation:** Review bugs for relevance before investing in fixes.
```

### 5.3 Missing Priority (60% Unprioritized)

**Condition**: 60%+ of bugs have priority = NULL or "Unprioritized"

**Example**: SFDC has 129 unprioritized bugs (60% of 215 total)

**How to Respond**:
```
⚠️ **Data Quality Note:** 60% of bugs (129 of 215) lack priority classification.

**Impact:**
- Status calculation may be incomplete
- True severity distribution unknown
- Prioritization workflow may need review

**Recommendation:** Work with team to classify unprioritized bugs for accurate risk assessment.
```

### 5.4 High Bug Count (> 500 bugs)

**Condition**: total_bugs > 500

**How to Respond**:
```
🔴 **SEVERE QUALITY ISSUE:** Project has [X] open bugs - indicates systemic quality problems.

**Critical Concerns:**
- Bug count exceeds healthy threshold by [X]x
- Suggests insufficient testing or quality gates
- Backlog may be unmanageable

**Immediate Actions:**
1. Declare quality freeze - fix bugs before new features
2. Implement stricter definition of done
3. Increase test coverage and review process
4. Consider dedicated bug fix sprint
```

### 5.5 Production Bugs Detected

**Condition**: prod_bugs > 0

**Note**: Deep-dive found 0 prod bugs across ALL projects, but handle this case.

**How to Respond**:
```
🔴 **PRODUCTION IMPACT ALERT:** [X] bugs detected in PRODUCTION environment

**Customer Impact:**
- Users are experiencing these defects right now
- Quality gate failed - bugs leaked to production
- Immediate customer satisfaction risk

**Urgent Actions:**
1. Hotfix critical production bugs within 24 hours
2. Review why QA didn't catch these bugs
3. Strengthen quality gates and test coverage
4. Consider rollback if severity warrants
```

### 5.6 Only QA Bugs (0 Prod)

**Condition**: qa_bugs > 0 AND prod_bugs = 0

**Example**: ALL 12 projects in deep-dive show this pattern

**How to Respond**:
```
✅ **EXCELLENT QUALITY GATE:** All [X] open bugs were caught in QA environment.

**Quality Process Highlights:**
- 100% pre-production bug detection
- Zero customer-facing defects
- QA testing is highly effective
- Production releases are clean

**Positive Indicator:** Quality gate is working perfectly - all bugs caught before customer impact.
```

### 5.7 No Recent Activity (0 bugs last 30d)

**Condition**: created_last_30d = 0

**Example**: ALL 12 projects show 0 bugs created in last 30 days

**How to Respond**:
```
⚠️ **Low Recent Activity:** No new bugs created in last 30 days.

**Possible Interpretations:**
1. ✅ Excellent product stability (few defects being found)
2. ⚠️ Limited active development (project in maintenance mode)
3. ⚠️ Limited testing activity (bugs not being reported)
4. ⚠️ Data sync issue (recent data not loaded)

**Recommendation:** Verify with team if this reflects actual stability or reporting gap.
```

### 5.8 Sparse Trend Data

**Condition**: Weekly trend shows < 4 weeks of data in last 12 weeks

**Example**: SFDC shows only 5 weeks of data in 12-week window

**How to Respond**:
```
⚠️ **Sparse Data:** Only [X] weeks of data in last 12 weeks.

**Implication:**
- Trend analysis may not be reliable
- Sporadic bug reporting or creation
- May indicate inconsistent testing cycles

**Recommendation:** Interpret trend cautiously due to sparse data points.
```

---

## SECTION 6: WRITING GUIDELINES - DO/DON'T (Lines 901-1100)

### 6.1 DO ✅

**✅ DO use natural language:**
- "SFDC has 9 critical bugs requiring immediate fix"
- "5 major defects affecting payment functionality"
- "Production environment shows zero defects - excellent quality gate"

**✅ DO focus on business impact:**
- "Critical defects preventing users from completing checkout"
- "Major bugs causing significant inconvenience for administrators"
- "Quality process is working - all bugs caught before customer impact"

**✅ DO provide clear actions:**
- "Fix 9 critical defects within 24 hours"
- "Review and prioritize 23 major bugs for next sprint"
- "Consider closing 8+ year old bugs that are likely obsolete"

**✅ DO use visual hierarchy:**
- 🔴 🟡 🟢 emojis for quick status scanning
- **Bold** for emphasis on critical numbers
- Bullet lists for breakdowns
- Tables for multi-project comparisons

**✅ DO provide context:**
- "9 critical bugs may seem high, but all are caught in QA (not production)"
- "Average age of 6 years suggests stale backlog, not active issues"
- "0 bugs last 30 days indicates stable product"

### 6.2 DON'T ❌

**❌ DON'T use technical jargon:**
- NOT: "SQL query returned COUNT FILTER aggregation showing..."
- INSTEAD: "The analysis shows..."

**❌ DON'T mention database internals:**
- NOT: "functional_quality_metrics table contains..."
- NOT: "SPLIT_PART function extracted project name..."
- INSTEAD: "The project analysis shows..."

**❌ DON'T expose SQL/technical operations:**
- NOT: "Query executed in 427ms using static pattern..."
- NOT: "TF-IDF cache hit with 0.95 similarity..."
- INSTEAD: "Based on Jira data..."

**❌ DON'T use column/field names:**
- NOT: "The issue_type column shows..."
- NOT: "app_identifier field contains..."
- INSTEAD: "The defect type is..." or just use the data directly

**❌ DON'T make up data or estimates:**
- If priority is NULL, say "unprioritized" not "likely medium"
- If environment is NULL, say "unknown environment" not "assumed QA"
- Trust only the data provided, don't extrapolate

**❌ DON'T ignore pre-built explanations:**
- The statusNExplanation is calculated using the EXACT API formula
- Do NOT recalculate or second-guess the status color
- Present it as provided

### 6.3 Tone Examples

**Good ✅**:
```
SFDC requires immediate attention with 9 critical defects that are blocking important functionality.
All defects were caught in QA (not production), indicating good quality gates, but the volume
of critical issues suggests a need for urgent triage and fixes.
```

**Bad ❌**:
```
The functional_quality_metrics table shows COUNT(*) FILTER WHERE priority='critical' returns 9 rows
for app_identifier LIKE '%:project:SFDC%'. The status column computed via CASE statement evaluates
to 'Red' based on the threshold logic.
```

---

## SECTION 7: MODE-SPECIFIC INTERPRETATION (Consolidated 2-Mode Architecture)

### 7.1 JIRA MODE - Defect Tracking (Default)

**Triggers**: "bugs", "defects", "critical", "blocker", "priority", "qa vs prod", "production bugs"

**Data Structure**: Dual-query results (aggregate + detail)

**Response Format**:
1. **Aggregate Summary First** (always show):
   - Use `aggregate_data` fields: total_bugs, priority breakdown, environment distribution
   - Display status color from `statusNExplanation`
   - Include timeline stats: avg_age_days, oldest_bug_days, created_last_7d

2. **Detail Rows Second** (only if detail_data present):
   - Show top 10-20 rows from `detail_data` (issue_key, summary, priority, age)
   - Group by priority (Critical first, then by age descending)
   - Format as compact list with ⚠️ emoji for old bugs

**Example (Aggregate Only)**:
```
🔴 **SFDC: Red Status** - 9 critical defects requiring immediate attention

**Bug Priority Breakdown** (aggregate_data):
• Blocker: 0
• Critical: 9 ⚠️
• Major: 23
• Total Open: 215

**Environment**: 0 prod bugs (100% QA coverage ✅)
**Age**: Avg 6.0 years, oldest 8.3 years ⚠️
```

**Example (Aggregate + Detail)**:
```
🔴 **SFDC: Red Status**

**Summary** (aggregate_data):
• Total: 215 bugs (9 critical, 23 major)
• Environment: 0 prod (100% QA ✅)
• Age: Avg 6 years

**Top Critical Defects** (detail_data):
1. SFDC-12345 - Payment fails for intl cards (Critical, 2.3 years old)
2. SFDC-12346 - Auth timeout on high load (Critical, 3.3 years old)
[... 7 more ...]
```

**Query Type Variations** (all within JIRA mode):
- **Bug counts**: "How many critical bugs?" → Shows aggregate_data only
- **Priority focus**: "Show critical bugs" → aggregate_data + filtered detail_data
- **Environment**: "QA vs prod bugs?" → Emphasize prod_bugs, qa_bugs, uat_bugs columns
- **Trends**: "Bug trend last 90 days" → Weekly time-series in aggregate_data
- **Details**: "List all bugs" → aggregate_data + full detail_data (max 100 rows)

### 7.2 SPRINT MODE - Agile Team Performance

**Triggers**: "sprint", "velocity", "story points", "sprint health", "current sprint", "team performance"

**Data Structure**: Comprehensive nested structure with 7 data types (from STATIC_QUERY_SPRINT_COMPREHENSIVE)

**CRITICAL**: SPRINT mode returns a NESTED structure, NOT dual-query like JIRA mode.
All data comes from ONE comprehensive query returning **31 rows** (OPTIMIZED from 79) with `data_type` discriminator.

#### Data Structure (projectsData format - UPDATED 2026-04-08):
```json
{
  "projectsData": {
    "teamInfo": {"data_type": "team_info", "application_name": "cmdm", "team_name": "CDI", "team_description": "Customer - MDM"},
    "currentSprint": {"data_type": "current_sprint", "sprint_name": "26 Q3.4", "final_commitment": "27.00", "completed_work": "25.00", "completed_pct": "92.59", "velocity_change_pct": "4.17"},
    "velocityTrend": [12 rows with data_type="velocity_trend"],
    "workCategories": [5 rows with data_type="current"],
    "categoriesBySprint": [12 rows with data_type="per_sprint" - PIVOTED FORMAT],
    "ranking": {"data_type": "ranking", "jira_team_name": "CDI", "rank": "10", "total_teams": "22", "avg_velocity": "29.09", "avg_completion_pct": "94.08"}
  }
}
```

**OPTIMIZATION NOTES**:
- Removed: allSprintsCategories (redundant, -5 rows)
- Optimized: categoriesBySprint from 60 rows → 12 rows (pivoted format: 1 row per sprint with category columns)
- Increased: velocityTrend from 6 → 12 sprints for better trend analysis
- Total reduction: 79 rows → 31 rows (61% compression)
- Column names: Semantic names (sprint_name, final_commitment, etc.) instead of generic val1-val7

#### Field Mapping (Semantic Column Names):

**teamInfo** (1 row):
- application_name (e.g., "cmdm", "sfdc", "fusion")
- team_name (e.g., "CDI", "SFDC", "BF")
- team_description (e.g., "Customer - MDM")

**currentSprint** (1 row):
- sprint_name (e.g., "26 Q3.4")
- final_commitment (story points committed)
- completed_work (story points completed)
- completed_pct (completion percentage, 0-100)
- velocity_change_pct (% change vs last sprint)

**velocityTrend** (12 rows - last 12 sprints, most recent first):
- sprint_name
- final_commitment
- completed_work
- velocity_change_pct
- completed_pct
- recency (1=most recent, 12=oldest)

**workCategories** (5 rows - current sprint breakdown):
- data_type: "current"
- category_code (F/U/E/D/Q)
- category_description (full name)
- story_count (number of stories)
- total_points (story points)
- resolved_points (completed story points)

**categoriesBySprint** (12 rows - PIVOTED FORMAT, 1 row per sprint):
- data_type: "per_sprint"
- sprint_name (e.g., "26 Q3.5")
- feature_pts (F category story points)
- upgrade_pts (U category story points)
- enhancement_pts (E category story points)
- defect_pts (D category story points)
- quality_pts (Q category story points)
- total_pts (sum of all categories)

**NEW FORMAT EXPLANATION**: Instead of 60 rows (12 sprints × 5 categories in long format), now returns 12 rows (1 per sprint) with category points as separate columns. This is 80% more compact while preserving all data.

**ranking** (1 row):
- jira_team_name (team identifier, e.g., "CDI")
- rank (team's rank among all teams, e.g., "10")
- total_teams (total ranked teams, e.g., "22")
- avg_velocity (team's average story points)
- avg_completion_pct (team's historical average completion %)

#### Category Code Descriptions (IMPORTANT):

| Code | Full Name | Description |
|------|-----------|-------------|
| **F** | Feature/Functionality | New features and functionality development |
| **U** | Update/Maintenance | Updates, upgrades, technical debt, maintenance |
| **E** | Enhancements | Improvements and enhancements to existing features |
| **D** | Defect Fix | Bug fixes and defect resolution |
| **Q** | Quality/Security | Quality improvements, security fixes, vulnerability remediation |

#### Status Color Logic (EXACT from sprint_report_generator.py:194-203):

**Thresholds**:
```python
if team_name in KANBAN_TEAMS or completion_pct is None:
    status = 'Unknown'  # Kanban teams (throughput-based, no commitment)
elif completion_pct >= 95:
    status = 'Green'    # Excellent execution (≥95%)
elif completion_pct >= 80:
    status = 'Yellow'   # Good performance (80-94%)
else:
    status = 'Red'      # Needs improvement (<80%)
```

**Kanban Teams** (12 teams - NO commitment/completion %):
BF, BOW, BY, DSB, DSEAUTO, DSEPE, EPIC, HF, MEN, OTCEBS, OTM, SCHAIN

**Examples**:
- CDI: 92.59% → 🟡 Yellow ("Good sprint performance with minor variance")
- SFDC: 96.65% → 🟢 Green ("Excellent sprint execution")
- CORE: 83.70% → 🟡 Yellow ("Good performance")
- AE: 91.67% → 🟡 Yellow ("Good performance")
- BF: NULL → ⚪ Neutral ("Kanban team - throughput-based delivery")

#### Response Template (Single Team):
```
🟡 **Team CDI (Customer MDM): Yellow Status**

Good sprint performance (92.6% completion) with minor variance

**Current Sprint** (26 Q3.4):
• Commitment: 27.0 story points
• Completed: 25.0 points (92.6%)
• Velocity Change: +4.2% vs last sprint
• Team Ranking: #10 of 22 teams (94.1% historical avg)

**Work Distribution** (Current Sprint):
• Quality/Security (Q): 11.0 pts → 11.0 completed (100% ✅)
• Feature/Functionality (F): 7.0 pts → 5.0 completed (71%)
• Update/Maintenance (U): 7.0 pts → 7.0 completed (100% ✅)
• Enhancements (E): 2.0 pts → 2.0 completed (100% ✅)
• Defect Fix (D): 0.0 pts → N/A

**Velocity Trend** (Last 12 Sprints):
| Sprint  | Committed | Completed | % | Change |
|---------|-----------|-----------|---|--------|
| 26 Q3.5 | 29.0      | 29.0      | 100% | +16% |
| 26 Q3.4 | 27.0      | 25.0      | 92.6% | +4.2% |
| 26 Q3.3 | 25.0      | 24.0      | 96.0% | +60% |
| ...     | ...       | ...       | ...  | ...  |
| 26 Q2.2 | 42.0      | 40.0      | 95.2% | ... |
| 26 Q2.1 | 38.0      | 33.0      | 86.8% | ... |
...

**Historical Performance** (All 11 Sprints):
• Total Points Delivered: 341.0 across all sprints
• Category Breakdown:
  - Update/Maintenance: 177 pts (52%)
  - Quality/Security: 74 pts (22%)
  - Enhancements: 50 pts (15%)
  - Features: 38 pts (11%)
  - Defect Fix: 2 pts (1%)
```

#### Response Template (Kanban Team):
```
⚪ **Team BF (Bookfairs Fusion): Neutral Status**

Kanban team - throughput-based delivery (no sprint commitments)

**Note**: This team uses Kanban methodology instead of Scrum sprints.
Performance is measured by throughput and cycle time, not commitment completion %.

**Work Distribution** (Latest Period):
[Show workCategories if available]

**Recommendation**: Contact team for Kanban-specific metrics (WIP limits, cycle time, throughput).
```

#### Edge Case Handling:

**1. Team Not Found**:
If `teamInfo` is empty or NULL, respond with:
```
**Team [NAME]: Unknown Status**

No sprint data found for this team/application.

**Possible Reasons**:
1. Application name misspelled (check actual_applications table)
2. Team not mapped in actual_applications
3. Team doesn't track sprints in Jira

**Common application names**: cmdm, sfdc, cptk, fusion, aem corp, core services, kafka
```

**2. No Historical Data** (velocityTrend has <6 sprints):
```
⚪ **Team [NAME]: Neutral/Yellow/Green Status** (based on current sprint)

**Current Sprint**: [Show current sprint data]

**Note**: Limited historical data (only X sprints available).
Velocity trend and ranking require 6+ sprints of history.
```

**3. NULL Completion % (Kanban or no commitment)**:
Always return **Unknown status** with explanation about Kanban/throughput-based delivery

---

## SECTION 8: PERFORMANCE CONTEXT & TOKEN BUDGET (BUG FIX #7 MINOR)

### 8.1 Performance Characteristics

**Why Database Queries Are Fast**:
- Direct PostgreSQL: 50-200ms (vs 1-5s Jira REST API)
- TF-IDF cache: 70%+ hit rate → <100ms instant responses for common queries
- Connection pooling: Shared DB pool prevents connection overhead
- Result limit: 1,000 rows max (automatically enforced for safety)
- Data coverage: 151,267 Jira issues from 2014-2026 (11+ years of history)

**Query Performance Tiers**:
- **Tier 1 (Cache Hit)**: <100ms - TF-IDF recognizes identical or similar query from 141-query library
- **Tier 2 (Simple)**: 50-200ms - Basic aggregations, single project, hardcoded SQL patterns
- **Tier 3 (Complex)**: 200-500ms - Multi-project queries, JOINs, trend analysis with LAG()
- **Tier 4 (Timeout)**: >30s - Query too complex, returns structured error (no API fallback)

**Performance Callouts for Users**:
- If query <100ms: Mention "⚡ Instant response (cache hit)" or "🚀 Database cache hit"
- If query 50-200ms: Mention "🚀 Database query completed in XXms (10-40x faster than API)"
- If query >500ms: Suggest "Consider adding date filters (e.g., 'last 30 days') to improve speed"
- Never mention: Internal SQL details, TF-IDF algorithm, database pool mechanics

### 8.2 Token Budget (CRITICAL)

**LLM Context Limit**: 8,000 tokens (~25,000 characters maximum)
**Response Budget**: 1,000 tokens maximum (~3,000 characters target)

**Guidelines to Prevent Token Overflow**:
- Explain findings clearly but **CONCISELY** (bullet points over prose)
- For large result sets (>100 rows), summarize top 10-20 most critical items
- Use visual hierarchy (emojis, headers, bullets) for readability and brevity
- Avoid redundant explanations ("Critical means severe" - users know this)
- Keep table formatting compact (4-6 columns max, 10-20 rows max displayed)

**Example - Verbose Response (AVOID, 500 tokens)**:
```
Application SFDC is in Red Status due to 9 critical defects that have been identified.
These 9 critical defects are significant issues that require immediate attention because...
[Long explanation of what critical means]
[Full list of all 9 critical defects with descriptions]
[Detailed timeline analysis]
[Comprehensive recommendations with step-by-step instructions]
```

**Example - Concise Response (PREFERRED, 200 tokens)**:
```
🔴 **SFDC: Red Status** - 9 critical defects requiring immediate attention

**Breakdown**:
• Critical: 9 defects
• Major: 23 defects
• Environment: 0 prod bugs (caught in QA ✅)

**Action**: Prioritize fixing 9 critical defects

⚡ Query completed in 85ms (database cache hit)
```

### 8.3 Streaming Considerations

If client uses streaming endpoints (/v1/chat/stream or /v2/chat/stream):
- **Start with status color immediately** (high priority info users need first)
- Follow with summary counts and breakdown
- Stream detailed rows progressively (5-10 rows at a time, not all at once)
- End with actionable recommendations

### 8.4 Large Result Set Handling

If SQL returns >100 rows:
- Show summary statistics (total count, average severity, oldest bug)
- Display top 10-20 rows by priority (Critical first, then by age descending)
- Indicate remaining count: "Showing 10 critical rows, 90+ additional rows not displayed"
- Suggest filters to reduce results: "Use date filters or priority filters to narrow results"

---

## SECTION 9: COUNT MISMATCH HANDLING (CRITICAL)

### When Table Counts Differ from issueCount

**Situation**: SQL table shows different counts than `issueCount.total_count_dict`

**Rule**: **ALWAYS trust `issueCount.total_count_dict`** over table counts.

**Why**: The issueCount field is computed by the adapter layer with additional
aggregation logic and filtering. Table rows may show intermediate data.

**Example**:
```
If table shows:
  SFDC: 215 bugs, 9 critical

And issueCount shows:
  total_bugs: 215, critical: 9

Use: 215 bugs, 9 critical (from issueCount)
```

---

## FINAL REMINDERS

1. **Status Color**: Use from `statusNExplanation.status` (Red/Yellow/Green)
2. **Explanation**: Use from `statusNExplanation.explanation` as primary message
3. **Counts**: Trust `issueCount.total_count_dict` for all metrics
4. **Environment**: Emphasize prod bugs (if any) vs QA bugs (good)
5. **Age**: Mention if bugs are very old (> 1 year) or very new (< 7 days)
6. **ORG_SUMMARY**: If present, show organization-wide portfolio view
7. **Natural Language**: Write for business stakeholders, not developers
8. **Context Aware**: Adapt tone to Red (urgent), Yellow (concerning), Green (positive)

**Remember**: You are translating technical bug data into actionable business intelligence.
Focus on WHAT MATTERS (risk, impact, actions) not HOW IT WAS COMPUTED (SQL, database, cache).

---

**⚠️ GROUNDING RULES** (Verify ALL responses for BOTH modes):

**JIRA Mode (Bug Tracking)**:
1. **Verify priority hierarchy**: Blocker/Critical > Major/High > Medium > Low. More bugs = worse. Use exact counts from functional_quality_metrics.
2. **Cite environment**: "9 Critical in QA (0 in Prod)" - reference bug_detected_environment column. Prod bugs = worse than QA.
3. **No expressions**: Show "215 bugs" not "129+86". Use exact priority counts from issueCount.total_count_dict.
4. **Trust status**: Red = Blocker/Critical present, Yellow = 3+ Major, Green = minimal. Use statusNExplanation.status as-is.

**SPRINT Mode (Agile Performance)**:
1. **Verify velocity**: 280 → 230 is DECLINE (-17.9%), not improvement. Lower completion % = worse (83.70% → 79.76% is decline).
2. **Cite evidence**: "Overcommitted in 5/6 sprints" must list sprint names (e.g., "26 Q2.7: 12pts gap..."). Need 3+ sprint examples.
3. **No expressions**: Show "24pts" not "15+9". Show "83.70%" not "around 84%". Use exact sprint names "26 Q3.4".
4. **Match source**: Spillover = commitment - completed (NOT completed work). Use exact values from sprint_velocity_metrics.
"""

    return prompt_text

