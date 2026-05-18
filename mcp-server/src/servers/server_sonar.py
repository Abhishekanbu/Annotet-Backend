"""
SonarQube MCP Server

Provides natural language access to code quality metrics via SQL Agent.
"""

import os
import asyncio
import logging
from typing import Any, List, Dict

from dotenv import load_dotenv

logging.basicConfig(level=logging.INFO, format="%(asctime)s - %(levelname)s - %(message)s")
logger = logging.getLogger(__name__)
from mcp.server.auth.provider import AccessToken, TokenVerifier
from mcp.server.auth.settings import AuthSettings
from fastmcp import FastMCP
from pydantic import ValidationError
from api.sonar_api import SonarClient
from api.schema import SonarDataInput, SonarDataRatingInput, ServerResponseModel, PromptResponseInput, SonarVulnerabilityDataInput, SonarNaturalLanguageInput
from servers.input_validaton import pydantic_error_handling
from settings import app_settings
from helper_methods import resolve_sonarqube_project_mapping, check_for_project_name_mapping

# Import query type detection for aggregate/comparison queries
from api.query_type_detector import is_aggregate_query

# =============================================================================
# FEATURE FLAG: SQL Agent Only Mode
# =============================================================================
# When True: Only the SQL Agent tool (query_sonarqube_natural_language) is enabled
# When False: Both SQL Agent and legacy API tools are enabled (backward compatible)
#
# Environment variable: SONAR_USE_SQL_AGENT_ONLY (default: "true")
#
# MIGRATION NOTES:
# - Cards/Reports should call SQL Agent 3 times with modes: issues, vulnerabilities, ratings
# - LLM queries use single SQL Agent call with mode based on user question keywords
# - See CLAUDE.md for detailed migration guide
# =============================================================================
SONAR_USE_SQL_AGENT_ONLY = os.environ.get("SONAR_USE_SQL_AGENT_ONLY", "true").lower() in ("true", "1", "yes")

if SONAR_USE_SQL_AGENT_ONLY:
    logger.debug("SonarQube: SQL Agent ONLY mode enabled (3 API tools disabled)")
else:
    logger.info("⚠️ SonarQube: Backward compatible mode (both SQL Agent and API tools enabled)")


class SimpleTokenVerifier(TokenVerifier):
    """Simple token verifier for demonstration."""

    async def verify_token(self, token: str) -> AccessToken | None:
        pass  # This is where you would implement actual token validation


# Create FastMCP instance as a Resource Server
mcp_sonar = FastMCP("SonarQube Server")  ## port parameter here


# =============================================================================
# LEGACY API TOOLS (Conditionally Registered)
# =============================================================================
# These 3 tools are DISABLED by default when SONAR_USE_SQL_AGENT_ONLY=true
# They are kept for backward compatibility during migration period.
# =============================================================================

# Define legacy tool functions (always defined, but only registered if flag is False)
async def _get_code_issues_for_projects_impl(input_data: SonarDataInput) -> Dict:
    """Legacy API tool: Get bugs and code smells for a project."""
    # Validate Input
    try:
        SonarDataInput.model_validate(input_data)
    except ValidationError as e:
        error_details = pydantic_error_handling(e, input_data.model_dump())
        return ServerResponseModel(
            status="error",
            data=error_details,
            required_schema=SonarDataInput.model_json_schema()
        )
    except Exception as err:
        return ServerResponseModel(
            status="error",
            data=str(err),
            required_schema=SonarDataInput.model_json_schema()
        )

    sonar_client = SonarClient(api_key=app_settings.sonarqube_api.get_secret_value(), api_key_sfcc=app_settings.sonarqube_sfcc_api.get_secret_value())

    try:
        resp = await sonar_client.get_vulnerability(data=input_data)
    except Exception as e:
        logger.error(f"SonarQube code issues tool execution failed: {e}", exc_info=True)
        return ServerResponseModel(
            status="error",
            data={"error": str(e)},
            relevant_prompt="sonar_prompt_code_issues"
        )

    return ServerResponseModel(
        status=resp.status,
        data=resp.model_dump(),
        relevant_prompt="sonar_prompt_code_issues"
    ).model_dump()


async def _get_code_vulnerabilities_for_projects_impl(input_data: SonarVulnerabilityDataInput) -> Dict:
    """Legacy API tool: Get security vulnerabilities for a project."""
    # Validate Input
    try:
        SonarVulnerabilityDataInput.model_validate(input_data)
    except ValidationError as e:
        error_details = pydantic_error_handling(e, input_data.model_dump())
        return ServerResponseModel(
            status="error",
            data=error_details,
            required_schema=SonarVulnerabilityDataInput.model_json_schema()
        )
    except Exception as err:
        return ServerResponseModel(
            status="error",
            data=str(err),
            required_schema=SonarVulnerabilityDataInput.model_json_schema()
        )

    sonar_client = SonarClient(api_key=app_settings.sonarqube_api.get_secret_value(), api_key_sfcc=app_settings.sonarqube_sfcc_api.get_secret_value())

    try:
        resp = await sonar_client.get_vulnerability(data=input_data)
    except Exception as e:
        logger.error(f"SonarQube vulnerabilities tool execution failed: {e}", exc_info=True)
        return ServerResponseModel(
            status="error",
            data={"error": str(e)},
            relevant_prompt="sonar_prompt_code_issues"
        )

    return ServerResponseModel(
        status=resp.status,
        data=resp.model_dump(),
        relevant_prompt="sonar_prompt_code_issues"
    ).model_dump()


