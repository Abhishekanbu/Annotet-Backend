# ===========================
# src/api/sonar_api.py
# ===========================
import logging
from time import time, sleep
from typing import Any, Dict, Optional, List
from urllib.parse import urlencode
from requests.auth import HTTPBasicAuth
import requests

from api.base_api import BaseAPIClient
from api.schema import (
    SonarDataInput,
    SonarDataRatingInput,
    APIResponseModel,
    IssuesCountNGroup,
    StatusNExplanation,
    ERROR_MSG_FOR_NO_VALID_PROJECTS,
)
from helper_methods import safe_int

# ------------------------------------------------------------
# LOGGING CONFIGURATION
# ------------------------------------------------------------
logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

# ------------------------------------------------------------
# CONSTANT DICTS
# ------------------------------------------------------------
RATINGS_TO_SCORE_DICT = {"A": 1, "B": 2, "C": 3, "D": 4, "E": 5}
SCORE_TO_RATINGS_DICT = {1: "A", 2: "B", 3: "C", 4: "D", 5: "E"}


# ------------------------------------------------------------
# SONAR CLIENT
# ------------------------------------------------------------
class SonarClient(BaseAPIClient):
    """Demo SonarQube API Client"""

    BASE_URL = "https://sonarqube.sts.demo.com/api"

    def __init__(self, api_key: str, api_key_sfcc: str, timeout: int = 10, max_retries: int = 3):
        super().__init__(api_key, timeout, max_retries)
        self.api_key_sfcc = api_key_sfcc
        self.api_key_main = api_key  # ✅ store the main STS key safely


        # ✅ Debug log: check API keys loaded correctly (masked)
        masked_main_key = f"{api_key[:3]}***{api_key[-3:]}" if api_key else "None"
        masked_sfcc_key = f"{api_key_sfcc[:3]}***{api_key_sfcc[-3:]}" if api_key_sfcc else "None"
        logger.info("[INIT] SonarClient initialized.")
        logger.info(f"[INIT] STS API key present: {'Yes' if api_key else 'No'} | Key (masked): {masked_main_key}")
        logger.info(f"[INIT] SFCC API key present: {'Yes' if api_key_sfcc else 'No'} | Key (masked): {masked_sfcc_key}")

    def _get_default_headers(self) -> Dict:
        return {"Content-Type": "application/json"}

    # ============================================================
    # Helper: Aggregate Ratings (weighted by ncloc)
    # ============================================================
    def _aggregate_ratings(self, ratings: Dict) -> Dict[str, Any]:
        projects = ratings
        # Metrics that use weighted average (by ncloc)
        metrics_to_aggregate = [
            "coverage",
            "duplicated_lines_density",
            "reliability_rating",
            "security_rating",
            "maintainability_rating",
            "sqale_rating",
        ]
        rating_metrics = [
            "reliability_rating",
            "security_rating",
            "maintainability_rating",
            "sqale_rating",
        ]
        # Metrics that should be summed (not averaged) - these are counts
        sum_metrics = [
            "bugs",
            "code_smells",  # Moved here - should be summed, not averaged
            "sqale_index",  # Technical debt in minutes
            "duplicated_lines",
            "duplicated_blocks",
        ]

        total_ncloc = 0
        for _, metrics in projects.items():
            if "ncloc" in metrics:
                total_ncloc += float(metrics["ncloc"])

        aggregated = {
            "total_projects": len(projects),
            "ncloc": total_ncloc,
            "reliability_rating": {},
            "security_rating": {},
            "maintainability_rating": {},
            "sqale_rating": {},
        }

        # Aggregate sum metrics (bugs, technical debt, duplicated lines/blocks)
        for metric in sum_metrics:
            total_sum = 0
            for _, metrics in projects.items():
                if metric in metrics:
                    try:
                        total_sum += float(metrics[metric])
                    except (ValueError, TypeError):
                        pass
            aggregated[metric] = int(total_sum) if metric != "sqale_index" else total_sum

        # Convert sqale_index (minutes) to technical_debt (days) - 8 hour workday
        if "sqale_index" in aggregated:
            sqale_minutes = aggregated["sqale_index"]
            technical_debt_days = round(sqale_minutes / (60 * 8), 1)
            aggregated["technical_debt"] = f"{technical_debt_days} days"
            logger.info(f"=> Technical debt: {sqale_minutes} minutes = {technical_debt_days} days")

        for metric in metrics_to_aggregate:
            weighted_sum = 0
            for _, metrics in projects.items():
                if metric in metrics and "ncloc" in metrics:
                    project_ncloc = float(metrics["ncloc"])
                    if metric in rating_metrics:
                        val = metrics[metric]
                        if str(val).upper() in RATINGS_TO_SCORE_DICT:
                            metric_value = float(RATINGS_TO_SCORE_DICT[str(val).upper()])
                        else:
                            try:
                                val_num = float(val)
                                val_grade = SCORE_TO_RATINGS_DICT.get(int(val_num), "E")
                                metric_value = float(RATINGS_TO_SCORE_DICT[val_grade])
                            except Exception:
                                metric_value = 5.0
                    else:
                        metric_value = float(metrics[metric])

                    weighted_sum += (metric_value * project_ncloc)

            aggregated_value = weighted_sum / total_ncloc if total_ncloc > 0 else 0
            if metric in rating_metrics:
                aggregated["w_" + metric] = SCORE_TO_RATINGS_DICT.get(
                    round(aggregated_value), None
                )
            else:
                aggregated[metric] = round(aggregated_value, 1)

        for _, metrics in projects.items():
            for rating_metric in rating_metrics:
                if rating_metric in metrics:
                    val = metrics[rating_metric]
                    aggregated[rating_metric][val] = (
                        aggregated[rating_metric].get(val, 0) + 1
                    )

        if not aggregated.get("w_maintainability_rating") and aggregated.get("w_sqale_rating"):
            aggregated["w_maintainability_rating"] = aggregated["w_sqale_rating"]
            logger.info("=> Mapped w_sqale_rating → w_maintainability_rating for SFCC project")

        return aggregated

    # ============================================================
    # 1️⃣ Get Metric Ratings
    # ============================================================
    async def get_metric_ratings(self, data: SonarDataRatingInput) -> APIResponseModel:
        logger.info(f"=> Sonar Data Rating Input: {data}")

        from helper_methods import (
            check_for_project_name_mapping,
            count_severity_by_project,
            messaging_for_project_status,
        )

        user_provided_project_name = data.projectID
        logger.info(f"=> Received project name from tool call: {user_provided_project_name}")
        projectMapping = check_for_project_name_mapping(user_provided_project_name, "sonarqube")
        logger.info(f"=> Fuzzy matched to: {projectMapping.matchedProjectName}")

        if not projectMapping.projectNames:
            # Check if project was found but SonarQube is not configured
            if projectMapping.serviceNotConfigured and projectMapping.matchedProjectName:
                error_msg = f"The '{projectMapping.matchedProjectName}' project does not have SonarQube code quality monitoring configured. Please contact your team administrator to enable SonarQube integration for this project."
            else:
                error_msg = f"No valid project name mapping found for project name: {user_provided_project_name}"

            return APIResponseModel(
                status="error",
                errorMsg=error_msg,
                projectsData=None,
                totalProjectCount=0,
                issueCount=None,
                failedProjects=None,
                projectName_fromUser=user_provided_project_name,
                statusNExplanation=None,
            )

        special_projects = [
            "reading clubs online us",
            "reading clubs online ca",
            "aso",
            "tcb",
            "stored value",
            "classroom magazines",
        ]

        use_sfcc_api = any(sp.lower() in user_provided_project_name.lower() for sp in special_projects)
        if use_sfcc_api:
            self.BASE_URL = "https://sonarqube-sfcc.dev.apps.demo.tech/api"
            self.api_key = self.api_key_sfcc
            logger.info(f"=> [API SWITCH] Using SFCC SonarQube API at {self.BASE_URL}")
            logger.info(f"=> [API KEY CHECK] SFCC key present: {'Yes' if self.api_key_sfcc else 'No'}")
            logger.debug(f"[DEBUG] SFCC key (masked): {self.api_key_sfcc[:3]}***{self.api_key_sfcc[-3:] if self.api_key_sfcc else ''}")
            use_legacy_resources_api = True
        else:
            self.BASE_URL = "https://sonarqube.sts.demo.com/api"
            self.api_key = self.api_key_main   # ✅ reassign correct STS key
            logger.info(f"=> [API SWITCH] Using STS SonarQube API at {self.BASE_URL}")
            logger.info(f"=> [API KEY CHECK] STS key present: {'Yes' if self.api_key_main else 'No'}")
            logger.debug(f"[DEBUG] STS key (masked): {self.api_key_main[:3]}***{self.api_key_main[-3:] if self.api_key_main else ''}")
            use_legacy_resources_api = False

        logger.info(f"=> Mapped project name: {projectMapping.projectNames}")
        all_required_metric_keys = data.metricKeys

        if use_legacy_resources_api:
            default_metrics = "ncloc,coverage,code_smells,bugs,vulnerabilities,sqale_index,duplicated_lines_density"
            existing_metrics = data.metricKeys or ""
            for metric in default_metrics.split(","):
                if metric not in existing_metrics:
                    existing_metrics += f",{metric}"
            data.metricKeys = existing_metrics.strip(",")
            url = f"{self.BASE_URL}/resources?{urlencode({'resource': (projectMapping.projectNames or '').split(',')[0], 'metrics': data.metricKeys})}"
        else:
            # ✅ FIX: Use /measures/component endpoint (the correct SonarQube API)
            # Note: This endpoint only accepts ONE component at a time, so we loop through projects
            url = f"{self.BASE_URL}/measures/component"

        formatted_output = {}
        mapped_rating_metrics = [
            "reliability_rating",
            "security_rating",
            "sqale_rating",
            "maintainability_rating",
        ]

        if use_legacy_resources_api:
            # Legacy API - single request
            params = None
            logger.info(f"[REQUEST DEBUG] URL: {url}")
            logger.info(f"[REQUEST DEBUG] Using legacy /resources endpoint")
            logger.info(f"[REQUEST DEBUG] Timeout: {self.timeout}s | Retries: {self.max_retries}")

            data, _ = await self._make_request_async(
                method="GET",
                url=url,
                params=params,
                auth=HTTPBasicAuth(username=self.api_key, password=""),
            )

            logger.info("[RESPONSE DEBUG] Raw Sonar response received successfully.")
            logger.debug(f"[RESPONSE DEBUG] Response Data: {data}")

            measures_list = data if isinstance(data, list) else []
        else:
            # ✅ NEW: Modern API - loop through each project
            project_keys = [pk.strip() for pk in (projectMapping.projectNames or "").split(",") if pk.strip()]
            logger.info(f"[REQUEST DEBUG] Querying {len(project_keys)} projects individually")

            all_measures = []
            for project_key in project_keys:
                params = {"component": project_key, "metricKeys": data.metricKeys}

                logger.info(f"[REQUEST DEBUG] URL: {url}")
                logger.info(f"[REQUEST DEBUG] Params: {params}")
                logger.info(f"[REQUEST DEBUG] Timeout: {self.timeout}s | Retries: {self.max_retries}")

                try:
                    response_data, _ = await self._make_request_async(
                        method="GET",
                        url=url,
                        params=params,
                        auth=HTTPBasicAuth(username=self.api_key, password=""),
                    )

                    logger.info(f"[RESPONSE DEBUG] Raw Sonar response received for {project_key}")
                    logger.debug(f"[RESPONSE DEBUG] Response Data: {response_data}")

                    # Extract measures from component response
                    if isinstance(response_data, dict) and "component" in response_data:
                        component_data = response_data["component"]
                        measures = component_data.get("measures", [])

                        # Transform to the format expected by the parser
                        for measure in measures:
                            all_measures.append({
                                "component": component_data.get("key", project_key),
                                "metric": measure.get("metric"),
                                "value": measure.get("value"),
                            })

                        logger.info(f"[RESPONSE DEBUG] Extracted {len(measures)} measures for {project_key}")
                    else:
                        logger.warning(f"[RESPONSE DEBUG] Unexpected response format for {project_key}")

                except Exception as e:
                    logger.error(f"[REQUEST ERROR] Failed to fetch metrics for {project_key}: {e}")
                    continue

            measures_list = all_measures
            logger.info(f"[RESPONSE DEBUG] Total measures collected: {len(measures_list)}")

        for measure in measures_list:
            if use_legacy_resources_api:
                project = measure.get("key", "unknown_project")
                for metric in measure.get("msr", []):
                    metric_name = metric.get("key")
                    metric_value = metric.get("val")
                    if project not in formatted_output:
                        formatted_output[project] = {}
                    formatted_output[project][metric_name] = metric_value

                for rating_metric in ["reliability_rating", "security_rating", "maintainability_rating", "sqale_rating"]:
                    if rating_metric in formatted_output[project]:
                        val = formatted_output[project][rating_metric]
                        try:
                            num_val = int(float(val))
                            formatted_output[project][rating_metric] = SCORE_TO_RATINGS_DICT.get(num_val, val)
                        except Exception:
                            pass

                # ✅ New version — use sqale_rating directly if available
                sqale_keys = [m["key"] for m in measure.get("msr", [])]
                if "sqale_rating" in sqale_keys and formatted_output[project].get("sqale_rating"):
                    try:
                        val = formatted_output[project]["sqale_rating"]
                        num_val = float(val)
                        formatted_output[project]["sqale_rating"] = SCORE_TO_RATINGS_DICT.get(int(num_val), "E")
                        formatted_output[project]["maintainability_rating"] = SCORE_TO_RATINGS_DICT.get(int(num_val), "E")
                        logger.info(f"=> Using direct sqale_rating for {project}: {formatted_output[project]['sqale_rating']}")
                    except Exception as e:
                        logger.warning(f"Failed to process sqale_rating for {project}: {e}")

                continue

            project = measure["component"]
            metric = "maintainability_rating" if measure["metric"] == "sqale_rating" else measure["metric"]
            value = measure["value"]

            if project not in formatted_output:
                formatted_output[project] = {}

            if metric in mapped_rating_metrics:
                value_int = int(float(value))
                grade = SCORE_TO_RATINGS_DICT.get(value_int, None)
                formatted_output[project][metric] = grade
            else:
                formatted_output[project][metric] = value

        aggregated_result = self._aggregate_ratings(formatted_output)

        coverage_wording = """
        ### coverage:
        · Red: <50%
        · Yellow: 50–79%
        · Green: ≥80%
        """
        rating_wording = """
        · Red: D or E grade
        · Yellow: B or C grade
        · Green: A grade
        """

        status_array: List[StatusNExplanation] = []
        rating_metrics = [
            "w_reliability_rating",
            "w_security_rating",
            "w_sqale_rating",
            "w_maintainability_rating",
        ]

        for metricName, metricValue in aggregated_result.items():
            if metricName == "coverage" and "coverage" in all_required_metric_keys:
                if metricValue < 50:
                    status_color = "Red"
                elif metricValue < 80:
                    status_color = "Yellow"
                else:
                    status_color = "Green"
                status_array.append(
                    StatusNExplanation(status=status_color, metric_name=metricName, explanation=f"{metricName} is {metricValue}%. {coverage_wording}")
                )

            if metricName in rating_metrics:
                if metricValue:
                    if metricValue in ["D", "E"]:
                        color = "Red"
                    elif metricValue in ["B", "C"]:
                        color = "Yellow"
                    else:
                        color = "Green"
                    status_array.append(
                        StatusNExplanation(status=color, metric_name=metricName, grade=metricValue, explanation=f"{metricName} is {metricValue}. {rating_wording}")
                    )
                else:
                    status_array.append(
                        StatusNExplanation(status="Unknown", metric_name=metricName, explanation=f"{metricName} not available. {rating_wording}")
                    )

        logger.info("=> Metric Rating sending response")
        logger.info(f"=> Data: {formatted_output}")
        logger.info(f"=> Aggregated: {aggregated_result}")

        if "w_reliability_rating" in aggregated_result and isinstance(aggregated_result["w_reliability_rating"], (int, float)):
            numeric_value = int(aggregated_result["w_reliability_rating"])
            aggregated_result["w_reliability_rating"] = SCORE_TO_RATINGS_DICT.get(numeric_value, str(numeric_value))
        elif "reliability_rating" in aggregated_result and isinstance(aggregated_result["reliability_rating"], (int, float)):
            numeric_value = int(aggregated_result["reliability_rating"])
            aggregated_result["reliability_rating"] = SCORE_TO_RATINGS_DICT.get(numeric_value, str(numeric_value))

        logger.info(f"=> Aggregated result for app {user_provided_project_name}: {aggregated_result}")

        return APIResponseModel(
            status="success",
            projectsData=formatted_output,
            totalProjectCount=len((projectMapping.projectNames or '').split(",")),
            issueCount=IssuesCountNGroup(total_count_dict=aggregated_result, project_level_counts=None),
            failedProjects=None,
            projectName_fromUser=user_provided_project_name,
            statusNExplanation=status_array,
        )

    # ============================================================
    # 2️⃣ Get Vulnerabilities
    # ============================================================
    async def get_vulnerability(self, data: SonarDataInput) -> APIResponseModel:
        logger.info(f"=> Sonar Data: {data}")

        from helper_methods import (
            check_for_project_name_mapping,
            count_severity_by_project,
            messaging_for_project_status,
        )

        user_provided_project_name = data.projectID
        logger.info(f"=> Received project name from tool call: {user_provided_project_name}")
        projectMapping = check_for_project_name_mapping(user_provided_project_name, "sonarqube")
        logger.info(f"=> Fuzzy matched to: {projectMapping.matchedProjectName}")

        # ✅ Early exit if project has no SonarQube mapping (with explicit flag checks)
        if not projectMapping.projectNames:
            # ✅ Check if project was found but SonarQube is not configured
            if projectMapping.serviceNotConfigured and projectMapping.matchedProjectName:
                error_msg = f"The '{projectMapping.matchedProjectName}' project does not have SonarQube configured."
            else:
                error_msg = f"Project '{user_provided_project_name}' was not found in the project mapping."

            logger.warning(f"=> No SonarQube mapping found for project: {user_provided_project_name}")
            return APIResponseModel(
                status="error",
                errorMsg=error_msg,
                projectsData=None,
                totalProjectCount=0,
                issueCount=None,
                projectName_fromUser=user_provided_project_name,
                statusNExplanation=None,  # ✅ FIXED: Must be None for error responses
            )

        special_projects = [
            "reading clubs online us",
            "reading clubs online ca",
            "aso",
            "tcb",
            "stored value",
            "classroom magazines",
        ]

        use_sfcc_api = any(sp.lower() in user_provided_project_name.lower() for sp in special_projects)
        if use_sfcc_api:
            self.BASE_URL = "https://sonarqube-sfcc.dev.apps.demo.tech/api"
            self.api_key = self.api_key_sfcc
            logger.info(f"=> [API SWITCH] Using SFCC SonarQube API at {self.BASE_URL}")
            logger.info(f"=> [API KEY CHECK] SFCC key present: {'Yes' if self.api_key_sfcc else 'No'}")
            logger.debug(f"[DEBUG] SFCC key (masked): {self.api_key_sfcc[:3]}***{self.api_key_sfcc[-3:] if self.api_key_sfcc else ''}")
        else:
            self.BASE_URL = "https://sonarqube.sts.demo.com/api"
            self.api_key = self.api_key_main   # ✅ FIX: ensure STS key is restored
            logger.info(f"=> [API SWITCH] Using STS SonarQube API at {self.BASE_URL}")
            logger.info(f"=> [API KEY CHECK] STS key present: {'Yes' if self.api_key_main else 'No'}")
            logger.debug(f"[DEBUG] STS key (masked): {self.api_key_main[:3]}***{self.api_key_main[-3:] if self.api_key_main else ''}")


        logger.info(f"=> Mapped project name: {projectMapping.projectNames}")

        issueType = data.issueType.upper()
        severities = data.severities.upper()
        statuses = data.statuses.upper()
        createdAfter = data.createdAfter
        createdBefore = data.createdBefore

        url = f"{self.BASE_URL}/issues/search"
        logger.info(f"[REQUEST DEBUG] URL: {url}")
        logger.info(f"[REQUEST DEBUG] issueType={issueType}, severities={severities}, statuses={statuses}")
        logger.info(f"[REQUEST DEBUG] createdAfter={createdAfter}, createdBefore={createdBefore}")

        # ======================================================
