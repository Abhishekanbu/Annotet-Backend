import logging
import stat
from time import sleep, time
from typing import Any, Dict, Optional, List, Tuple
from urllib.parse import urlencode

#from sqlalchemy import false
from api.base_api import BaseAPIClient
import requests
from api.schema import SnykDataInput, APIResponseModel, StatusNExplanation, IssuesCountNGroup, ERROR_MSG_FOR_NO_VALID_PROJECTS
from requests.auth import HTTPBasicAuth
from helper_methods import check_for_project_name_mapping, count_severity_by_project, messaging_for_project_status, safe_int
import json
from collections import defaultdict
import asyncio
# Configure logging
logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)


class SnykClient(BaseAPIClient):
    """DataDog-specific API client implementation."""

    BASE_URL = "https://api.snyk.io"

    def __init__(self, api_key: str, timeout: int = 10, max_retries: int = 2):
        """
        Initialize the DataDog client.

        Args:
            api_key: DataDog API key
            app_key: DataDog application key
            timeout: Request timeout in seconds
            max_retries: Maximum number of retries for failed requests
        """
        super().__init__(api_key, timeout, max_retries)
        #self.orgID = orgID

    def _get_default_headers(self) -> Dict:
        """Get default headers for DataDog API requests."""
        return {
                    "Accept": "application/vnd.api+json",
                    "Content-Type": "application/vnd.api+json",
                    "Authorization": f"token {self.api_key}"
                }

    def _format_snyk_issues(self, api_response: List, relevant_projects_list: List[str]) -> Dict:
        """
        Formats Snyk API response to extract relevant vulnerability information.
        
        Args:
            api_response (dict): The raw API response from Snyk
            
        Returns:
            dict: A dictionary grouped by project and severity containing formatted vulnerability data
        """
        grouped_results = {}
        
        for issue in api_response:
            # Extract basic components
            attributes = issue.get('attributes', {})
            relationships = issue.get('relationships', {})
            
            # Extract project name from relationships
            scan_item = (relationships.get('scan_item') or {}).get('data', {})
            project_name = scan_item.get('id', 'unknown_project') if scan_item.get('type') == 'project' else 'unknown_project'

            if project_name not in relevant_projects_list:
                continue
            
            # Extract CVEs and CWEs using generator expressions for memory efficiency
            problems = attributes.get('problems', [])
            cves = [p['id'] for p in problems if p.get('source') == 'NVD']
            cwes = [c['id'] for c in attributes.get('classes', []) if c.get('source') == 'CWE']
            
            # Extract highest CVSS score
            severities = attributes.get('severities', [])
            cvss_scores = (s['score'] for s in severities if s.get('score') is not None)
            highest_cvss = max(cvss_scores, default=None)
            
            # Get dependency information from nested structure with safe defaults
            coordinates = attributes.get('coordinates', [{}])[0]
            representations = coordinates.get('representations', [{}])[0]
            dependency = representations.get('dependency', {})

            if coordinates.get('is_fixable_snyk', None):
                ## Only show fixable bugs
                # Create formatted issue without project_name
                formatted_issue = {
                    #'vuln_id': issue['id'],
                    'vuln_key': attributes.get('key', ''),
                    'title': attributes.get('title', ''),
                    'effective_severity': (attributes.get('effective_severity_level') or '').lower(),
                    'MAX_CVSS_score': highest_cvss,
                    'CWE': cwes,
                    'CVE': cves,
                    #'package_name': dependency.get('package_name', ''),
                    #'package_version': dependency.get('package_version', ''),
                    'status': attributes.get('status', ''),
                    'discovery_timestamp': attributes.get('created_at', ''),
                    'is_fixable_snyk': coordinates.get('is_fixable_snyk', None),
                    #'resolution_timestamp': attributes.get('updated_at', ''),
                    #'all_severities': severities
                }
                
                # Group directly during the first pass
                severity = formatted_issue['effective_severity']

                if project_name not in grouped_results:
                    grouped_results[project_name] = {}
                if severity not in grouped_results[project_name]:
                    grouped_results[project_name][severity] = {'issues': []}
                grouped_results[project_name][severity]['issues'].append(formatted_issue)
        
        return grouped_results
    
    async def _fetch_single_project(self, pid, orgID: str = None):
        url = f"{self.BASE_URL}/rest/orgs/{orgID}/projects/{pid}"
        params = {'version': "2025-07-10"}
        # If _make_request is not async, run in executor
        loop = asyncio.get_event_loop()
        def sync_request():
            return self._make_request(
                method="GET",
                url=url,
                params=params,
                headers=self._get_default_headers()
            )
        data, error_msg = await loop.run_in_executor(None, sync_request)
        return pid, data, error_msg
    
    async def get_project_info(self, projectID: str, orgID: str = None) -> Tuple[List[str], Dict]:
        """
        Accepts a single projectID or multiple projectIDs separated by commas.
        Returns a tuple (list_of_valid_projects, errors_dict)
        Uses asyncio for concurrent requests.
        """
        
        project_ids = [pid.strip() for pid in projectID.split(",") if pid.strip()]
        valid_projects = []
        errors = {}

        tasks = [self._fetch_single_project(pid, orgID) for pid in project_ids]
        results = await asyncio.gather(*tasks)

        for pid, data, error_msg in results:
            if data and not error_msg:
                logger.info(f"=> got data from Snyk for project {pid}")
                if 'id' in data or ('id' in data.get('data', {})):
                    valid_projects.append(pid)
            else:
                # Convert exception to string for serialization
                if isinstance(error_msg, Exception):
                    errors[pid] = str(error_msg)
                else:
                    errors[pid] = error_msg

        return valid_projects, errors
    
    async def get_org_info(self, orgID: str) -> Optional[Dict]:
        """Get organization info."""
        url = f"{self.BASE_URL}/rest/orgs/{orgID}"
        params = {'version': "2025-07-10"}

        valid_projects = []
        errors = {}

        data, error_msg = self._make_request(
            method="GET",
            url=url,
            params=params,
            headers=self._get_default_headers()
        )
        if data and not error_msg:
            logger.info(f"=> got data from Snyk for org {orgID}")
            if 'id' in data or ('id' in data.get('data', {})):
                valid_projects.append(orgID)
        else:
            # Convert exception to string for serialization
            if isinstance(error_msg, Exception):
                errors[orgID] = str(error_msg)
            else:
                errors[orgID] = error_msg

        return valid_projects, errors

    
    async def get_issues_for_projectID(self, data: SnykDataInput) -> APIResponseModel:

        logger.info(f"=> Got input data SNYK: {data}")

        user_provided_project_name = data.projectID
        
        projectMapping = check_for_project_name_mapping(user_provided_project_name, 'snyk')
        if not projectMapping.projectNames:
            # Check if project was found but Snyk is not configured
            if projectMapping.serviceNotConfigured and projectMapping.matchedProjectName:
                error_msg = f"The '{projectMapping.matchedProjectName}' project does not have Snyk vulnerability scanning configured. Please contact your team administrator to enable Snyk integration for this project."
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
        all_projects_list = []
        #valid_project_list = [pid.strip() for pid in projectMapping.projectNames.split(",") if pid.strip()] #await self.get_project_info(projectID=projectMapping.projectNames, orgID=projectMapping.orgID)

        ## Got no projects back
    
        #orgIDs = [pid.strip() for pid in projectMapping.orgID.split(",") if pid.strip()]
        #logger.info(f"=> Org IDs: {orgIDs}")


        #if len(valid_project_list) > 0:
        all_issues = []

        for singleProject in projectMapping.projectNames:
            singleOrgID = singleProject['orgID']
            projects_list = [pid.strip() for pid in (singleProject.get('projectID') or '').split(",") if pid.strip()]
            all_projects_list.extend(projects_list)

            for project_id in projects_list:

                ## Check valid Project
                valid_project,_ = await self.get_project_info(projectID=project_id, orgID=singleOrgID)

                if not valid_project:
                    continue

                url = f"{self.BASE_URL}/rest/orgs/{singleOrgID}/issues"
                params = {
                    'version': "2025-07-10",
                    'effective_severity_level': "medium,high,critical",
                    'scan_item.type': "project",
                    "created_after": data.created_after,
                    "created_before": data.created_before,
                    "status": "open",
                    "ignored": False,
                    'scan_item.id': project_id if isinstance(project_id, str) else project_id.get('id', project_id)
                }
                next_url_bool = False
                # Pagination limit to prevent infinite loops
                MAX_PAGES = 50
                page_count = 0
                try:
                    while url and page_count < MAX_PAGES:
                        page_count += 1
                        logger.info(f"=> Fetching issues from Snyk for OrgID {singleOrgID} with URL: {url} (page {page_count})")
                        data_resp, _ = self._make_request(
                            method="GET",
                            url=url,
                            params=params if not next_url_bool else None,
                            headers=self._get_default_headers()
                        )

                        if (data_resp):
                            all_issues.extend(data_resp.get('data', []))
                        # Handle pagination
                        next_url = None
                        next_url_bool = False

                        if data_resp:
                            if 'links' in data_resp and 'next' in data_resp['links']:
                                next_url = data_resp['links']['next']
                                # Ensure next_url is absolute
                                #logger.info(f"=> next_url: {next_url}")
                                if next_url and not next_url.startswith(self.BASE_URL):
                                    next_url = f"{self.BASE_URL}{next_url}" #if not next_url.startswith("/") else f"{self.BASE_URL}{next_url}"
                                    next_url_bool = True
                            else:
                                break
                        url = next_url

                    if page_count >= MAX_PAGES:
                        logger.warning(f"Reached max pagination limit ({MAX_PAGES} pages) for project {project_id}")
                except requests.exceptions.RequestException as e:
                    logger.error(f"Error fetching issues for url {url}:\n{e}")
                    #continue

        formatted_data = self._format_snyk_issues(all_issues, all_projects_list)
        count_dict = count_severity_by_project(formatted_data, issues_key="issues")

        """
        · Red Status: Indicates the presence of critical vulnerabilities. These are severe security flaws that demand immediate attention, as they can lead to significant data breaches or system compromise.
        · Yellow Status: Indicates the presence of high vulnerabilities, with no critical issues. High-severity issues are serious and should be addressed promptly to mitigate risks, though they may not be as immediately catastrophic as critical ones.
        · Green Status: Indicates no critical or high vulnerabilities found. This signifies a healthy dependency posture with a low risk of exploitation through known severe vulnerabilities.
        """

        status = 'Green'
        count_of_issues= 0
        # Determine status based on counts - use safe_int for type safety
        blocker_count = safe_int(count_dict.total_count_dict.get('blocker', 0))
        critical_count = safe_int(count_dict.total_count_dict.get('critical', 0))
        major_count = safe_int(count_dict.total_count_dict.get('major', 0))
        high_count = safe_int(count_dict.total_count_dict.get('high', 0))

        if blocker_count > 0 or critical_count > 0:
            count_of_issues = blocker_count + critical_count
            status = 'Red'
        elif major_count >= 1 or high_count >= 1:
            count_of_issues = major_count + high_count
            status = 'Yellow'
        else:
            status = 'Green'

        status_explanation = messaging_for_project_status(status, user_provided_project_name, 'SNYK', count_of_issues)

        if formatted_data:
            return APIResponseModel(
                status='success',
                projectsData=formatted_data,
                totalProjectCount=len(all_projects_list),
                issueCount=count_dict,
                failedProjects=[],
                projectName_fromUser=user_provided_project_name,
                statusNExplanation=[StatusNExplanation(status=status, explanation=status_explanation)]
            )
        else:
            return APIResponseModel(
                status='success',
                projectsData=formatted_data,
                totalProjectCount=len(all_projects_list),
                issueCount=None,
                failedProjects=[],
                projectName_fromUser=user_provided_project_name,
                statusNExplanation=[StatusNExplanation(status=status, explanation=status_explanation)]
            )

          
        #else:
        #    if err:
        #        if isinstance(err, dict):
        #            err['msg'] = f"No project found with project ID: {data.projectID}"
        #            return err
        #        if isinstance(err, str):
        #            err += f"\n\nNo project found with project ID: {data.projectID}"
        #            return err
        #    return f"No project found with project ID: {data.projectID}"