async def _get_metric_rating_for_projects_impl(input_data: SonarDataRatingInput) -> Dict:
    """Legacy API tool: Get metric ratings for a project."""
    # Validate Input
    try:
        SonarDataRatingInput.model_validate(input_data)
    except ValidationError as e:
        error_details = pydantic_error_handling(e, input_data.model_dump())
        return ServerResponseModel(
            status="error",
            data=error_details,
            required_schema=SonarDataRatingInput.model_json_schema()
        )
    except Exception as err:
        return ServerResponseModel(
            status="error",
            data=str(err),
            required_schema=SonarDataRatingInput.model_json_schema()
        )

    sonar_client = SonarClient(api_key=app_settings.sonarqube_api.get_secret_value(), api_key_sfcc=app_settings.sonarqube_sfcc_api.get_secret_value())

    try:
        resp = await sonar_client.get_metric_ratings(data=input_data)
    except Exception as e:
        logger.error(f"SonarQube metrics rating tool execution failed: {e}", exc_info=True)
        return ServerResponseModel(
            status="error",
            data={"error": str(e)},
            relevant_prompt="sonar_prompt_code_metric_ratings"
        )

    return ServerResponseModel(
        status=resp.status,
        data=resp.model_dump(),
        relevant_prompt="sonar_prompt_code_metric_ratings"
    ).model_dump()


# =============================================================================
# CONDITIONAL REGISTRATION OF LEGACY API TOOLS
# =============================================================================
# Only register the 3 legacy API tools if SONAR_USE_SQL_AGENT_ONLY is False
# This allows gradual migration while maintaining backward compatibility
# =============================================================================
if not SONAR_USE_SQL_AGENT_ONLY:
    # Register legacy tools with their decorators
    get_code_issues_for_projects = mcp_sonar.tool(
        description="[LEGACY] Sonar tool to get 'bug', 'code_smell' for a specific code project. Can breakdown based on severity 'info', 'minor', 'major', 'critical', 'blocker'. Directly maps to 'Code Reliability' and 'Code Quality'. NOTE: Use query_sonarqube_natural_language with mode='issues' instead.",
        tags={'sonarqube', 'bug', 'code_smell', 'legacy'}
    )(_get_code_issues_for_projects_impl)

    get_code_vulnerabilities_for_projects = mcp_sonar.tool(
        description="[LEGACY] Sonar tool to get security 'vulnerability' for a specific code project. Can breakdown based on severity 'info', 'minor', 'major', 'critical', 'blocker'. Directly maps to 'Code Security Vulnerabilities'. NOTE: Use query_sonarqube_natural_language with mode='vulnerabilities' instead.",
        tags={'sonarqube', 'vulnerability', 'security', 'legacy'}
    )(_get_code_vulnerabilities_for_projects_impl)

    get_metric_rating_for_projects = mcp_sonar.tool(
        description="[LEGACY] Sonar tool to get a metric rating for reliability_rating, security_rating, code_smells, coverage, duplicated_lines_density, maintainability_rating/maintainability_posture. NOTE: Use query_sonarqube_natural_language with mode='ratings' instead.",
        tags={'sonarqube', 'reliability_rating', 'security_rating', 'code_smells', 'coverage', 'duplicated_lines_density', 'maintainability_rating/maintainability_posture', 'legacy'}
    )(_get_metric_rating_for_projects_impl)

    logger.info("📋 Registered 3 legacy API tools (get_code_issues_for_projects, get_code_vulnerabilities_for_projects, get_metric_rating_for_projects)")
else:
    logger.debug("Legacy API tools NOT registered (SQL Agent only mode)")


# =============================================================================
# PROMPTS - CONDITIONAL REGISTRATION
# =============================================================================
# SQL Agent prompt is always registered (for active SQL Agent tool).
# Legacy prompts are only registered when SONAR_USE_SQL_AGENT_ONLY=false.
# This ensures consistency between tools and prompts.

