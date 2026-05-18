import asyncio
import math

# ...existing code...

from typing import List, Dict, Any, Optional
from api.schema import ProjectNameMapping, IssuesCountNGroup
import functools
import json
import os
import logging
from thefuzz import fuzz
from thefuzz import process

# Configure logging
logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)


def safe_int(value: Any, default: int = 0) -> int:
    """
    Safely convert a value to int. Handles strings, floats, None, NaN, Infinity.

    Args:
        value: Value to convert (may be str, int, float, None, etc.)
        default: Default value if conversion fails

    Returns:
        Integer value or default if conversion fails

    Note:
        Rejects NaN and Infinity values - these do NOT raise exceptions
        when passed to float() but would propagate through calculations.
    """
    if value is None:
        return default
    try:
        result = float(value)
        # Reject NaN and Infinity - these silently pass through float() but corrupt calculations
        if math.isnan(result) or math.isinf(result):
            logger.warning(f"safe_int: Rejected NaN/Infinity value: {value}, using default {default}")
            return default
        return int(result)
    except (ValueError, TypeError):
        return default


def safe_float(
    value: Any,
    default: float = 0.0,
    min_val: Optional[float] = None,
    max_val: Optional[float] = None
) -> float:
    """
    Safely convert a value to float with optional range validation.

    Handles strings, ints, None, NaN, Infinity, and enforces bounds.

    Args:
        value: Value to convert (may be str, int, float, None, etc.)
        default: Default value if conversion fails
        min_val: Optional minimum bound (result clamped to this if lower)
        max_val: Optional maximum bound (result clamped to this if higher)

    Returns:
        Float value within bounds, or default if conversion fails

    Example:
        >>> safe_float("95.8")  # 95.8
        >>> safe_float("nan")   # 0.0 (default)
        >>> safe_float("-50.5", min_val=0.0)  # 0.0 (clamped)
        >>> safe_float("150", max_val=100.0)  # 100.0 (clamped)

    Note:
        Rejects NaN and Infinity values - these do NOT raise exceptions
        when passed to float() but would propagate through calculations
        causing incorrect status colors and averages.
    """
    if value is None:
        return default
    try:
        result = float(value)
        # Reject NaN and Infinity - these silently pass through float() but corrupt calculations
        if math.isnan(result) or math.isinf(result):
            logger.warning(f"safe_float: Rejected NaN/Infinity value: {value}, using default {default}")
            return default
        # Apply range validation (clamping)
        if min_val is not None and result < min_val:
            logger.debug(f"safe_float: Value {result} below min {min_val}, clamping")
            result = min_val
        if max_val is not None and result > max_val:
            logger.debug(f"safe_float: Value {result} above max {max_val}, clamping")
            result = max_val
        return result
    except (ValueError, TypeError):
        return default


# Path to the JSON file in the data folder
json_file_path = os.path.join(os.path.dirname(__file__), 'data', 'project_mapping.json')
json_file_path = os.path.abspath(json_file_path)

@functools.lru_cache(maxsize=None)
def read_project_mapping():
    """
    Reads the project mapping JSON file and returns PROJECT_MAPPING and NORMALIZATION_MAP.
    Result is cached after the first call — subsequent calls return the same tuple in <1µs.
    """
    with open(json_file_path, 'r', encoding='utf-8') as f:
        data = json.load(f)
    project_mapping = data
    normalization_map = {}
    for canonical_key, dicVal in project_mapping.items():
        for synonym in dicVal.get("synonyms", []):
            normalization_map[synonym.lower()] = canonical_key
    return project_mapping, normalization_map

# Pre-warm cache at module load — eliminates first-request disk I/O
_, _nm = read_project_mapping()
logger.info(f"Loaded {len(_nm)} project name synonyms")



