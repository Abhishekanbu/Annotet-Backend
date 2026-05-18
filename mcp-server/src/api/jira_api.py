import logging
from re import S
import stat
from time import sleep, time
from typing import Any, Dict, Optional, List, Tuple
from urllib.parse import urlencode
from api.base_api import BaseAPIClient
from helper_methods import check_for_project_name_mapping, count_severity_by_project, messaging_for_project_status, safe_int
import requests
from api.schema import JiraDataInput, ProjectNameMapping, StatusNExplanation, APIResponseModel, IssuesCountNGroup, ERROR_MSG_FOR_NO_VALID_PROJECTS
from requests.auth import HTTPBasicAuth
import json
# Configure logging
logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)


class JiraClient(BaseAPIClient):

    """DataDog-specific API client implementation."""

    BASE_URL = "https://demo.atlassian.net"
    

    def __init__(self, api_key: str, username: str, timeout: int = 10, max_retries: int = 3):
        """
        Initialize the DataDog client.

        Args:
            api_key: DataDog API key
            app_key: DataDog application key
            timeout: Request timeout in seconds
            max_retries: Maximum number of retries for failed requests
        """
        super().__init__(api_key, timeout, max_retries)
        
        self.username = username

    def _get_default_headers(self) -> Dict:
        """Get default headers for DataDog API requests."""
        return {
                    "Accept": "application/json",
                    "Content-Type": "application/json"
                }

    async def get_project_info(self, projectID: str) -> Tuple[List[str], Dict]:
        """
        Accepts a single projectID or multiple projectIDs separated by commas.
        Returns a tuple (list_of_valid_projects, errors_dict)
        """
        project_ids = [pid.strip() for pid in projectID.split(",") if pid.strip()]
        valid_projects = []
        errors = {}
        for pid in project_ids:
            url = f"{self.BASE_URL}/rest/api/3/project/{pid}"
            data, error_msg = await self._make_request_async(
                method="GET",
                url=url,
                headers=self._get_default_headers(),
                auth=HTTPBasicAuth(self.username, self.api_key)
            )
            if data and not error_msg:
                logger.info(f"=> got data from Jira for project {pid}")
                if 'id' in data or ('id' in data['data']):
                    valid_projects.append(pid)
            else:
                # Convert exception to string for serialization
                if isinstance(error_msg, Exception):
                    errors[pid] = str(error_msg)
                else:
                    errors[pid] = error_msg
        return valid_projects, errors
    
    async def get_all_bugs_in_jira(self, data: JiraDataInput) -> Dict:
        """
        Fetch all bugs from Jira with pagination support.

        Args:
            data: JiraDataInput with fromEpochTime for date filtering

        Returns:
            Dict with defects and counts
        """

        # Fields we want to retrieve
        severity_field_id = 'customfield_10131'
        issue_class_field_id = 'customfield_10192'
        applicable_env_field_id = 'customfield_10126'

        fields = [
            'key',
            'summary',
            'status',
            'priority',
            'issuetype',
            'resolution',
            'created',
            'resolved',
            severity_field_id,
            issue_class_field_id,
            applicable_env_field_id
        ]

        # JQL query to find all bugs in the project
        jql_query = f"issuetype = Bug AND created >= {data.fromEpochTime} ORDER BY key ASC"
        all_defects = []
        start_at = 0
        max_results = 100
        total = None

        while True:

            params = {
                    'jql': jql_query,
                    'maxResults': max_results,
                    'startAt': start_at,
                    'fields': ','.join(fields)
                }

            url = f"{self.BASE_URL}/rest/api/2/search"
            data, _ = await self._make_request_async(
                method="GET",
                url=url,
                params=params,
                auth=HTTPBasicAuth(self.username, self.api_key)
            )
        
            #response.raise_for_status()

            #print(f"=> Response: {data}")
            
            if total is None:
                total = data['total']
            
            defects = data['issues']
            all_defects.extend(defects)
            
            # Exit loop if we've retrieved all defects
            if len(defects) < max_results or len(all_defects) >= total:
                break
                
            start_at += max_results

        if len(all_defects) > 0:

            defects_dict = {}
            
            for defect in defects:
                severity = defect['fields'].get(severity_field_id, 'Not Specified')
                if isinstance(severity, dict):
                    severity = severity.get('value', 'Not Specified')

                issue_class = defect['fields'].get(issue_class_field_id, 'Not Specified')
                if isinstance(issue_class, dict):
                    issue_class = issue_class.get('value', 'Not Specified')

                applicable_env = defect['fields'].get(applicable_env_field_id, 'Not Specified')
                if isinstance(applicable_env, dict):
                    applicable_env = applicable_env.get('value', 'Not Specified')

                a = {
                    "key": defect['key'],
                    "summary": defect['fields']['summary'],
                    "status": (defect['fields'].get('status') or {}).get('name', 'Unknown'),
                    "Priority": (defect['fields'].get('priority') or {}).get('name', 'Unknown'),
                    "Resolution": (defect['fields'].get('resolution') or {}).get('name', 'Unresolved'),
                    "Severity": severity,
                    "IssueClass": issue_class,
                    "ApplicableEnvironment": applicable_env,
                    "Created": defect['fields']['created']
                }
                defects_dict[defect['key']] = a

            return defects_dict
        else:
            return f"No issues found for the project"

    def group_defects_by_severity(self, defects: list) -> dict:
        """
        Groups defects by severity for a given project.
        Returns a dict: { project_name: { severity: {'issues': [defect, ...] } } }
        """
        grouped = {}
        for defect in defects:
            projectID = defect.get('projectID', 'Not Specified')
            severity = defect.get('priority', 'Not Specified')
            if projectID not in grouped:
                grouped[projectID] = {}
            if severity not in grouped[projectID]:
                grouped[projectID][severity] = {'issues': []}
            grouped[projectID][severity]['issues'].append(defect)
            #grouped[projectID][severity]['count'] += 1
        
        #print(count_severity_by_project(grouped))
        return grouped
    
    async def get_bugs_for_projectID(self, data: JiraDataInput) -> APIResponseModel:

        logger.info(f"=> Got input data JIRA: {data}")

        user_provided_project_name = data.projectID

        projectMapping = check_for_project_name_mapping(user_provided_project_name, 'jira')

        if not projectMapping.projectNames:
            # Check if project was found but Jira is not configured
            if projectMapping.serviceNotConfigured and projectMapping.matchedProjectName:
                error_msg = f"The '{projectMapping.matchedProjectName}' project does not have Jira defect tracking configured. Please contact your team administrator to enable Jira integration for this project."
            else:
                error_msg = f"No valid project name mapping found for project name: {user_provided_project_name}"

            return APIResponseModel(
                status='error',
                errorMsg=error_msg,
                projectsData=None,
                totalProjectCount=0,
                issueCount=None,
                failedProjects=None,
                projectName_fromUser=user_provided_project_name,
                statusNExplanation=None
            )


        logger.info(f"=> Mapped project name: {projectMapping.projectNames}")
        valid_project_list, err = await self.get_project_info(projectID=projectMapping.projectNames)

        ## Got no projects back
        if not valid_project_list:
            return APIResponseModel(
                status='error',
                errorMsg=ERROR_MSG_FOR_NO_VALID_PROJECTS,
                projectsData=None,
                totalProjectCount=0,
                issueCount=None,
                failedProjects=list(err.keys()) if err else None,
                projectName_fromUser=user_provided_project_name,
                statusNExplanation=None
            )
        
        if len(valid_project_list) == 0:
            return APIResponseModel(
                status='error',
                errorMsg=ERROR_MSG_FOR_NO_VALID_PROJECTS,
                projectsData=None,
                totalProjectCount=0,
                issueCount=None,
                failedProjects=list(err.keys()) if err else None,
                projectName_fromUser=user_provided_project_name,
                statusNExplanation=None
            )

        ## Got projects
        if len(valid_project_list) > 0:

            all_project_name = ','.join(valid_project_list)

            logger.info(("=> Processing JIRA projects"))

            # Fields we want to retrieve
            severity_field_id = 'customfield_10131'
            issue_class_field_id = 'customfield_10192'
            applicable_env_field_id = 'customfield_10126'

            fields = [
                'key',
                'summary',
                'status',
                'priority',
                'issuetype',
                'resolution',
                'created',
                'resolved',
                'project',
                severity_field_id,
                issue_class_field_id,
                applicable_env_field_id
            ]

            if 'SFDC' in all_project_name and 'QA' in data.appEnvironemnt:
                # ✅ FIX: Use OR (not AND) to allow matching EITHER condition set
                jql_query = "("
                jql_query += "  (type IN (Bug, 'Bug Sub-task') AND created >= -30d AND project = SFDC AND 'Bug Detected Environment' = UAT AND resolution IN (Done, Unresolved))"
                jql_query += " OR "
                jql_query += "  (type IN (Bug, 'Bug Sub-task') AND created >= -30d AND 'Bug Detected Environment' = QA AND project = BFCCRM AND resolution IN (Unresolved, Done))"
                jql_query += ")"
                envs = ['UAT', 'QA']
            
            else:

                # ✅ FIX: Safely extract environments with fallback to defaults
                app_env = data.appEnvironemnt or 'QA,Prod'  # Use schema default if empty
                envs = [e.strip() for e in app_env.split(",") if e.strip()]

                # Validate we have at least one environment
                if not envs:
                    logger.warning(f"=> No environments specified, using defaults: QA,Prod")
                    envs = ['QA', 'Prod']

                # JQL query to find all bugs in the project
                jql_query = f"project IN ({all_project_name}) AND issuetype IN (bug,defect,'Bug Sub-task') "
                if projectMapping.jiraJQL:
                    jql_query += 'AND ' + projectMapping.jiraJQL

                # ✅ FIX: Improved string replacement - handle AND keywords properly
                if 'bug detected environment' in jql_query.lower():
                    import re
                    # Remove the incomplete field name AND surrounding AND keywords
                    patterns_to_remove = [
                        r"\s*AND\s+'bug detected environment'\s*",
                        r"\s*AND\s+'Bug Detected Environment'\s*",
                        r"\s+'bug detected environment'\s+AND\s*",
                        r"\s+'Bug Detected Environment'\s+AND\s*",
                    ]

                    for pattern in patterns_to_remove:
                        jql_query = re.sub(pattern, ' ', jql_query, flags=re.IGNORECASE)

                    # Clean up multiple spaces
                    jql_query = ' '.join(jql_query.split())

                    # Build proper JQL clause with values
                    clauses = [f"'Bug Detected Environment' = {env}" for env in envs]
                    env_clause = "(" + " OR ".join(clauses) + ")"
                    jql_query += ' AND ' + env_clause

                elif 'applicable environments' not in jql_query.lower():
                    # Only add Applicable Environments if no environment clause exists
                    clauses = [f"'Applicable Environments' = {env}" for env in envs]
                    env_clause = "(" + " OR ".join(clauses) + ")"
                    jql_query += ' AND ' + env_clause

                if ('status !=' not in jql_query) and ('resolution IN' not in jql_query):
                    jql_query += ' AND status != Done'
                
                if ('ORDER BY' not in jql_query):
                    jql_query += ' ORDER BY key ASC'

            # ✅ FIX: Define variables BEFORE using them in logging
            all_defects = []
            max_results = 100
            nextPageToken = None

            logger.info(f"=> JQL Query (length: {len(jql_query)}): {jql_query}")
            logger.info(f"=> Environments: {envs}")
            logger.info(f"=> Projects: {valid_project_list}")

            # ✅ FIX: Warn if URL might exceed length limits
            # Estimate URL length: base URL + params
            estimated_url_length = len(f"{self.BASE_URL}/rest/api/3/search/jql?jql={jql_query}&maxResults={max_results}&fields={','.join(fields)}")
            if estimated_url_length > 2000:
                logger.warning(f"=> JQL query URL is very long ({estimated_url_length} chars). May exceed URL limits (~2048 chars). Consider using fewer projects or shorter custom JQL.")

            # ✅ FIX: Add pagination safety limit to prevent infinite loops
            max_pages = 100  # Safety limit
            page_count = 0

            while True:
                page_count += 1
                if page_count > max_pages:
                    logger.error(f"=> Exceeded max pages ({max_pages}). Result set too large. Retrieved {len(all_defects)} defects.")
                    raise ValueError(
                        f"Jira query returned too many results (>{max_pages * max_results} issues). "
                        f"Please refine your query or increase pagination limit."
                    )

                # ✅ FIX: Only include nextPageToken if it's not None
                params = {
                    'jql': jql_query,
                    'maxResults': max_results,
                    'fields': ','.join(fields)
                }

                # FIX (H7): Validate nextPageToken is a string
                if nextPageToken is not None:
                    if not isinstance(nextPageToken, str):
                        logger.error(f"=> Invalid nextPageToken type: {type(nextPageToken)}, value: {nextPageToken}")
                        raise ValueError(f"nextPageToken must be string, got {type(nextPageToken).__name__}")
                    params['nextPageToken'] = nextPageToken

                url = f"{self.BASE_URL}/rest/api/3/search/jql"
                data, _ = await self._make_request_async(
                    method="GET",
                    url=url,
                    params=params,
                    auth=HTTPBasicAuth(self.username, self.api_key)
                )

                # ✅ FIX: Check if API call failed (returns None after retries)
                if data is None:
                    logger.error(f"=> Jira API call failed after retries. JQL: {jql_query}")
                    return APIResponseModel(
                        status='error',
                        errorMsg=f"Jira API returned an error. The JQL query may be invalid: {jql_query}",
                        projectsData=None,
                        totalProjectCount=0,
                        issueCount=None,
                        failedProjects=[all_project_name],
                        projectName_fromUser=user_provided_project_name,
                        statusNExplanation=[
                            StatusNExplanation(
                                status="Unknown",
                                explanation="Could not retrieve Jira data. Please check if the project exists and the JQL query is valid."
                            )
                        ]
                    )

                # ✅ FIX (H3): Validate response is not None before accessing keys
                if data is None:
                    logger.error(f"=> Jira API returned None response for project: {all_project_name}")
                    raise ValueError(
                        f"Jira API returned no data. This may indicate an authentication error, "
                        f"API outage, or network issue. Project: {all_project_name}"
                    )

                # ✅ FIX: Validate response structure before accessing keys
                if 'issues' not in data:
                    logger.error(f"=> Unexpected Jira API response structure. No 'issues' key found. Keys: {data.keys()}")
                    raise ValueError(
                        f"Malformed Jira API response: missing 'issues' field. "
                        f"Available keys: {list(data.keys())}. This may indicate an API change or authentication issue."
                    )

                defects = data['issues']
                if len(defects) > 0:
                    all_defects.extend(defects)

                # ✅ FIX: Safely check if we've reached the last page
                is_last = data.get('isLast', False)
                if is_last:
                    nextPageToken = None
                    break

                # Also check if nextPageToken exists
                next_token = data.get('nextPageToken', None)
                if next_token is None:
                    # No more pages available
                    break

                nextPageToken = next_token
            
            from configs.jira_config import determine_status_color

            if len(all_defects) > 0:
                logger.info(f"=> Found {len(all_defects)} defects in JIRA for the project(s)")
                # Build defect details list
                defect_details = []
                # ✅ FIX: Iterate over all_defects (not just the last page)
                for defect in all_defects:

                    #print(f"=> Keys in dict: {defect['fields'].keys()}")
                    severity = defect['fields'].get(severity_field_id, 'Not Specified')
                    if isinstance(severity, dict):
                        severity = severity.get('value', 'Not Specified')

                    issue_class = defect['fields'].get(issue_class_field_id, 'Not Specified')
                    if isinstance(issue_class, dict):
                        issue_class = issue_class.get('value', 'Not Specified')

                    applicable_env = defect['fields'].get(applicable_env_field_id, 'Not Specified')
                    if isinstance(applicable_env, dict):
                        applicable_env = applicable_env.get('value', 'Not Specified')

                    # ✅ FIX: Jira API returns resolution as dict with 'name' key (not 'value')
                    resolution = defect['fields'].get('resolution', None)
                    if isinstance(resolution, dict):
                        resolution = resolution.get('name', 'Unresolved')
                    elif resolution is None:
                        resolution = 'Unresolved'

                    a = {
                        "key": defect['key'],
                        "summary": defect['fields']['summary'],
                        "status": (defect['fields'].get('status') or {}).get('name', 'Unknown'),
                        "priority": ((defect['fields'].get('priority') or {}).get('name') or 'unknown').lower(),# this is the severity key
                        "resolution": resolution,
                        "severity": severity,
                        "issueClass": issue_class,
                        "projectName": (defect['fields'].get('project') or {}).get('name', 'Unknown'),
                        "projectID": (defect['fields'].get('project') or {}).get('id', ''),
                        "applicableEnvironment": applicable_env,
                        "created": defect['fields']['created']
                    }
                    defect_details.append(a)

                # Group by severity and add count
                
                #print(f"=> defect_details: {defect_details}")

                grouped_defects = self.group_defects_by_severity(defect_details)
                count_dict = count_severity_by_project(grouped_defects)

                """
                · Red Status: Indicates the presence of 1 or more Critical/Blocker defects. These are severe issues that significantly impact core functionality or prevent essential operations, requiring immediate attention.
                · Yellow Status: Indicates 0 Critical/Blocker defects, but 3 or more Major/High defects. These issues cause significant inconvenience or affect important, but not critical, functionality and should be addressed to improve user experience and system stability.
                · Green Status: Indicates 0 Critical/Blocker defects and less than 3 Major/High defects. This signifies a healthy state with minimal known functional issues, reflecting high overall quality.
    
                """
                status = 'Green'
                # BUG FIX #1 (MINOR): Use consolidated status function from jira_config.py

                # Extract priority counts for status calculation
                priority_counts = {
                    'blocker': safe_int(count_dict.total_count_dict.get('blocker', 0)),
                    'critical': safe_int(count_dict.total_count_dict.get('critical', 0)),
                    'major': safe_int(count_dict.total_count_dict.get('major', 0)),
                    'high': safe_int(count_dict.total_count_dict.get('high', 0))
                }

                # Determine status using consolidated function
                status = determine_status_color(priority_counts)

                # Calculate count for message (backward compatibility)
                if status == 'Red':
                    count_of_issues = priority_counts['blocker'] + priority_counts['critical']
                elif status == 'Yellow':
                    count_of_issues = priority_counts['major'] + priority_counts['high']
                else:
                    count_of_issues = 0

                status_explanation = messaging_for_project_status(status, user_provided_project_name, 'JIRA', count_of_issues)

                return APIResponseModel(
                    status='success',
                    projectsData=grouped_defects,
                    totalProjectCount=len(valid_project_list),
                    issueCount=count_dict,
                    failedProjects=list(err.keys()) if err else None,
                    projectName_fromUser=user_provided_project_name + f"  ({envs})",
                    statusNExplanation=[StatusNExplanation(status=status, explanation=status_explanation)]
                )

            else:
                # FIX (H2 + M1): No bugs found - use consistent status logic and return empty counts
                priority_counts = {
                    'blocker': 0,
                    'critical': 0,
                    'major': 0,
                    'high': 0,
                    'medium': 0,
                    'low': 0
                }

                # Use same status determination function (should return Green for all zeros)
                status = determine_status_color(priority_counts)

                # Create empty issueCount (not None) for consistency
                empty_count_dict = IssuesCountNGroup(
                    total_count_dict=priority_counts,
                    project_level_counts=None
                )

                return APIResponseModel(
                    status='success',
                    projectsData=None,
                    totalProjectCount=len(valid_project_list),
                    issueCount=empty_count_dict,  # FIX: Return empty counts, not None
                    failedProjects=list(err.keys()) if err else None,
                    projectName_fromUser=user_provided_project_name + f"  ({envs})",
                    statusNExplanation=[StatusNExplanation(status=status,  # FIX: Use determine_status_color, not hardcoded
                                                          explanation=messaging_for_project_status(status, user_provided_project_name, 'JIRA', 0))]
                )


        #logger.info(("=> No project found"))
        #if err:
        #    if isinstance(err, dict):
        #        err['msg'] = f"No project found with project ID: {data.projectID}"
        #        return err
            
        #    if isinstance(err, str):
        #        err += f"\n\nNo project found with project ID: {data.projectID}"
        #        return err
        
        #return f"No project found with project ID: {data.projectID}"