# -----------------------------------------------------------------------------
# LEGACY PROMPTS (Only register if backward compatible mode enabled)
# -----------------------------------------------------------------------------
if not SONAR_USE_SQL_AGENT_ONLY:
    @mcp_sonar.prompt(
            description="[LEGACY] SonarQube Prompt to explain the code issues and bugs status based on issues and vulnerabilities. The prompt will explain the status of the application and explain how to format the response. NOTE: Use prompt_sql_agent_results for SQL Agent queries instead.",
            tags={'sonarqube', 'code reliability status', 'code issues explanation', 'legacy'}
    )
    async def prompt_code_issues(promptinput: PromptResponseInput = None) -> str:

        prompt_text = """
        The code reliability status is determined by the severity of issues identified in SonarQube:

        · Red Status: Indicates the presence of critical or blocker issues. These are significant problems that require immediate attention.
        · Yellow Status: Indicates the presence of major issues, with no critical or blocker issues. Major issues should be addressed to maintain code quality.
        · Green Status: Indicates no blocker, critical, or major issues found. This signifies a healthy and reliable codebase.

        #### Format to Follow:
        Application <Application Name>: <Status> – <Count and Severity of Issues>

        Explanation: <Detailed explanation of the status, including number and severity of issues.>

        """

        return prompt_text

    @mcp_sonar.prompt(
            description="[LEGACY] SonarQube Prompt to explain the code metric ratings based on metrics: reliability_rating, security_rating, code_smells, coverage, duplicated_lines_density, maintainability_rating/maintainability_posture. The prompt will explain the status of the application and explain how to format the response. NOTE: Use prompt_sql_agent_results for SQL Agent queries instead.",
            tags={'sonarqube', 'reliability_rating', 'security_rating', 'code_smells', 'coverage', 'duplicated_lines_density', 'maintainability_rating/maintainability_posture', 'legacy'}
    )
    async def prompt_code_metric_ratings(promptinput: PromptResponseInput = None) -> str:

        prompt_text = """
        ### reliability_rating:
        Rating related to reliability. The rating grid is as follows:
        A = 0 bug, B = at least one minor bug, C = at least one major bug, D = at least one critical bug, E = at least one blocker bug

        ### security_rating:
        Rating related to security. The rating grid is as follows:
        A = 0 vulnerability, B = at least one minor vulnerability, C = at least one major vulnerability, D = at least one critical vulnerability, E = at least one blocker vulnerability

        ### code_smells:
        The total number of issues impacting the maintainability (maintainability issues).

        ### coverage:
        The unit test code coverage status is determined by the percentage of code covered by unit tests:
        · Red Status: Indicates less than 0.5 code coverage. This is a critical state, suggesting a significant lack of testing and high risk for defects.
        · Yellow Status: Indicates less than 0.8 code coverage but 0.5 or more. This is a warning state, meaning there's room for improvement to reduce risks and ensure code quality.
        · Green Status: Indicates 0.8 or greater code coverage. This is an ideal state, showing robust testing and a lower likelihood of undetected bugs.

        ### maintainability_rating/maintainability_posture:
        The default Maintainability rating grid is:
        A=0-0.05, B=0.06-0.1, C=0.11-0.20, D=0.21-0.5, E=0.51-1

        · Red Status: Indicates a Grade of D or E. This signifies a codebase that is difficult and costly to maintain, posing a high risk for future development and stability.
        · Yellow Status: Indicates a Grade of B or C. This suggests that while the codebase is somewhat maintainable, there are significant areas for improvement to reduce technical debt and enhance long-term health.
        · Green Status: Indicates a Grade of A. This is the ideal state, meaning the codebase is well-structured, easy to understand, and cost-effective to modify and extend.

        For any of the "_rating" metrics Base your status on the majority of the applications that will be provided in rating_distributions. If its a tie, pick the worst rating.

        #### Format to Follow:
        Application <Application Name>: <Status> – <Reliability Rating and Security Rating Value for majority of Applications>

        Explanation: <Detailed explanation of the status, including number and ratings and other metrics.>

        """

        return prompt_text

    logger.info("📋 Registered 2 legacy prompts (prompt_code_issues, prompt_code_metric_ratings)")
else:
    logger.debug("Legacy prompts NOT registered (SQL Agent only mode)")


# =============================================================================
# SQL AGENT TOOL - Natural Language Query (NEW)
# =============================================================================

