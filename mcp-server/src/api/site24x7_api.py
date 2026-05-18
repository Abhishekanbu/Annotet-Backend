# ===========================
# src/api/server_site24x7.py
# Extended for Tagwise 30-Day Reports (Project-aware)
# ===========================

import logging
import requests
import json
from datetime import datetime
from typing import Any, Dict, Optional, List, Tuple

from api.base_api import BaseAPIClient
from api.schema import (
    APIResponseModel,
    StatusNExplanation,
    IssuesCountNGroup,
)
from helper_methods import check_for_project_name_mapping, safe_float
from settings import app_settings

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)


class Site24x7Client(BaseAPIClient):
    BASE_URL = "https://www.site24x7.com/api"

    def __init__(self, access_token: str = "", timeout: int = 10, max_retries: int = 2):
        super().__init__(access_token or "DUMMY_TOKEN", timeout, max_retries)
        # Note: Token will auto-refresh on first API call if not provided

    # -------------------------
    # Auth & headers
    # -------------------------
    def _get_default_headers(self) -> Dict:
        return {
            "Authorization": f"Zoho-oauthtoken {self.api_key}",
            "Accept": "application/json; version=2.0",
            "Content-Type": "application/json",
        }

    async def _refresh_access_token(self) -> Optional[str]:
        refresh_url = app_settings.site24x7_oauth_token_url
        payload = {
            "refresh_token": app_settings.site24x7_refresh_token.get_secret_value(),
            "client_id": app_settings.site24x7_client_id,
            "client_secret": app_settings.site24x7_client_secret.get_secret_value(),
            "grant_type": "refresh_token",
        }
        try:
            # Use AsyncHTTPClient directly for form-encoded OAuth token refresh
            from api.async_http import AsyncHTTPClient
            data = await AsyncHTTPClient.request(
                method="POST",
                url=refresh_url,
                data=payload  # Form-encoded data for OAuth
            )
            if data:
                token = data.get("access_token")
                if token:
                    logger.info("✅ Site24x7 access token refreshed successfully.")
                    self.api_key = token
                    return token
            logger.error(f"❌ Failed to refresh token: no access_token in response")
        except Exception as e:
            logger.exception(f"Exception during token refresh: {e}")
        return None

    async def _safe_request(self, method: str, url: str, **kwargs) -> Tuple[Optional[Dict], Optional[str]]:
        data, error = await self._make_request_async(method, url, **kwargs)
        if error and any(k in str(error) for k in ["Invalid OAuth", "401"]):
            logger.warning("⚠️ Token expired, refreshing and retrying...")
            new_token = await self._refresh_access_token()
            if new_token:
                headers = self._get_default_headers()
                data, error = await self._make_request_async(method, url, headers=headers)

        if isinstance(data, str):
            try:
                data = json.loads(data)
            except Exception:
                logger.error(f"❌ Invalid JSON response from Site24x7: {data[:200]}")
                return None, "Invalid JSON format"

        if data and not isinstance(data, dict):
            logger.error(f"❌ Unexpected response type from Site24x7: {type(data)}")
            return None, "Invalid response type"

        return data, error

    # ======================================================
    # TAGWISE MONTHLY SUMMARY (PAST 30 DAYS) - PROJECT-AWARE
    # ======================================================
    async def get_tagwise_monthly_summary(self, project_name: Optional[str] = None) -> APIResponseModel:
        logger.info(f"=> Fetching Site24x7 30-day summary (project_name={project_name})")

        # Step 1: Get all tags
        tags_url = f"{self.BASE_URL}/tags"
        tags_data, error = await self._safe_request("GET", tags_url, headers=self._get_default_headers())
        if error or not tags_data:
            return APIResponseModel(
                status="error",
                projectName_fromUser=project_name or "",
                statusNExplanation=[
                    StatusNExplanation(status="Unknown", explanation=f"Failed to fetch tags: {error}")
                ],
            )

        tags = tags_data.get("data", []) or []
        logger.info(f"=> Found {len(tags)} total tags")

        # Step 2: Filter for the requested project
        target_tags = tags
        if project_name:
            mapped = check_for_project_name_mapping(project_name, "site24x7")
            if mapped and mapped.projectNames:
                target_value = mapped.projectNames.lower().replace("app:", "").strip()
                logger.info(f"=> Mapped project '{project_name}' → Site24x7 tag '{target_value}'")

                target_tags = [
                    t for t in tags
                    if target_value in (t.get("tag_value") or "").lower()
                    or target_value in (t.get("tag_name") or "").lower()
                ]

                if not target_tags:
                    logger.warning(f"⚠️ No matching Site24x7 tag found for '{project_name}'")
                    return APIResponseModel(
                        status="error",
                        projectName_fromUser=project_name or "",
                        errorMsg=f"No Site24x7 tag found matching project '{project_name}'. Please verify the project name.",
                        projectsData=None,
                        totalProjectCount=0,
                        issueCount=None,
                        statusNExplanation=None,  # ✅ FIXED: Must be None for error responses
                    )
            else:
                # ✅ Check for serviceNotConfigured vs projectNotFound
                if mapped.serviceNotConfigured and mapped.matchedProjectName:
                    error_msg = f"The '{mapped.matchedProjectName}' project does not have Site24x7 monitoring configured. Please contact your administrator."
                else:
                    error_msg = f"Project '{project_name}' was not found in the project mapping. Please verify the project name."

                logger.warning(f"⚠️ Mapping file has no Site24x7 entry for '{project_name}'")
                return APIResponseModel(
                    status="error",
                    projectName_fromUser=project_name,
                    errorMsg=error_msg,
                    projectsData=None,
                    totalProjectCount=0,
                    issueCount=None,
                    statusNExplanation=None,  # ✅ FIXED: Must be None for error responses
                )

        tag_summaries: Dict[str, Dict] = {}
        failed_tags = []

        # Step 3: For each tag, get its monitors
        for tag in target_tags:
            tag_id = tag.get("tag_id")
            tag_name = tag.get("tag_name")
            tag_value = tag.get("tag_value")
            display = f"{tag_name}:{tag_value}" if tag_value else tag_name

            monitors_url = f"{self.BASE_URL}/tags/{tag_id}/monitors"
            mon_data, mon_error = await self._safe_request("GET", monitors_url, headers=self._get_default_headers())
            if mon_error or not mon_data:
                logger.warning(f"⚠️ Skipping tag {display}: failed to fetch monitors ({mon_error})")
                failed_tags.append(display)
                continue

            # ✅ Handle dict or list forms of data
            data_field = mon_data.get("data", {})
            monitors = []
            if isinstance(data_field, dict):
                monitors = data_field.get("monitors", []) or []
            elif isinstance(data_field, list):
                for item in data_field:
                    if isinstance(item, dict) and "monitors" in item:
                        monitors.extend(item["monitors"])

            if not monitors:
                logger.info(f"ℹ️ No monitors for tag {display}")
                continue

            total_uptime = 0.0
            summaries = []

            for mid in monitors:
                # ✅ Removed unit_of_time from query string
                report_url = f"{self.BASE_URL}/reports/summary/{mid}?period=5"
                rep_data, rep_error = await self._safe_request("GET", report_url, headers=self._get_default_headers())
                if rep_error or not rep_data:
                    logger.warning(f"⚠️ Could not fetch report for monitor {mid}: {rep_error}")
                    continue

                try:
                    s = (rep_data.get("data") or {}).get("summary_details", {})
                    avail_raw = s.get("availability_percentage", 0)
                    # Convert to float with NaN/Infinity rejection and range validation
                    # Availability must be 0-100%, clamp to valid range
                    avail = safe_float(avail_raw, default=0.0, min_val=0.0, max_val=100.0)
                    if avail_raw is not None and avail == 0.0 and str(avail_raw).strip() not in ('0', '0.0', ''):
                        logger.warning(f"Invalid availability value for monitor {mid}: {avail_raw}")
                    downtime = s.get("downtime_duration", "0 Mins 0 Secs")
                    mttr = s.get("mttr", "0 Mins 0 Secs")
                    mtbf = s.get("mtbf", "0 Mins 0 Secs")

                    summaries.append({
                        "monitor_id": mid,
                        "availability": avail,
                        "downtime": downtime,
                        "mttr": mttr,
                        "mtbf": mtbf,
                    })
                    total_uptime += avail
                except Exception as e:
                    logger.exception(f"Error parsing summary for {mid}: {e}")

            if not summaries:
                continue

            avg_uptime = total_uptime / len(summaries)

            # ✅ UPDATED COLOR LOGIC
            if avg_uptime > 95:
                color = "Green"
            elif avg_uptime > 90:
                color = "Yellow"
            else:
                color = "Red"

            tag_summaries[display] = {
                "status": color,
                "avg_availability": round(avg_uptime, 2),
                "monitor_count": len(summaries),
                "monitors_summary": summaries,
            }

            logger.info(f"=> Tag '{display}' → avg availability={avg_uptime:.2f}% ({color})")

        # Step 4: Overall summary
        overall_status = "Green"
        if any(v["status"] == "Red" for v in tag_summaries.values()):
            overall_status = "Red"
        elif any(v["status"] == "Yellow" for v in tag_summaries.values()):
            overall_status = "Yellow"

        explanation = (
            f"Aggregated Site24x7 30-day availability summary grouped by tags. "
            f"Derived from reports/summary (period=5). Generated on {datetime.utcnow().isoformat()} UTC."
        )

        return APIResponseModel(
            status="success",
            projectsData=tag_summaries,
            totalProjectCount=len(tag_summaries),
            issueCount=IssuesCountNGroup(
                total_count_dict={"tags": len(tag_summaries)},
                project_level_counts={
                    k: {"issues": 1 if v['status'] != 'Green' else 0}
                    for k, v in tag_summaries.items()
                },
            ),
            failedProjects=failed_tags,
            projectName_fromUser=project_name or "All Tags (30-day Summary)",
            statusNExplanation=[StatusNExplanation(status=overall_status, explanation=explanation)],
        )