# ✅ Improved Pagination Logic (Supports SFCC + STS)
# ======================================================
        all_defects = []
        page = 1
        page_size = 500
        total = None

        while True:
            params = {
                "componentKeys": projectMapping.projectNames,
                "types": issueType,
                "severities": severities,
                "statuses": statuses,
                "createdAfter": createdAfter,
                "createdBefore": createdBefore,
                "s": "CREATION_DATE",
                "asc": "false",
                "p": page,
                "ps": page_size,
            }

            # ✅ Only include resolved=no for SFCC instance (newer Sonar)
            if "sfcc" in self.BASE_URL.lower():
                params["resolved"] = "no"

            logger.info(f"[PAGE DEBUG] Fetching page {page} (page_size={page_size})")

            data, _ = await self._make_request_async(
                method="GET",
                url=url,
                params=params,
                auth=HTTPBasicAuth(username=self.api_key, password=""),
            )

            if total is None:
                total = (data.get("paging") or {}).get("total", len(data.get("issues", [])))
                logger.info(f"Total issues to retrieve: {total}")

            defects = data.get("issues", [])
            all_defects.extend(defects)
            logger.info(f"Fetched {len(defects)} issues (cumulative={len(all_defects)})")

            # ✅ Exit condition
            if len(defects) < page_size or len(all_defects) >= total:
                logger.info("[PAGE DEBUG] Reached last page or total complete.")
                break

            page += 1


        if not all_defects:
            return APIResponseModel(
                status="success",
                projectsData=None,
                totalProjectCount=len((projectMapping.projectNames or '').split(",")),
                issueCount=None,
                failedProjects=None,
                projectName_fromUser=user_provided_project_name,
                statusNExplanation=[
                    StatusNExplanation(
                        status="Green",
                        explanation=messaging_for_project_status(
                            "Green", user_provided_project_name, "SONARQUBE", 0
                        ),
                    )
                ],
            )

        grouped = {}
        for issue in all_defects:
            project = issue.get("project", "UNKNOWN_PROJECT")
            severity = issue.get("severity", "UNKNOWN_SEVERITY").lower()
            grouped.setdefault(project, {}).setdefault(severity, {"issues": []})
            grouped[project][severity]["issues"].append(
                {
                    "key": issue.get("key"),
                    "severity": severity,
                    "component": issue.get("component"),
                    "message": issue.get("message"),
                    "type": issue.get("type"),
                    "resolution": issue.get("resolution", "NONE"),
                    "creationDate": issue.get("creationDate"),
                    "line": issue.get("line"),
                    "rule": issue.get("rule"),
                    "author": issue.get("author"),
                    "tags": issue.get("tags", []),
                    "status": issue.get("status", "UNKNOWN_STATUS"),
                }
            )

        count_dict = count_severity_by_project(grouped)
        status = "Green"
        issue_count = 0

        # Use shared safe_int from helper_methods (handles NaN/Infinity)
        blocker_count = safe_int(count_dict.total_count_dict.get("blocker", 0))
        critical_count = safe_int(count_dict.total_count_dict.get("critical", 0))
        major_count = safe_int(count_dict.total_count_dict.get("major", 0))
        high_count = safe_int(count_dict.total_count_dict.get("high", 0))

        if blocker_count > 0 or critical_count > 0:
            issue_count = blocker_count + critical_count
            status = "Red"
        elif major_count >= 1 or high_count >= 1:
            issue_count = major_count + high_count
            status = "Yellow"

        explanation = messaging_for_project_status(status, user_provided_project_name, "SONARQUBE", issue_count)

        return APIResponseModel(
            status="success",
            projectsData=grouped,
            totalProjectCount=len((projectMapping.projectNames or '').split(",")),
            issueCount=count_dict,
            failedProjects=None,
            projectName_fromUser=user_provided_project_name,
            statusNExplanation=[StatusNExplanation(status=status, explanation=explanation)],
        )