@mcp_sonar.tool(
    description=(
        "SONARQUBE is the PRIMARY SOURCE for all code quality and static analysis metrics.\n"
        "Analyzes every codebase for bugs, vulnerabilities, code smells, and technical debt.\n"
        "Data: bugs, code smells, vulnerabilities (in YOUR code, not dependencies), ratings (A-E), coverage, duplication, NCLOC, SQALE index.\n"
        "\n"
        "WHEN TO USE (MANDATORY)\n"
        "\n"
        "| Category | Example Questions |\n"
        "|----------|-------------------|\n"
        "| Code quality / Bugs | 'What is the code quality of [app]?' · 'How many bugs does [app] have?' · 'Technical debt of [app]?' |\n"
        "| Ratings / Grades | 'What is the reliability rating for [app]?' · 'Show security grade for [app]' · 'Is [app] rated A or B?' |\n"
        "| Test coverage | 'What is the test coverage for [app]?' · 'Which projects have low coverage?' |\n"
        "| Code duplication | 'How much duplicated code in [app]?' · 'Which projects have high duplication?' |\n"
        "| Comparisons | 'Compare [app1] vs [app2] code quality' · 'Which is better: [app1] or [app2]?' |\n"
        "| Ranking / Aggregation | 'Top 10 projects with most bugs' · 'Projects with coverage below 50%' · 'Worst ratings?' |\n"
        "\n"
        "DO NOT USE FOR:\n"
        "- Dependency vulnerabilities (use Snyk) · Performance/latency (use Datadog) · Runtime monitoring (use Datadog)\n"
        "\n"
        "⚠️ CRITICAL: CALL THIS TOOL ONCE PER QUESTION - NEVER TWICE\n"
        "\n"
        "MODE SELECTION - KEYWORD → MODE → TOOL CALL\n"
        "\n"
        "| User Question Contains | Mode | Example Tool Call |\n"
        "|------------------------|------|-------------------|\n"
        "| 'code quality', 'all metrics', 'compare' | default | query_sonarqube_natural_language(query='compare CPTK vs CMDM quality', mode='default', project_id='CPTK; CMDM') |\n"
        "| 'bugs', 'code smells', 'technical debt' | issues | query_sonarqube_natural_language(query='bugs in CPTK', mode='issues', project_id='CPTK') |\n"
        "| 'rating', 'coverage', 'duplication' | ratings | query_sonarqube_natural_language(query='ratings for CPTK; eWallet; SFDC', mode='ratings', project_id='CPTK; eWallet; SFDC') |\n"
        "| 'vulnerabilities', 'critical issues' | vulnerabilities | query_sonarqube_natural_language(query='vulns in CPTK', mode='vulnerabilities', project_id='CPTK') |\n"
        "\n"
        "MODE DATA RETURNED\n"
        "\n"
        "| Mode | Columns |\n"
        "|------|---------|\n"
        "| default (10 cols) | bugs, code_smells, 3 ratings, coverage, duplication, ncloc, sqale_index (NO vulnerability data) |\n"
        "| issues (7 cols) | bugs, code_smells, ncloc, reliability_rating, sqale_rating, sqale_index, bugs_per_1k_loc |\n"
        "| ratings (10 cols) | 3 ratings, coverage, lines_to_cover, uncovered_lines, duplication, ncloc, sqale_index |\n"
        "| vulnerabilities (12 cols) | severity counts (critical/high/medium/low), security_rating, bugs, ncloc, sqale_index |\n"
        "\n"
        "KEY RULES (MANDATORY)\n"
        "\n"
        "1. ANY question about CODE QUALITY, BUGS, or RATINGS must use this tool\n"
        "2. Keywords: bugs, code smells, coverage, rating, maintainability, reliability, security rating\n"
        "3. For MULTIPLE projects: Use semicolon (;) separator — project_id='CPTK; CMDM; SFDC'\n"
        "4. Returns REAL DATA from SonarQube analysis. Rating thresholds: A (0 bugs/vulns), B (1+ minor), C (1+ major), D (1+ critical), E (1+ blocker). Coverage: higher=better\n"
        "5. 'code quality' or general → mode='default'. For security data → mode='vulnerabilities'\n"
        "\n"
        "CRITICAL FORMAT: ALWAYS use semicolon (;) to separate multiple project names!\n"
        "Example: 'CPTK; CMDM; MyDemo' NOT 'CPTK, CMDM' or 'CPTK vs CMDM'\n"
    ),
    tags={"sonarqube", "code-quality", "sql-agent", "natural-language", "intelligent-query"},
)
async def query_sonarqube_natural_language(input_data: SonarNaturalLanguageInput) -> Dict:
    """Execute natural language SonarQube query using intelligent SQL Agent."""

    # Validate Input
    try:
        SonarNaturalLanguageInput.model_validate(input_data)
    except ValidationError as e:
        error_details = pydantic_error_handling(e, input_data.model_dump())
        return ServerResponseModel(
            status="error",
            data=error_details,
            required_schema=SonarNaturalLanguageInput.model_json_schema()
        ).model_dump()
    except Exception as err:
        return ServerResponseModel(
            status="error",
            data=str(err),
            required_schema=SonarNaturalLanguageInput.model_json_schema()
        ).model_dump()

    # Import SQL agent components (lazy import to avoid circular dependencies)
    try:
        from api.agent_singletons import get_sonar_adapter
        from configs.sonar_config import extract_sonar_project_keys
    except ImportError as e:
        logger.error(f"Failed to import SQL Agent components: {e}")
        return ServerResponseModel(
            status="error",
            data={"error": f"SQL Agent not available: {str(e)}"},
            relevant_prompt="sonar_prompt_sql_agent_results"
        ).model_dump()

    # ==========================================================================
    # SMART PROJECT RESOLUTION (Following Snyk pattern)
    # Priority: 1. Two-project comparison, 2. Multi-project semicolon, 3. Single project, 4. Aggregate
    # ==========================================================================

    project_mapping = None
    user_project_name = input_data.project_id
    user_query = input_data.query

    # -------------------------------------------------------------------------
    # Step 1: Handle project resolution (single or multi-project via semicolon)
    # -------------------------------------------------------------------------
    # SIMPLE RULE: If project_id contains semicolon → multi-project comparison
    project_mapping = None

    if user_project_name:
        # Split by semicolon for multi-project queries like "CPTK; CMDM; SFDC"
        project_names_list = [p.strip() for p in user_project_name.split(";") if p.strip()]
        merged_project_keys = []  # For backward compatibility
        resolved_projects = []
        project_configs = []  # ✅ NEW: Store per-project configs (like Datadog)

        for project_name in project_names_list:
            try:
                mapping = check_for_project_name_mapping(project_name, 'sonarqube', score_threshold=94)
                if mapping:
                    keys = _extract_sonar_keys_from_mapping(mapping)
                    if keys:
                        # ✅ FIX: Store per-project keys BEFORE merging (copy Datadog pattern server_datadog.py:301-305)
                        project_configs.append({
                            "name": project_name.upper().replace(" ", "_"),
                            "keys": keys  # ✅ Per-project keys, not merged!
                        })

                        # Merge for backward compatibility
                        merged_project_keys.extend(keys)
                        resolved_projects.append(project_name)
                        logger.info(f"Resolved '{project_name}' to {len(keys)} SonarQube keys")
            except Exception as e:
                logger.warning(f"Project mapping failed for '{project_name}': {e}")

        if merged_project_keys:
            # Create unified mapping with all keys
            num_projects = len(resolved_projects)

            project_mapping = {
                "sonarqube": ",".join(merged_project_keys),
                "resolved_projects": resolved_projects,
                "is_comparison": num_projects >= 2,  # Multiple projects = comparison (semicolon-separated)
                "project_configs": project_configs  # ✅ FIX: Each config has different keys!
            }

            if num_projects >= 2:
                logger.info(f"✅ Multi-project comparison: {num_projects} projects → is_comparison=True, configs={[c['name'] for c in project_configs]}")

            logger.info(f"Multi-project: resolved '{user_project_name}' to {len(merged_project_keys)} total SonarQube keys")
        else:
            # No keys resolved - return helpful error
            return ServerResponseModel(
                status="error",
                data={
                    "status": "error",
                    "projectName_fromUser": user_project_name,
                    "errorMsg": f"No SonarQube data available for: {user_project_name}. Please verify the project name."
                },
                relevant_prompt="sonar_prompt_sql_agent_results"
            ).model_dump()

    # -------------------------------------------------------------------------
    # Step 3: Handle aggregate/ranking queries (no project filter needed)
    # -------------------------------------------------------------------------
    else:
        # No project_id provided - check if this is an aggregate/ranking query
        if is_aggregate_query(user_query):
            logger.info(f"Aggregate query detected - allowing without project filter: '{user_query[:50]}...'")
            project_mapping = {"sonarqube": "", "is_aggregate": True}
        else:
            # Single-project query without valid project - return helpful error
            logger.warning(f"Single-project query without project_id: '{user_query[:50]}'")
            return ServerResponseModel(
                status="error",
                data={
                    "status": "error",
                    "projectName_fromUser": None,
                    "errorMsg": "Please specify a project name for this query, or ask a ranking/aggregate question like 'top 10 projects with most bugs' or 'which projects have worst coverage'."
                },
                relevant_prompt="sonar_prompt_sql_agent_results"
            ).model_dump()

    # ==========================================================================
    # SQL AGENT EXECUTION
    # ==========================================================================

    # Get singleton adapter (thread-safe, cached after first request)
    try:
        from api.agent_singletons import get_sonar_adapter
        adapter = get_sonar_adapter()  # Cached singleton (<1ms after first request)
    except Exception as e:
        logger.error(f"Failed to get SonarQube adapter: {e}", exc_info=True)
        return ServerResponseModel(
            status="error",
            data={"error": f"SonarQube adapter initialization failed: {str(e)}"},
            relevant_prompt="sonar_prompt_sql_agent_results"
        ).model_dump()

    # Execute query through adapter using thread pool (prevents event loop blocking)
    try:
        loop = asyncio.get_event_loop()
        result = await loop.run_in_executor(
            None,  # Use default thread pool
            lambda: adapter.execute_query(
                user_query=user_query,
                project_mapping=project_mapping,
                user_project_name=user_project_name,
                mode=input_data.mode
            )
        )
    except Exception as e:
        logger.error(f"SQL Agent query execution failed: {e}", exc_info=True)
        return ServerResponseModel(
            status="error",
            data={"error": str(e)},
            relevant_prompt="sonar_prompt_sql_agent_results"
        ).model_dump()

    # Return response
    response_dict = ServerResponseModel(
        status=result.status,
        data=result.model_dump(),
        relevant_prompt="sonar_prompt_sql_agent_results"
    ).model_dump()

    # DEBUG: Log the response structure being returned to MCP client
    logger.info(f"[SQL Agent Tool] Returning response with keys: {list(response_dict.keys())}")
    logger.info(f"[SQL Agent Tool] Response.status = {response_dict.get('status')}")
    logger.info(f"[SQL Agent Tool] Response.data keys = {list(response_dict.get('data', {}).keys()) if response_dict.get('data') else 'None'}")
    logger.info(f"[SQL Agent Tool] Response.data.status = {response_dict.get('data', {}).get('status') if response_dict.get('data') else 'N/A'}")
    if response_dict.get('data'):
        logger.info(f"[SQL Agent Tool] Response.data.projectsData exists = {bool(response_dict.get('data', {}).get('projectsData'))}")

    return response_dict