def check_for_project_name_mapping (projectName: str, server_name: str, score_threshold: int = 94) -> ProjectNameMapping:
    """
    Resolve project name to service-specific identifiers using fuzzy matching.

    Args:
        projectName: User-provided project name (e.g., 'cptk', 'ewallet')
        server_name: Service to get identifiers for (e.g., 'snyk', 'jira', 'datadog')
        score_threshold: Minimum fuzzy match score (default: 94)

    Returns:
        ProjectNameMapping with:
            - projectNames: Service-specific identifiers (e.g., Snyk org/project IDs)
            - jiraJQL: Jira JQL query (if server_name='jira')
            - synonyms: List of project synonyms for LLM context
    """
    # Always read the latest mapping
    project_mapping, normalization_map = read_project_mapping()
    choices = list(normalization_map.keys())
    name_choice = process.extract(projectName.lower(), choices, limit=1, scorer=fuzz.partial_ratio)[0]

    if name_choice[1] >= score_threshold:
        canonical_name = normalization_map[name_choice[0]]
        logger.debug(f"Best match: {canonical_name} with score {name_choice[1]}")

        if canonical_name.lower() in project_mapping:
            project_data = project_mapping[canonical_name.lower()]
            jiraJQL = None
            synonyms = None

            # Extract Jira JQL if requested
            if server_name == "jira":
                if "jira_jql" in project_data:
                    jiraJQL = project_data["jira_jql"]

            # Extract synonyms for LLM context (useful for Snyk, Datadog)
            if "synonyms" in project_data and project_data["synonyms"]:
                synonyms = project_data["synonyms"]

            # Get service-specific identifiers
            # Special handling for datadog (has both rum and apm)
            if server_name.lower() == "datadog":
                datadog_rum = project_data.get("datadog_rum")
                datadog_apm = project_data.get("datadog_apm")
                # Service is configured if EITHER rum or apm is set
                service_not_configured = (datadog_rum is None and datadog_apm is None)
                # Return the full project_data dict for datadog (adapter needs both)
                service_identifiers = project_data if not service_not_configured else None
            else:
                service_identifiers = project_data.get(server_name.lower())
                # Check if the service is configured (not null in mapping)
                service_not_configured = service_identifiers is None

            return ProjectNameMapping(
                projectNames=service_identifiers,
                jiraJQL=jiraJQL,
                synonyms=synonyms,
                matchedProjectName=canonical_name,
                serviceNotConfigured=service_not_configured,
                projectNotFound=False  # Explicit: project was found
            )

    # Project NOT FOUND - explicitly flag it
    logger.warning(f"No good match found for project name: {projectName}")
    return ProjectNameMapping(
        projectNames=None,
        jiraJQL=None,
        synonyms=None,
        matchedProjectName=None,
        serviceNotConfigured=False,
        projectNotFound=True  # Explicit: project was not found in mapping
    )

def count_severity_by_project(all_projects: Dict[str, dict], issues_key: str = "issues") -> IssuesCountNGroup:
    """
    Count occurrences of each value for the given key (e.g., 'severity' or 'priority') in a list of dicts.
    Returns a dict: {value: count}
    """
    
    count_by_project = {}
    total_issues_count = {}
    for key, value in all_projects.items():
        counts = {}
        all_severities = value.keys()

        for singleSeverity in all_severities:
            if singleSeverity not in counts:
                counts[singleSeverity] = 0
            if singleSeverity not in total_issues_count:
                total_issues_count[singleSeverity] = 0
                
            counts[singleSeverity] += len(value[singleSeverity][issues_key])
            total_issues_count[singleSeverity] += len(value[singleSeverity][issues_key])

        count_by_project[key] = counts

    return IssuesCountNGroup(
        total_count_dict=total_issues_count,
        project_level_counts=count_by_project
    )

