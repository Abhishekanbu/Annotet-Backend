#Final
import os, time, threading, asyncio
from typing import Dict, List, Optional, Tuple, Any
from datetime import datetime, timedelta, timezone
import logging
import requests
from requests.adapters import HTTPAdapter
from requests.auth import HTTPBasicAuth
from urllib3.util.retry import Retry

from pydantic import BaseModel, Field
from pydantic.config import ConfigDict
from pydantic.functional_validators import model_validator

from helper_methods import check_for_project_name_mapping, count_severity_by_project, safe_int
from api.schema import APIResponseModel, IssuesCountNGroup, StatusNExplanation
from api.base_api import BaseAPIClient


# ---------------- Logging ----------------
logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

# ---------------- Configuration ----------------
SNOW_INSTANCE_URL = os.getenv("SNOW_INSTANCE_URL", "").rstrip("/")
SNOW_USERNAME = os.getenv("SNOW_USERNAME", "")
SNOW_PASSWORD = os.getenv("SNOW_PASSWORD", "")
OAUTH_TOKEN = os.getenv("SNOW_ACCESS_TOKEN", "")

SNOW_OAUTH_TOKEN_URL = os.getenv("SNOW_OAUTH_TOKEN_URL", "")
SNOW_CLIENT_ID = os.getenv("SNOW_CLIENT_ID", "")
SNOW_CLIENT_SECRET = os.getenv("SNOW_CLIENT_SECRET", "")
SNOW_OAUTH_SCOPE = os.getenv("SNOW_OAUTH_SCOPE", "")

PAGE_LIMIT = 5000
CHANGE_APP_FIELDS = ["u_application", "business_service", "service_offering", "application"]

if not SNOW_INSTANCE_URL:
    raise RuntimeError("SNOW_INSTANCE_URL must be set")

# ---------------- Input Schema ----------------
class ServiceNowDataInput(BaseModel):
    projectID: str = Field(description="Project Name or ID for which to get the incident summary.")
    created_after: Optional[str] = Field(default=None, description="Created after datetime (YYYY-MM-DD HH:MM:SS)")
    created_before: Optional[str] = Field(default=None, description="Created before datetime (YYYY-MM-DD HH:MM:SS)")

    model_config = ConfigDict(extra="ignore")

    @model_validator(mode="after")
    def check_model(self) -> "ServiceNowDataInput":
        if not self.created_before:
            self.created_before = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")

        if not self.created_after:
            dt = datetime.strptime(self.created_before, "%Y-%m-%d %H:%M:%S")
            new_dt = dt - timedelta(days=30)
            self.created_after = new_dt.strftime("%Y-%m-%d %H:%M:%S")

        return self

# ---------------- Session + Auth ----------------
def _session() -> requests.Session:
    s = requests.Session()
    retry = Retry(total=4, backoff_factor=0.6, status_forcelist=(429, 500, 502, 503, 504))
    adapter = HTTPAdapter(max_retries=retry, pool_maxsize=20)
    s.mount("https://", adapter)
    s.mount("http://", adapter)
    return s

SESSION = _session()