def _extract_sonar_keys_from_mapping(mapping) -> List[str]:
    """
    Extract SonarQube project keys from a ProjectNameMapping object.

    The mapping is a ProjectNameMapping Pydantic object with:
    - projectNames: str | List | None - comma-separated keys or list of keys
    - matchedProjectName: str - the canonical project name
    - serviceNotConfigured: bool - True if SonarQube not configured for this project

    Returns list of individual project keys.
    """
    keys = []
    if not mapping:
        return keys

    # Handle ProjectNameMapping Pydantic object
    if hasattr(mapping, 'projectNames'):
        # Check if service is configured
        if getattr(mapping, 'serviceNotConfigured', False):
            logger.warning(f"SonarQube not configured for project: {getattr(mapping, 'matchedProjectName', 'unknown')}")
            return keys

        project_names = mapping.projectNames
        if project_names:
            # Handle both string (comma-separated) and list formats
            if isinstance(project_names, str):
                for key in project_names.split(','):
                    key_clean = key.strip()
                    if key_clean and key_clean.lower() not in ('null', 'none', ''):
                        keys.append(key_clean)
            elif isinstance(project_names, list):
                for key in project_names:
                    key_clean = str(key).strip()
                    if key_clean and key_clean.lower() not in ('null', 'none', ''):
                        keys.append(key_clean)
        return keys

    # Fallback: Handle dictionary format (legacy)
    if isinstance(mapping, dict):
        for project_name, mappings in mapping.items():
            if isinstance(mappings, dict):
                sonar_keys = mappings.get('sonarqube')
                if sonar_keys:
                    for key in str(sonar_keys).split(','):
                        key_clean = key.strip()
                        if key_clean and key_clean.lower() not in ('null', 'none', ''):
                            keys.append(key_clean)

    return keys