def messaging_for_project_status(status: str, project_name: str, server_name: str, count_of_issues: int = 0) -> str:
    """
    Generate a message based on the project's status.
    """
    if status.lower() == 'red':
        return f"Attention required! Application {project_name} is currently in a Red Status. {server_name} indicates that there are {count_of_issues} Critical or Blocker defects that significantly impact core functionality or prevent essential operations. Immediate action is needed to address these severe issues."
    elif status.lower() == 'yellow':
        return f"Application {project_name} is currently in a Yellow Status. {server_name} shows that while there are no Critical or Blocker defects, there are {count_of_issues} Major or High defects. These issues cause significant inconvenience or affect important, but not critical, functionality and should be addressed to improve user experience and system stability."
    elif status.lower() == 'green':
        return f"Excellent news! Application {project_name} is currently in a Green Status. {server_name} indicates that there are no Critical or Blocker defects. This signifies a healthy state with minimal known functional issues, reflecting high overall quality."
    else:
        return f"Status of application {project_name} is unknown. Please check {server_name} logs for more details."

def get_projects_info_helper(projectID: str, url: str, make_request_func, headers: Dict, auth_func=None, params=None) -> tuple:
    """
    Generic helper to fetch info for one or more project IDs.
    Args:
        projectID: Comma-separated string of project IDs
        base_url: Base URL for the API
        make_request_func: Function to make the request (should match signature of _make_request)
        get_headers_func: Function to get headers
        auth_func: Function to get authentication (optional)
    Returns:
        (list_of_valid_projects, errors_dict)
    """
    project_ids = [pid.strip() for pid in projectID.split(",") if pid.strip()]
    valid_projects = []
    errors = {}
    for pid in project_ids:
        
        auth = auth_func() if callable(auth_func) else None
        data, error_msg = make_request_func(
            method="GET",
            url=url,
            headers=headers,
            authentication=auth
        )
        if data:
            valid_projects.append(data)
        else:
            errors[pid] = error_msg
    return valid_projects, errors

def resolve_statuspage_assets(project_name: str) -> list[str]:
    """
    Given a user-provided project name or synonym (e.g., 'nwri'),
    resolve all related Statuspage asset names from project_mapping.json.

    Returns:
        List[str]: Statuspage component/application names for outage filtering.
    """
    try:
        # Use your existing mapping loader
        project_mapping, normalization_map = read_project_mapping()
        project_name_lower = project_name.strip().lower()

        # Try fuzzy matching first
        choices = list(normalization_map.keys())
        from thefuzz import process, fuzz
        best_match = process.extractOne(project_name_lower, choices, scorer=fuzz.partial_ratio)
        canonical_project = None

        if best_match and best_match[1] >= 90:
            canonical_project = normalization_map[best_match[0]]
        elif project_name_lower in project_mapping:
            canonical_project = project_name_lower

        if not canonical_project:
            logger.warning(f"No project mapping found for: {project_name}")
            return []

        status_assets = project_mapping[canonical_project].get("statuspage")
        if not status_assets:
            logger.warning(f"No Statuspage entries found for project: {canonical_project}")
            return []

        # Normalize as list
        if isinstance(status_assets, str):
            status_assets = [x.strip() for x in status_assets.split(",") if x.strip()]

        logger.info(f"Resolved '{project_name}' to Statuspage assets: {status_assets}")
        return status_assets

    except Exception as e:
        logger.error(f"Error resolving Statuspage assets for {project_name}: {e}")
        return []
    
def truncate(text: str, max_length: int = 200, suffix: str = "...") -> str:
    """
    Truncate text to max_length, only appending suffix if actually truncated.

    Args:
        text: The string to truncate
        max_length: Maximum length before truncation (default: 200)
        suffix: String to append when truncated (default: "...")

    Returns:
        Original string if len <= max_length, otherwise truncated with suffix
    """
    if len(text) <= max_length:
        return text
    return text[:max_length] + suffix


def truncate_list(items: list, max_items: int = 10, suffix: str = "...") -> str:
    """
    Truncate a list representation, only appending suffix if actually truncated.

    Args:
        items: The list to truncate
        max_items: Maximum number of items to show (default: 10)
        suffix: String to append when truncated (default: "...")

    Returns:
        String representation of list, with suffix only if truncated
    """
    if len(items) <= max_items:
        return str(items)
    return str(items[:max_items]) + suffix