class TokenManager:
    def __init__(self):
        self._lock = threading.Lock()
        self._token: Optional[str] = None
        self._refresh_token: Optional[str] = None
        self._expires_at: float = 0.0

    def _needs_refresh(self) -> bool:
        return not self._token or (time.time() + 60) >= self._expires_at

    def _password_grant(self) -> None:
        data = {
            "grant_type": "password",
            "client_id": SNOW_CLIENT_ID,
            "client_secret": SNOW_CLIENT_SECRET,
            "username": SNOW_USERNAME,
            "password": SNOW_PASSWORD,
        }
        if SNOW_OAUTH_SCOPE:
            data["scope"] = SNOW_OAUTH_SCOPE

        r = SESSION.post(SNOW_OAUTH_TOKEN_URL, data=data, timeout=60)
        if r.status_code >= 400:
            raise RuntimeError(f"OAuth token error {r.status_code}: {r.text[:400]}")

        body = r.json()
        self._token = body.get("access_token")
        self._refresh_token = body.get("refresh_token")
        # Safely convert expires_in to int - API may return string or number
        try:
            expires_in = int(float(body.get("expires_in", 0) or 0))
        except (ValueError, TypeError):
            expires_in = 0
        self._expires_at = time.time() + max(30, expires_in)

    def _refresh_grant(self) -> None:
        if not self._refresh_token:
            self._password_grant()
            return

        data = {
            "grant_type": "refresh_token",
            "client_id": SNOW_CLIENT_ID,
            "client_secret": SNOW_CLIENT_SECRET,
            "refresh_token": self._refresh_token,
        }
        r = SESSION.post(SNOW_OAUTH_TOKEN_URL, data=data, timeout=60)
        if r.status_code >= 400:
            logger.warning("Refresh token failed, falling back to password grant.")
            self._password_grant()
            return

        body = r.json()
        self._token = body.get("access_token")
        self._refresh_token = body.get("refresh_token") or self._refresh_token
        # Safely convert expires_in to int - API may return string or number
        try:
            expires_in = int(float(body.get("expires_in", 0) or 0))
        except (ValueError, TypeError):
            expires_in = 0
        self._expires_at = time.time() + max(30, expires_in)

    def get_token(self) -> str:
        if OAUTH_TOKEN:
            return OAUTH_TOKEN
        if not SNOW_OAUTH_TOKEN_URL:
            return ""

        with self._lock:
            if self._needs_refresh():
                if self._refresh_token:
                    self._refresh_grant()
                else:
                    self._password_grant()
            return self._token or ""

TOKEN_MANAGER = TokenManager()

def _headers() -> Dict[str, str]:
    h = {"Accept": "application/json"}
    tok = TOKEN_MANAGER.get_token()
    if tok:
        h["Authorization"] = f"Bearer {tok}"
    return h

def _auth():
    tok = TOKEN_MANAGER.get_token()
    if tok:
        return None
    if SNOW_USERNAME and SNOW_PASSWORD:
        return (SNOW_USERNAME, SNOW_PASSWORD)
    return None

def _get_with_retry(url: str, params: Dict[str, str]) -> requests.Response:
    r = SESSION.get(url, headers=_headers(), params=params, auth=_auth(), timeout=60)
    if r.status_code >= 400:
        raise RuntimeError(f"ServiceNow error {r.status_code}: {r.text[:400]}")
    return r

BASE_FIELDS = [
    "sys_id", "number", "state", "priority", "opened_at", "closed_at",
    "sys_created_on", "short_description", "description"
]

def _norm(v):
    if isinstance(v, dict):
        return v.get("display_value") or v.get("value") or ""
    if v is None:
        return ""
    return str(v)
def _coalesce(row: Dict, candidates: List[str]) -> str:
    for f in candidates:
        if f in row:
            val = _norm(row.get(f))
            if val:
                return val
    return ""

# ---------------- CMDB Field Map ----------------
APP_CI_OUTPUT_MAP: Dict[str, List[str]] = {
    "Name": ["name"],
    "Class": ["sys_class_name"],
    "Install Status": ["install_status"],
    "Data Hosting": ["u_data_hosting"],
    "App Owner": ["managed_by"],  # ✅ fixed to use only managed_by
    "Business Owner": ["u_business_owner"],
    "Business Contacts": ["u_business_contacts"],
    "Program Lead": ["u_program_lead"],
    "Application Criticality": ["u_application_criticality"],
    "Business Criticality": ["u_business_critcality"],
    "Application Domain": ["u_application_domain"],
    "Data Classification": ["u_data_classification"],
    "STS Asset Name": ["u_sts_asset_name"],
    "STS Sponsor": ["u_sts_sponsor"],
    "LOB": ["u_lob"],
    "Short description": ["short_description"],
    "Created by": ["sys_created_by"],
    "Created": ["sys_created_on"],
    "Updated by": ["sys_updated_by"],
    "Updated": ["sys_updated_on"],
}