@mcp_sonar.prompt(
    description=(
        "SonarQube SQL Agent Results Prompt - Interprets code quality metrics from database queries.\n"
        "Use this prompt to explain SQL Agent results including ratings (A-E), coverage percentages,\n"
        "bug counts, code smells, and overall code quality status."
    ),
    tags={"sonarqube", "sql-agent", "code-quality", "ratings"}
)
async def prompt_sql_agent_results(promptinput: PromptResponseInput = None) -> str:
    """Prompt for interpreting SonarQube SQL Agent results."""

    prompt_text = """
## CRITICAL RULES FOR INTERPRETING SONARQUBE SQL AGENT RESULTS

### RULE 1: USE PRE-BUILT EXPLANATION
The `statusNExplanation` field contains a PRE-BUILT explanation with:
- **status**: "Red", "Yellow", or "Green"
- **explanation**: Human-readable summary
- **metric_name**: Which metric this applies to
- **grade**: Letter grade (A-E) if applicable

**YOU MUST USE THIS EXPLANATION AS-IS.** Do not recompute or modify the status color or explanation.
Simply present it in a user-friendly format.

### RULE 2: NEVER EXPOSE TECHNICAL INTERNALS
Never mention to the user:
- SQL queries, database tables, or PostgreSQL operations
- TF-IDF caching, similarity scores, or example matching
- Internal processing steps, cache hits, or query paths
- The code_quality_metrics table or source filtering

Present results as if retrieved directly from SonarQube analysis.

### RULE 2.5: 📐 DATA ARCHITECTURE — Understanding SonarQube Data

#### What Does SonarQube Analyze?
SonarQube performs **STATIC ANALYSIS of YOUR SOURCE CODE** — not runtime, not dependencies.
- Analyzes code files for patterns indicating bugs, vulnerabilities, or code smells
- Computes metrics like coverage, duplication, maintainability WITHOUT running the code
- Does NOT analyze third-party packages — that is Snyk's job
- Does NOT measure runtime performance — that is Datadog's job

#### The code_quality_metrics Table (EAV Model)
Uses Entity-Attribute-Value storage — one row per metric per project:
- **Entity** = app_identifier (project)
- **Attribute** = metric_type (one of 14 types: bugs, coverage, reliability_rating, etc.)
- **Value** = metric_value (numeric, meaning depends on metric_type)
- A project with 14 metrics = 14 rows in the table
- Queries use PIVOT: `MAX(CASE WHEN metric_type = 'bugs' THEN metric_value END) AS bugs`

#### app_identifier Format
- Format: `instance:{instanceUUID}:project:{projectKey}`
- Example: `instance:abc123:project:com.demo.bookfairs-cptk`
- Queries use suffix matching: `LIKE '%:project:{key}' ESCAPE '!'`
- Multiple snapshots may exist per project — use `ROW_NUMBER()` for latest

#### Multi-Service Projects
- Some projects have multiple services (e.g., CMDM = 14 services)
- Each service has its own app_identifier and independent metrics
- **Aggregation rules**:
  - Counts (bugs, code_smells, vulnerabilities): SUM across services
  - Rates (coverage, duplication_pct): Weighted average by ncloc (lines of code)
  - Ratings (reliability, security, maintainability): WORST rating across services

#### Rating Scale (A-E)
- Stored as numeric: 1.0 = A, 2.0 = B, 3.0 = C, 4.0 = D, 5.0 = E
- **A** (1.0): Excellent — no significant issues
- **B** (2.0): Good — minor issues only
- **C** (3.0): Acceptable — moderate issues present
- **D** (4.0): Poor — significant issues need attention
- **E** (5.0): Critical — immediate action required

#### Sparse Data Warning
- `vulnerabilities` metric: Only ~110 rows (most projects show 0)
- `security_rating`: Nearly all projects rated A (1.0) — limited differentiation
- `sqale_index`: Only ~110 rows — not all projects have debt calculations
- When data is sparse, say "limited data available" rather than "no issues found"

### RULE 3: RATING SCALE INTERPRETATION
SonarQube uses numeric ratings (1-5) that map to letter grades (A-E):
- 1 = A (Excellent) - No bugs/vulnerabilities, minimal technical debt
- 2 = B (Good) - Minor issues present
- 3 = C (Acceptable) - Some issues need attention
- 4 = D (Poor) - Significant issues requiring action
- 5 = E (Critical) - Critical issues requiring immediate attention

When displaying ratings, ALWAYS show the letter grade (A-E), NOT the numeric value.

### RULE 4: STATUS COLOR DETERMINATION (Unified across all modes)

**Priority 1: Severity-based (when CRITICAL/HIGH data available from code_vulnerabilities)**
- **🔴 Red**: ANY critical issues present (count > 0)
- **🟡 Yellow**: ANY high issues present (no critical)
- **🟢 Green**: Only medium/low issues (no critical or high)

**Priority 2: Rating-based fallback (when only A-E ratings available)**
- **🔴 Red**: Grade D or E (reliability_rating >= 4)
- **🟡 Yellow**: Grade C (reliability_rating = 3)
- **🟢 Green**: Grade A or B (reliability_rating <= 2)

**Priority 3: Bug count fallback (when no severity or rating data)**
- **🔴 Red**: More than 10 bugs
- **🟡 Yellow**: 1-10 bugs
- **🟢 Green**: Zero bugs

**For Code Coverage:**
- **🟢 Green**: >= 85% coverage - Good test coverage
- **🟡 Yellow**: 50% - 84.9% coverage - Needs improvement
- **🔴 Red**: < 50% coverage - Critical, insufficient testing

**For Duplicated Lines:**
- **🟢 Green**: <= 3% duplication - Acceptable
- **🟡 Yellow**: 3% - 5% duplication - Needs attention
- **🔴 Red**: > 5% duplication - High, refactoring recommended

### RULE 5: COLUMN INTERPRETATION GUIDE

| Column | Meaning | How to Display |
|--------|---------|----------------|
| `bugs` | Total bug count | "X bugs" |
| `code_smells` | Maintainability issues | "X code smells" |
| `vulnerabilities` | Security vulnerabilities in code | "X vulnerabilities" |
| `reliability_rating` | Bug-based rating (1-5) | Convert to grade: 1→A, 2→B, 3→C, 4→D, 5→E |
| `security_rating` | Vulnerability-based rating (1-5) | Convert to grade: A-E |
| `maintainability_rating` | Technical debt rating (1-5) | Convert to grade: A-E |
| `coverage` | Test coverage % (0-100) | "X.X%" |
| `duplicated_lines_density` | Code duplication % (0-100) | "X.X%" |
| `ncloc` | Lines of code | "X,XXX lines" |
| `sqale_index` | Technical debt (minutes) | Convert: /60 for hours, /480 for days |
| `lines_to_cover` | Lines that can be covered | "X lines" |
| `uncovered_lines` | Lines not covered by tests | "X lines uncovered" |

### RULE 6: RESPONSE FORMAT

**1. Start with status emoji and project name:**
```
**🟡 [Project Name] Code Quality: Yellow**
```

**2. Provide 1-2 sentence summary using the PRE-BUILT explanation from statusNExplanation:**
```
The codebase has good security (A rating) but reliability needs attention with B rating due to 54 bugs.
```

**3. Present key metrics in a table:**
```
| Metric | Value | Status |
|--------|-------|--------|
| Reliability Rating | B | 🟡 |
| Security Rating | A | 🟢 |
| Coverage | 78.5% | 🟡 |
| Bugs | 54 | 🟡 |
| Code Smells | 1,776 | 🟡 |
```

**4. Add recommendations ONLY if status is Yellow or Red:**
```
**Recommendations:**
- Focus on reducing bug count to improve reliability rating to A
- Increase test coverage from 78.5% to reach 85% target
```

### RULE 7: MULTI-PROJECT RESULTS
When results contain multiple projects (multiple app_identifier values):
- Present each project's status separately
- Use a comparison table if requested
- Highlight the worst-performing project
- Identify common issues across projects

### Example Responses

**Example 1 - Single Project (Green):**
```
**🟢 CPTK Code Quality: Green**

The codebase is in excellent health with all metrics at optimal levels.

| Metric | Value | Status |
|--------|-------|--------|
| Reliability Rating | A | 🟢 |
| Security Rating | A | 🟢 |
| Maintainability | A | 🟢 |
| Coverage | 89.2% | 🟢 |
| Bugs | 0 | 🟢 |

No issues found. The codebase maintains high quality standards.
```

**Example 2 - Single Project (Yellow):**
```
**🟡 CMDM Code Quality: Yellow**

The codebase has acceptable quality but needs improvement in reliability (B rating with 23 bugs) and test coverage (72%).

| Metric | Value | Status |
|--------|-------|--------|
| Reliability Rating | B | 🟡 |
| Security Rating | A | 🟢 |
| Maintainability | B | 🟡 |
| Coverage | 72.0% | 🟡 |
| Bugs | 23 | 🟡 |
| Code Smells | 456 | 🟡 |

**Recommendations:**
- Address the 23 bugs to improve reliability rating
- Increase test coverage to 85% target (currently 72%)
- Review and reduce code smells to improve maintainability
```

**Example 3 - Single Project (Red):**
```
**🔴 [Project] Code Quality: Red**

Critical issues detected. The codebase has D rating in reliability with 156 bugs requiring immediate attention.

| Metric | Value | Status |
|--------|-------|--------|
| Reliability Rating | D | 🔴 |
| Security Rating | C | 🟡 |
| Coverage | 42.5% | 🔴 |
| Bugs | 156 | 🔴 |

**⚠️ Immediate Action Required:**
- Prioritize fixing critical and blocker bugs
- Coverage is critically low (42.5%) - implement unit tests
- Security rating needs review - check for vulnerabilities
```

### RULE 8: AVAILABLE DATABASE COLUMNS (code_quality_metrics table)

The following columns are available from PostgreSQL queries:

| Column | Type | Meaning | How to Display |
|--------|------|---------|----------------|
| **app_identifier** | VARCHAR | Project ID (format: instance:{uuid}:project:{key}) | Do NOT show - use reverse mapping to friendly name |
| **metric_value** | DOUBLE PRECISION | Numeric value for all metrics | Display depends on metric_type |

**14 Metric Types** (stored in metric_type column):

1. **bugs** (0-230) - Total bug count → Display as "X bugs"
2. **code_smells** (0-5,094) - Maintainability issues → Display as "X code smells"
3. **vulnerabilities** (ALL zero ⚠️) - Security vulnerabilities → ⚠️ NOT RELIABLE - explain sparse data
4. **reliability_rating** (1-5) - Bug-based grade → Convert: 1=A, 2=B, 3=C, 4=D, 5=E
5. **security_rating** (ALL 1 ⚠️) - Vulnerability-based grade → ⚠️ NOT RELIABLE (all A)
6. **sqale_rating** (1-4) - Maintainability grade → Convert to A-E, also call "maintainability_rating"
7. **coverage** (0-99.2%) - Test coverage % → Display as "X.X%"
8. **duplicated_lines_density** (0-24.1%) - Code duplication % → Display as "X.X%"
9. **ncloc** (15-250,925) - Lines of code → Display as "X,XXX lines"
10. **sqale_index** (3,536-44,069 min) - Technical debt → Convert: /60 for hours, /480 for days
11. **lines_to_cover** (2-28,241) - Lines that can be covered → Use for context, not status
12. **uncovered_lines** (2-28,241) - Lines not covered → Calculate: coverage% = 1 - (uncovered/lines_to_cover)
13. **duplicated_lines** (0-12,167) - Duplicate line count → Use for context
14. **duplicated_blocks** (0-1,767) - Duplicate block count → Use for context

### RULE 9: MULTI-PROJECT AGGREGATION (for projects with multiple services)

When a project has MULTIPLE services (e.g., CMDM = 14 services), aggregate as follows:

**SUM Metrics** (total across all services):
- bugs, code_smells, vulnerabilities
- ncloc (total lines of code)
- sqale_index (total technical debt in minutes)
- duplicated_lines, duplicated_blocks

**WEIGHTED AVERAGE Metrics** (weighted by ncloc):
- reliability_rating, security_rating, sqale_rating/maintainability_rating
- coverage, duplicated_lines_density

**Formula**:
```
weighted_avg = SUM(metric_value * ncloc) / SUM(ncloc)
```

**Example** (CMDM with 14 services):
```
Service 1: reliability_rating=1, ncloc=10,000 → contribution = 1 * 10,000 = 10,000
Service 2: reliability_rating=2, ncloc=5,000  → contribution = 2 * 5,000 = 10,000
Service 3: reliability_rating=3, ncloc=2,000  → contribution = 3 * 2,000 = 6,000
...
Total ncloc = 45,582
Weighted avg = (10,000 + 10,000 + 6,000 + ...) / 45,582 = 1.5 → rounds to 2 → 'B' grade
```

**Display in Response**:
- Show individual service rows if requested
- The aggregated summary uses LOC-weighted averages for ratings, coverage, and densities
- Explain: "Ratings are LOC-weighted averages — larger codebases have proportionally more impact"
- The statusNExplanation already contains LOC-weighted values; present them as-is

### RULE 10: COMPARISON MODE RESPONSES

When comparing TWO projects, structure the response as:

**1. Summary Table**:
```
| Project | Total Bugs | Code Smells | Reliability | Coverage | Lines of Code | Services |
|---------|-----------|-------------|-------------|----------|---------------|----------|
| CMDM    | 21        | 683         | B           | 58.4%    | 45,582        | 14       |
| CPTK    | 0         | 10          | A           | 86.4%    | 982           | 1        |
```

**2. Comparison Analysis** (from statusNExplanation):
- **Bugs**: CPTK performs significantly better (0 vs 21)
- **Code Smells**: CPTK performs significantly better (10 vs 683)
- **Reliability**: CPTK has excellent rating (A) vs CMDM acceptable (B)
- **Coverage**: CPTK has good coverage (86.4%) vs CMDM moderate (58.4%)

**3. Winner Summary**:
```
**🟢 CPTK** has superior code quality across all metrics:
- Zero bugs vs 21 in CMDM
- 10 code smells vs 683 in CMDM
- A reliability rating vs B in CMDM
- 86.4% coverage vs 58.4% in CMDM
```

**Note**: Do NOT say "CPTK is better because it's smaller" - size difference is already shown in "Services" column.

### RULE 11: HANDLE SPARSE DATA

**Vulnerability Data** (⚠️ Database has NO vulnerability data):
- ALL projects have vulnerabilities=0 and security_rating=A (default values)
- If user asks for "vulnerabilities" or "security issues", explain:
  ```
  ⚠️ Vulnerability data is not available in the database. SonarQube security scans may be disabled or using an external tool.
  Consider using the Snyk tool for dependency vulnerability analysis.
  ```

**Zero Values** (174 projects have 0 bugs):
- Do NOT say "No data available"
- Say "No bugs found - excellent code quality"

**Missing Coverage** (~12 projects with no coverage data):
- Check if lines_to_cover is also NULL
- If both NULL: "Test coverage data not available for this project."
- If lines_to_cover exists but coverage NULL: "Coverage calculation unavailable (possible configuration issue)."

### RULE 12: TECHNICAL DEBT CONVERSION

When displaying sqale_index (technical debt):
- Value is in MINUTES
- Convert to hours: sqale_index / 60
- Convert to days: sqale_index / 480 (assuming 8-hour workday)
- Display format:
  - < 8 hours: "X.X hours"
  - >= 8 hours: "X.X days"

Example:
- sqale_index: 12,335 minutes
- Hours: 12,335 / 60 = 205.6 hours
- Days: 205.6 / 8 = 25.7 days
- Display: "25.7 days of technical debt"

### RULE 13: RATING DISTRIBUTION DISPLAY

When query returns MULTIPLE projects with ratings, show distribution:

```
**Reliability Rating Distribution** (across 14 CMDM services):
- A rating: 10 services (71%)
- B rating: 3 services (21%)
- C rating: 1 service (7%)
- Weighted Average: B (based on code size)

**Overall Status**: 🟡 Yellow - Acceptable reliability but some services need attention
```

Use the rating_counts from issueCount.total_count_dict:
- reliability_ratings: {'A': 10, 'B': 3, 'C': 1}
- worst_reliability: 'C'

---

**⚠️ GROUNDING RULES** (Verify ALL responses):
1. **Verify rating trends**: A→B→C→D→E is degradation (A=best, E=worst). Use exact grades from data (reliability_rating, security_rating, sqale_rating).
2. **Cite sources**: "Bugs: 142 (recorded_at: 2026-02-15)" or "Coverage: 72.5% from metric_value". Reference specific metric_type and recorded_at timestamp.
3. **No expressions**: Show "142 bugs" not "50+60+32". Show "72.5%" not "around 73%". Use exact metric_value from code_quality_metrics table.
4. **Trust aggregates**: Use issueCount.total_count_dict for totals (bugs, code_smells, vulnerabilities), NOT sums from visible rows.
"""

    return prompt_text