def resolve_datadog_project_mapping(project_name: str) -> dict:
    """
    Resolve Datadog RUM and APM identifiers from project_mapping.json
    based on user-entered application name or synonym.
    
    Returns:
        dict with keys: {"rum_ids": [..], "apm_ids": [..]}
    """
    try:
        project_mapping, normalization_map = read_project_mapping()
        project_name_lower = project_name.strip().lower()

        # Fuzzy match to handle synonyms or typos
        choices = list(normalization_map.keys())
        from thefuzz import process, fuzz
        best_match = process.extractOne(project_name_lower, choices, scorer=fuzz.partial_ratio)

        canonical_project = None
        if best_match and best_match[1] >= 90:
            canonical_project = normalization_map[best_match[0]]
        elif project_name_lower in project_mapping:
            canonical_project = project_name_lower

        if not canonical_project:
            logger.warning(f"No valid Datadog mapping found for: {project_name}")
            return {"rum_ids": [], "apm_ids": [], "synonyms": [], "project_not_found": True}

        entry = project_mapping[canonical_project]

        rum_ids = entry.get("datadog_rum")
        apm_ids = entry.get("datadog_apm")
        synonyms = entry.get("synonyms", [])  # Get synonyms from project entry

        # Normalize as lists
        if isinstance(rum_ids, str):
            rum_ids = [x.strip() for x in rum_ids.split(",") if x.strip()]
        if isinstance(apm_ids, str):
            apm_ids = [x.strip() for x in apm_ids.split(",") if x.strip()]

        logger.info(f"Resolved '{project_name}' → RUM: {rum_ids}, APM: {apm_ids}")
        return {
            "rum_ids": rum_ids or [],
            "apm_ids": apm_ids or [],
            "synonyms": synonyms or [],
            "project_not_found": False  # Explicit: project was found
        }

    except Exception as e:
        logger.error(f"Error resolving Datadog mapping for {project_name}: {e}")
        return {"rum_ids": [], "apm_ids": [], "synonyms": [], "project_not_found": True}


def resolve_sonarqube_project_mapping(project_name: str) -> dict:
    """
    Resolve SonarQube project keys from project_mapping.json
    based on user-entered application name or synonym.

    Args:
        project_name: User-entered project name (supports fuzzy matching)
                     Can also be semicolon-separated for multiple projects

    Returns:
        dict with structure compatible with SonarSQLAdapter:
        {
            "project_name": {
                "sonarqube": "key1,key2,..."
            }
        }
    """
    try:
        project_mapping, normalization_map = read_project_mapping()

        # Handle multiple projects (semicolon-separated)
        project_names = [p.strip() for p in project_name.split(';') if p.strip()]

        result = {}

        for proj_name in project_names:
            project_name_lower = proj_name.strip().lower()

            # Fuzzy match to handle synonyms or typos
            choices = list(normalization_map.keys())
            from thefuzz import process, fuzz
            best_match = process.extractOne(project_name_lower, choices, scorer=fuzz.partial_ratio)

            canonical_project = None
            if best_match and best_match[1] >= 94:  # 94% threshold for SonarQube
                canonical_project = normalization_map[best_match[0]]
            elif project_name_lower in project_mapping:
                canonical_project = project_name_lower

            if not canonical_project:
                logger.warning(f"No valid SonarQube mapping found for: {proj_name}")
                continue

            entry = project_mapping.get(canonical_project, {})
            sonar_keys = entry.get("sonarqube")

            if sonar_keys:
                result[canonical_project] = {
                    "sonarqube": sonar_keys
                }
                logger.info(f"Resolved '{proj_name}' -> SonarQube keys: {sonar_keys[:50]}...")

        if not result:
            logger.warning(f"No SonarQube mappings found for any project in: {project_name}")
            return None

        return result

    except Exception as e:
        logger.error(f"Error resolving SonarQube mapping for {project_name}: {e}")
        return None