APP_CI_ALL_FIELDS: List[str] = sorted({f for lst in APP_CI_OUTPUT_MAP.values() for f in lst})



# ---------------- Client ----------------
class ServiceNowClient(BaseAPIClient):
    def __init__(self, api_key: str = "", timeout: int = 30, max_retries: int = 3):
        # ✅ FIX: Increased timeout from 10s to 30s for slow ServiceNow CMDB API
        super().__init__(api_key, timeout, max_retries)

    def _paginate(self, table: str, params: Dict[str, str]) -> List[Dict]:
        url = f"{SNOW_INSTANCE_URL}/api/now/table/{table}"
        all_rows: List[Dict] = []
        offset = 0
        limit = int(params.get("sysparm_limit", PAGE_LIMIT))

        while True:
            local = dict(params)
            local["sysparm_limit"] = str(limit)
            local["sysparm_offset"] = str(offset)
            local.setdefault("sysparm_display_value", "true")

            r = _get_with_retry(url, local)
            rows = r.json().get("result", [])
            all_rows.extend(rows)

            if len(rows) < limit:
                break
            offset += limit
            time.sleep(0.05)

        return all_rows

    # -------- Incidents --------
    async def get_active_incidents(self, inputData: ServiceNowDataInput):
        projectMapping = check_for_project_name_mapping(inputData.projectID, "servicenow")

        # ✅ NEW: Add error handling consistent with other ServiceNow methods
        if not projectMapping.projectNames:
            if projectMapping.serviceNotConfigured and projectMapping.matchedProjectName:
                error_msg = f"The '{projectMapping.matchedProjectName}' project does not have ServiceNow configured."
            else:
                error_msg = f"Project '{inputData.projectID}' was not found in the project mapping."

            return APIResponseModel(
                status='error',
                errorMsg=error_msg,
                projectsData=None,
                totalProjectCount=0,
                issueCount=None,
                projectName_fromUser=inputData.projectID,
                statusNExplanation=None,
            )

        if projectMapping and projectMapping.projectNames:
            valid_project_list = [t.strip().lower() for t in projectMapping.projectNames.split(",") if t.strip()]
            logger.info(f"Using mapped ServiceNow applications for '{inputData.projectID}': {valid_project_list}")
        else:
            valid_project_list = [inputData.projectID.strip().lower()]
            logger.info(f"No mapping found, using raw input: {valid_project_list}")

        created_after = inputData.created_after
        created_before = inputData.created_before

        incident_app_fields = list(dict.fromkeys(CHANGE_APP_FIELDS + ["cmdb_ci"]))
        fields = ",".join(dict.fromkeys(BASE_FIELDS + incident_app_fields))

        # build OR query
        snow_query = f"active=true^sys_created_on>{created_after}^sys_created_on<{created_before}"
        if valid_project_list:
            app_conditions = [f"u_applicationLIKE{app}" for app in valid_project_list]
            snow_query += "^(" + "^OR".join(app_conditions) + ")"

        # 🔥 Run sync pagination in thread pool to avoid blocking event loop
        loop = asyncio.get_event_loop()
        rows = await loop.run_in_executor(
            None,
            self._paginate,
            "incident",
            {
                "sysparm_query": snow_query,
                "sysparm_fields": fields,
                "sysparm_display_value": "all",
            }
        )

        records: List[Dict] = []
        for r in rows:
            app_name = None
            for fname in incident_app_fields:
                v = r.get(fname)
                if isinstance(v, dict):
                    disp = (v.get("display_value") or v.get("value") or "").strip()
                    if disp:
                        app_name = disp
                        break
                elif isinstance(v, str) and v.strip():
                    app_name = v.strip()
                    break

            # fuzzy match to mapping
            if projectMapping and projectMapping.projectNames:
                app_norm = (app_name or "").lower()
                if not any(valid in app_norm for valid in valid_project_list):
                    continue

            records.append({
                "number": _norm(r.get("number")),
                "priority": _norm(r.get("priority")),
                "state": _norm(r.get("state")),
                "opened_at": _norm(r.get("opened_at")),
                "closed_at": _norm(r.get("closed_at")),
                "sys_created_on": _norm(r.get("sys_created_on")),
                "short_description": _norm(r.get("short_description")),
                "description": _norm(r.get("description")),
                "application_name": app_name or "Unknown",
            })

        return {"records": records}

    async def get_incident_summary_by_application(self, inputData: ServiceNowDataInput):
        logger.info(f"=> Got input data ServiceNow: {inputData}")
        projectMapping = check_for_project_name_mapping(inputData.projectID, "servicenow")
        if not projectMapping.projectNames:
            # Check if project was found but ServiceNow is not configured
            if projectMapping.serviceNotConfigured and projectMapping.matchedProjectName:
                error_msg = f"The '{projectMapping.matchedProjectName}' project does not have ServiceNow change management configured. Please contact your team administrator to enable ServiceNow integration for this project."
            else:
                error_msg = f"No valid project name mapping found for project name: {inputData.projectID}"

            return APIResponseModel(
                status='error',
                errorMsg=error_msg,
                projectsData=None,
                totalProjectCount=0,
                issueCount=None,
                failedProjects=None,
                projectName_fromUser=inputData.projectID,
                statusNExplanation=None
            )

        incidents_payload = await self.get_active_incidents(inputData)
        records = incidents_payload.get("records", [])

        # pre-seed with all apps
        if projectMapping and projectMapping.projectNames:
            valid_project_list = [t.strip().lower() for t in projectMapping.projectNames.split(",") if t.strip()]
            summary: Dict[str, Dict[str, int]] = {
                app: {"total": 0, "p1": 0, "p2": 0, "p3": 0, "p4": 0, "p5": 0}
                for app in valid_project_list
            }
        else:
            summary: Dict[str, Dict[str, int]] = {}

        total_count_dict = {
            "p1": 0, "p2": 0, "p3": 0, "p4": 0, "p5": 0
        }
        for r in records:
            app_name = (r.get("application_name") or "").strip().lower()
            prio = (r.get("priority") or "").lower()

            logger.info(prio)

            # fuzzy map back
            matched_app = next((a for a in summary if a in app_name), app_name)

            if matched_app not in summary:
                summary[matched_app] = {"total": 0, "p1": 0, "p2": 0, "p3": 0, "p4": 0, "p5": 0}

            summary[matched_app]["total"] += 1
            if "1" in prio: 
                total_count_dict["p1"] += 1
                summary[matched_app]["p1"] += 1
            elif "2" in prio: 
                total_count_dict["p2"] += 1
                summary[matched_app]["p2"] += 1
            elif "3" in prio: 
                total_count_dict["p3"] += 1
                summary[matched_app]["p3"] += 1
            elif "4" in prio: 
                total_count_dict["p4"] += 1
                summary[matched_app]["p4"] += 1
            elif "5" in prio: 
                total_count_dict["p5"] += 1
                summary[matched_app]["p5"] += 1

        count_dict = IssuesCountNGroup(
            total_count_dict=total_count_dict,
            project_level_counts={
                tok: {k: v for k, v in summary[tok].items() if k != "total"} for tok in summary
            }
        )


        status = 'Green'
        count_of_issues= 0
        status_explanation = "There are currently no P1 or P2 active incidents"

        # Use shared safe_int from helper_methods (handles NaN/Infinity)
        p1_count = safe_int(count_dict.total_count_dict.get('p1', 0))
        p2_count = safe_int(count_dict.total_count_dict.get('p2', 0))
        p3_count = safe_int(count_dict.total_count_dict.get('p3', 0))

        if p1_count > 0:
            count_of_issues = p1_count
            status = 'Red'
            status_explanation = f"There is currently {count_of_issues} P1 major outage incident active"
        elif p2_count > 0 or p3_count > 0:
            count_of_issues = p2_count + p3_count
            status = 'Yellow'
            status_explanation = f"There is currently {count_of_issues} P2 major outage incident active"
        else:
            status = 'Green'

    
        return APIResponseModel(
            status='success',
            projectsData=summary,
            totalProjectCount=len(summary),
            issueCount=count_dict,
            failedProjects=None,
            projectName_fromUser=inputData.projectID,
            statusNExplanation=[StatusNExplanation(status=status, explanation=status_explanation)]
        )

    # -------- Change Requests --------
    async def get_change_summary_by_application(
        self, inputData: ServiceNowDataInput, emergency_only: bool = False
    ):
        logger.info(f"=> Got input data for ServiceNow Change Requests: {inputData}")
        projectMapping = check_for_project_name_mapping(inputData.projectID, "servicenow")
        if not projectMapping.projectNames:
            # Check if project was found but ServiceNow is not configured
            if projectMapping.serviceNotConfigured and projectMapping.matchedProjectName:
                error_msg = f"The '{projectMapping.matchedProjectName}' project does not have ServiceNow change management configured. Please contact your team administrator to enable ServiceNow integration for this project."
            else:
                error_msg = f"No valid project name mapping found for project name: {inputData.projectID}"

            return APIResponseModel(
                status='error',
                errorMsg=error_msg,
                projectsData=None,
                totalProjectCount=0,
                issueCount=None,
                failedProjects=None,
                projectName_fromUser=inputData.projectID,
                statusNExplanation=None
            )

        if projectMapping and projectMapping.projectNames:
            valid_project_list = [t.strip().lower() for t in projectMapping.projectNames.split(",") if t.strip()]
        else:
            valid_project_list = [inputData.projectID.strip().lower()]

        change_app_fields = list(dict.fromkeys(CHANGE_APP_FIELDS + ["cmdb_ci"]))
        fields = ",".join(dict.fromkeys(BASE_FIELDS + change_app_fields))

        snow_query = f"sys_created_on>{inputData.created_after}^sys_created_on<{inputData.created_before}"
        if emergency_only:
            snow_query += "^type=emergency_new"

        if valid_project_list:
            app_conditions = [f"u_applicationLIKE{app}" for app in valid_project_list]
            snow_query += "^(" + "^OR".join(app_conditions) + ")"

        rows = self._paginate(
            "change_request",
            {
                "sysparm_query": snow_query + "^ORDERBYsys_created_on",
                "sysparm_fields": fields,
                "sysparm_display_value": "all",
            },
        )

        records: List[Dict] = []
        for row in rows:
            app_name = None
            for fname in change_app_fields:
                v = row.get(fname)
                if isinstance(v, dict):
                    disp = (v.get("display_value") or v.get("value") or "").strip()
                    if disp:
                        app_name = disp
                        break
                elif isinstance(v, str) and v.strip():
                    app_name = v.strip()
                    break

            app_norm = (app_name or "").lower()
            if any(valid in app_norm for valid in valid_project_list):
                records.append({
                    "number": _norm(row.get("number")),
                    "state": _norm(row.get("state")),
                    "application_name": app_name or "Unknown",
                })

        logger.info(f"=> Total change requests after filtering: {len(records)}")

        # pre-seed output
        summary: Dict[str, List[Dict]] = {app: [] for app in valid_project_list}
        for rec in records:
            matched_app = next((a for a in summary if a in (rec.get("application_name") or '').lower()), None)
            if matched_app:
                summary[matched_app].append(rec)

        total_change_requests = 0
        project_count_dct = {}
        for app in summary:
            total_change_requests += len(summary[app])
            project_count_dct[app] = len(summary[app])

        issue_count = {
            "total_count_dict": {'total_change_requests': total_change_requests},
            "project_level_counts": project_count_dct,
        }

        logger.info(f"=> Final change request summary: {issue_count}")

        # Determine status based on emergency change request count
        if emergency_only:
            if total_change_requests == 0:
                status = 'Green'
                status_explanation = "No emergency change requests found in the specified time period"
            elif total_change_requests <= 2:
                status = 'Yellow'
                status_explanation = f"There are {total_change_requests} emergency change request(s) in the specified time period, indicating some urgent changes were required"
            else:
                status = 'Red'
                status_explanation = f"There are {total_change_requests} emergency change requests in the specified time period, indicating frequent urgent changes which may signal instability"
        else:
            # For regular (non-emergency) change requests, status is informational
            status = 'Green'
            status_explanation = f"Found {total_change_requests} change request(s) in the specified time period"

        return APIResponseModel(
            status="success",
            projectsData=summary,
            totalProjectCount=len(summary),
            issueCount=issue_count,
            failedProjects=None,
            projectName_fromUser=inputData.projectID,
            statusNExplanation=[StatusNExplanation(status=status, explanation=status_explanation)]
        )

    # -------- CMDB --------
    async def get_cmdb_application_summary(self, inputData: ServiceNowDataInput):
        """
        Fetch CMDB application metadata for the given ServiceNow application name(s).
        Returns ownership, classification, and operational context details.
        """
        logger.info(f"=> Got input data for CMDB Application: {inputData}")

        user_provided_project_name = inputData.projectID
        projectMapping = check_for_project_name_mapping(user_provided_project_name, 'servicenow')

        # ------------------------------------------------------------------
        # Validate mapping
        # ------------------------------------------------------------------
        if not projectMapping.projectNames:
            # Check if project was found but ServiceNow is not configured
            if projectMapping.serviceNotConfigured and projectMapping.matchedProjectName:
                error_msg = f"The '{projectMapping.matchedProjectName}' project does not have ServiceNow CMDB configured. Please contact your team administrator to enable ServiceNow integration for this project."
            else:
                error_msg = f"No valid project name mapping found for project name: {inputData.projectID}"

            return APIResponseModel(
                status='error',
                errorMsg=error_msg,
                projectsData=None,
                totalProjectCount=0,
                issueCount=None,
                failedProjects=None,
                projectName_fromUser=inputData.projectID,
                statusNExplanation=None
            )

        valid_project_list = [a.strip().lower() for a in (projectMapping.projectNames or "").split(',') if a.strip()]
        url = f"{SNOW_INSTANCE_URL}/api/now/table/cmdb_ci_appl"

        # ------------------------------------------------------------------
        # Fetch CMDB data for each mapped application
        # ------------------------------------------------------------------
        all_results: List[Dict[str, Any]] = []
        for app_name in valid_project_list:
            # Step 1: Try exact match first
            params = {
                "sysparm_query": f"name={app_name}",
                "sysparm_fields": ",".join(dict.fromkeys(["sys_id"] + APP_CI_ALL_FIELDS)),
                "sysparm_limit": "1",
                "sysparm_display_value": "all",
            }

            logger.debug(f"Fetching CMDB details (exact match) for app: {app_name}")
            data, err = await self._make_request_async(
                method="GET",
                url=url,
                params=params,
                auth=HTTPBasicAuth(username=SNOW_USERNAME, password=self.api_key)
            )

            # ✅ FIX: Check for None before calling .get() to prevent NoneType error
            if data is None:
                logger.warning(f"ServiceNow CMDB API returned no data for app: {app_name} (error: {err})")
                continue  # Skip this app, try the next one

            results = data.get("result", [])

            # Step 2: Fallback to LIKE if exact match found nothing
            if not results:
                logger.debug(f"No exact match found for {app_name}, retrying with LIKE query.")
                params["sysparm_query"] = f"nameLIKE{app_name}"
                data, err = await self._make_request_async(
                    method="GET",
                    url=url,
                    params=params,
                    auth=HTTPBasicAuth(username=SNOW_USERNAME, password=self.api_key)
                )
                # ✅ FIX: Check for None on fallback query too
                if data is None:
                    logger.warning(f"ServiceNow CMDB LIKE query returned no data for app: {app_name} (error: {err})")
                    continue
                results = data.get("result", [])

            all_results.extend(results)

        logger.info(f"=> Total CMDB applications fetched: {len(all_results)}")

        # ------------------------------------------------------------------
        # ✅ NEW: Return error if no CMDB data found
        # ------------------------------------------------------------------
        if not all_results:
            logger.warning(f"=> No CMDB metadata found for project: {user_provided_project_name}")
            return APIResponseModel(
                status='error',
                errorMsg=f"No CMDB metadata found for '{user_provided_project_name}'. The application may not exist in ServiceNow CMDB or the configured name may be incorrect.",
                projectsData=None,
                totalProjectCount=0,
                issueCount=None,
                projectName_fromUser=user_provided_project_name,
                statusNExplanation=[StatusNExplanation(
                    status="Unknown",
                    explanation=f"No CMDB application records found matching '{projectMapping.projectNames}'"
                )],
            )

        # ------------------------------------------------------------------
        # Normalize and map fields
        # ------------------------------------------------------------------
        records: Dict[str, Dict[str, str]] = {}
        for row in all_results:
            app_name = _coalesce(row, ["name"])
            rec: Dict[str, str] = {}

            for label, candidates in APP_CI_OUTPUT_MAP.items():
                rec[label] = _coalesce(row, candidates)

            # Debugging confirmation for owner mapping
            logger.debug(f"✅ Extracted for {app_name}: App Owner → {rec.get('App Owner')}")

            if app_name:
                records[app_name.lower()] = rec

        # ------------------------------------------------------------------
        # Pre-seed missing applications
        # ------------------------------------------------------------------
        for app in valid_project_list:
            if app not in records:
                records[app] = {}

        logger.info(f"=> Final CMDB summary prepared for {len(records)} applications.")

        # ------------------------------------------------------------------
        # Determine status based on CMDB health indicators
        # ------------------------------------------------------------------
        operational_status = None
        owners_missing = 0
        total_apps_with_data = 0

        for app_name, rec in records.items():
            if rec:  # Non-empty record
                total_apps_with_data += 1

                # Check Install Status for operational state
                install_status = (rec.get('Install Status') or '').lower()
                if install_status:
                    # Track the most concerning status
                    if install_status in ['retired', 'retiring']:
                        operational_status = install_status
                    elif install_status in ['at risk', 'critical'] and operational_status not in ['retired', 'retiring']:
                        operational_status = install_status
                    elif not operational_status:
                        operational_status = install_status

                # Check ownership completeness
                for field in ['App Owner', 'Business Owner']:
                    if not rec.get(field):
                        owners_missing += 1

        # Status determination based on CMDB health
        if operational_status in ['retired', 'retiring']:
            status = 'Red'
            status_explanation = f"Application status is '{operational_status}' - requires immediate attention"
        elif operational_status in ['at risk', 'critical'] or owners_missing >= 2:
            # Fixed threshold: 2+ missing ownership fields = Yellow
            # (was comparing owners_missing to apps count, which didn't make sense)
            status = 'Yellow'
            status_explanation = f"Application has warnings: status '{operational_status or 'Unknown'}', {owners_missing} ownership fields missing"
        elif total_apps_with_data == 0:
            # ✅ CHANGED: Return error with NA status when no usable data found
            logger.warning(f"=> CMDB returned results but no usable metadata for: {user_provided_project_name}")
            return APIResponseModel(
                status='error',
                errorMsg=f"No usable CMDB metadata found for '{user_provided_project_name}'. The CMDB records may be incomplete.",
                projectsData=None,
                totalProjectCount=0,
                issueCount=None,
                projectName_fromUser=user_provided_project_name,
                statusNExplanation=[StatusNExplanation(
                    status="Unknown",
                    explanation="CMDB records exist but contain no usable metadata"
                )],
            )
        else:
            status = 'Green'
            status_explanation = f"CMDB metadata healthy: {total_apps_with_data} application(s) with operational status '{operational_status or 'Installed'}'"

        # ------------------------------------------------------------------
        # Build final response
        # ------------------------------------------------------------------
        return APIResponseModel(
            status="success",
            projectsData=records if records else None,
            totalProjectCount=len(valid_project_list),
            issueCount=None,
            failedProjects=None,
            projectName_fromUser=user_provided_project_name,
            statusNExplanation=[StatusNExplanation(
                status=status,
                explanation=status_explanation
            )]
        )
