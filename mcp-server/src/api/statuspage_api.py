import logging
import os
import asyncio
import requests
from datetime import datetime, timedelta, timezone
from collections import defaultdict
from dateutil import parser
from typing import Any, Dict, List, Optional
from api.base_api import BaseAPIClient
from api.schema import IssuesCountNGroup, StatuspageDataInput
from api.schema import APIResponseModel, StatusNExplanation
from pydantic import BaseModel
from helper_methods import resolve_statuspage_assets, check_for_project_name_mapping  # ✅ NEW import

# ---------------------------------------------------
# LOGGING CONFIG
# ---------------------------------------------------
logging.basicConfig(level=logging.INFO, format="%(levelname)s: %(message)s")
logger = logging.getLogger(__name__)


# ---------------------------------------------------
# INPUT MODEL
# ---------------------------------------------------
class StatuspageDataInput(BaseModel):
    lookback_days: int = 90
    asset_filter: Optional[str] = None


# ---------------------------------------------------
# CLIENT CLASS
# ---------------------------------------------------
class StatuspageClient(BaseAPIClient):
    BASE_URL = "https://api.statuspage.io/v1"

    IMPACT_PRIORITY_MAP = {
        "critical": "P1",
        "major": "P2",
        "minor": "P3",
        "maintenance": "P4",
        "none": "P5",
    }

    def __init__(self, api_key: str, page_id: str, timeout: int = 10, max_retries: int = 3):
        super().__init__(api_key, timeout, max_retries)
        self.page_id = page_id

    ## Formatting:
    @staticmethod
    def aggregate_project_data(data):
        """
        Aggregates incident priority levels, duration, and total count from project data.

        Args:
            data (dict): A dictionary containing project asset information.

        Returns:
            dict: A dictionary with the aggregated totals.
        """
        # Initialize a dictionary to hold the aggregated results.
        aggregated_results = {
            "TotalDurationAllAssets_Hours": 0,
            "P1": 0,
            "P2": 0,
            "P3": 0,
            "P4": 0,
            "P5": 0,
            "TotalProjects": 0
        }

        # Check if the 'assets' key exists and is a dictionary.
        if 'assets' not in data or not isinstance(data['assets'], dict):
            return aggregated_results

        assets = data['assets']
        
        # Set the total number of projects.
        aggregated_results["TotalProjects"] = len(assets)

        # Loop through each project in the assets dictionary.
        for project_name, project_details in assets.items():
            # Sum the duration hours for each project - safely convert to float
            try:
                duration_val = float(project_details.get("DurationHours", 0) or 0)
            except (ValueError, TypeError):
                duration_val = 0.0
            aggregated_results["TotalDurationAllAssets_Hours"] += duration_val

            # Sum the priority levels (P1-P5) - safely convert to int
            for i in range(1, 6):
                priority_key = f"P{i}"
                try:
                    priority_val = int(project_details.get(priority_key, 0) or 0)
                except (ValueError, TypeError):
                    priority_val = 0
                aggregated_results[priority_key] += priority_val
                
        return aggregated_results

    # ----------------------------
    # Fetch components
    # ----------------------------
    async def fetch_components(self) -> Dict[str, str]:
        """Fetch all components."""
        all_components = []
        page = 1
        while True:
            url = f"{self.BASE_URL}/pages/{self.page_id}/components.json"
            params = {"page": page}
            headers = {"Authorization": f"OAuth {self.api_key}"}
            data, error_msg = await self._make_request_async(
                method="GET",
                url=url,
                params=params,
                headers=headers
            )
            if error_msg:
                logger.error(f"Failed to fetch components: {error_msg}")
                break
            if not data:
                break
            all_components.extend(data)
            if len(data) < 100:
                break
            page += 1
        logger.info(f"Fetched {len(all_components)} components")
        return {c["id"]: c["name"] for c in all_components}

    # ----------------------------
    # Fetch incidents
    # ----------------------------
    async def fetch_incidents(self) -> List[Dict[str, Any]]:
        """Fetch incidents (no pagination limit)."""
        all_data = []
        page = 1
        while True:
            url = f"{self.BASE_URL}/pages/{self.page_id}/incidents.json"
            params = {"page": page}
            headers = {"Authorization": f"OAuth {self.api_key}"}
            data, error_msg = await self._make_request_async(
                method="GET",
                url=url,
                params=params,
                headers=headers
            )
            if error_msg:
                logger.error(f"Failed to fetch incidents: {error_msg}")
                break
            if not data:
                break
            all_data.extend(data)
            if len(data) < 100:
                break
            page += 1
        logger.info(f"Total incidents fetched: {len(all_data)}")
        return all_data

    # ----------------------------
    # Fetch detailed updates for a single incident
    # ----------------------------
    async def fetch_incident_updates(self, incident_id: str) -> List[Dict[str, Any]]:
        """Fetch detailed updates for a given incident."""
        try:
            url = f"{self.BASE_URL}/pages/{self.page_id}/incidents/{incident_id}.json"
            headers = {"Authorization": f"OAuth {self.api_key}"}
            data, error_msg = await self._make_request_async(
                method="GET",
                url=url,
                headers=headers
            )
            if not error_msg and data:
                return data.get("incident_updates", [])
        except Exception as e:
            logger.error(f"Failed to fetch updates for {incident_id}: {e}")
        return []

    # ----------------------------
    # Parse datetime safely
    # ----------------------------
    @staticmethod
    def parse_datetime_safe(dt_str: str) -> Optional[datetime]:
        if not dt_str:
            return None
        try:
            dt = parser.parse(dt_str)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt.astimezone(timezone.utc)
        except Exception:
            return None

    # ----------------------------
    # Get outage / incident summary (core logic)
    # ----------------------------
    async def get_incident_summary(
        self,
        lookback_days: int = 60,
        asset_filter: Optional[str] = None,
        mode: str = "outage",  # ✅ "outage" or "incident"
    ) -> APIResponseModel:

        # ✅ Early validation: Check project mapping if filter provided
        resolved_assets = []
        if asset_filter:
            # Use check_for_project_name_mapping for consistent error handling
            project_mapping = check_for_project_name_mapping(asset_filter, "statuspage")

            if project_mapping.projectNotFound:
                # Project not found in mapping at all
                logger.warning(f"⚠️ Project NOT FOUND in mapping: {asset_filter}")
                return APIResponseModel(
                    status="error",
                    projectName_fromUser=asset_filter,
                    errorMsg=f"Project '{asset_filter}' was not found in the project mapping. Please verify the project name.",
                    projectsData=None,
                    totalProjectCount=0,
                    issueCount=None,
                    statusNExplanation=None,  # ✅ FIXED: Must be None for error responses
                )

            if project_mapping.serviceNotConfigured:
                # Project found but StatusPage not configured
                matched_name = project_mapping.matchedProjectName or asset_filter
                logger.warning(f"⚠️ Project found but StatusPage not configured: {matched_name}")
                return APIResponseModel(
                    status="error",
                    projectName_fromUser=asset_filter,
                    errorMsg=f"The '{matched_name}' project does not have StatusPage monitoring configured. Please contact your administrator.",
                    projectsData=None,
                    totalProjectCount=0,
                    issueCount=None,
                    statusNExplanation=None,  # ✅ FIXED: Must be None for error responses
                )

            # Resolve assets from project mapping
            resolved_assets = resolve_statuspage_assets(asset_filter)
            if resolved_assets:
                logger.info(f"Resolved '{asset_filter}' to assets: {resolved_assets}")
            else:
                logger.warning(f"No resolved assets found for '{asset_filter}', using direct filter match.")

        incidents = await self.fetch_incidents()
        components = await self.fetch_components()
        cutoff = datetime.now(timezone.utc) - timedelta(days=lookback_days)

        grouped_summary = defaultdict(
            lambda: {
                "P1": 0,
                "P2": 0,
                "P3": 0,
                "P4": 0,
                "P5": 0,
                "Total": 0,
                "DurationHours": 0.0,
                "Incidents": [],
            }
        )

        # ----------------------------
        # Process incidents
        # ----------------------------
        for inc in incidents:
            started = (
                self.parse_datetime_safe(inc.get("scheduled_for"))
                or self.parse_datetime_safe(inc.get("started_at"))
                or self.parse_datetime_safe(inc.get("created_at"))
            )
            ended = (
                self.parse_datetime_safe(inc.get("scheduled_until"))
                or self.parse_datetime_safe(inc.get("resolved_at"))
                or self.parse_datetime_safe(inc.get("updated_at"))
            )

            if not ended or ended < cutoff:
                continue

            impact = (inc.get("impact") or "none").lower()
            priority = self.IMPACT_PRIORITY_MAP.get(impact, "P5")

            duration = 0.0

            # ✅ Refine duration if possible
            updates = await self.fetch_incident_updates(inc.get("id"))
            if updates:
                updates_sorted = sorted(
                    updates, key=lambda u: self.parse_datetime_safe(u.get("created_at")) or datetime.now(timezone.utc)
                )
                start_time, end_time = None, None

                for u in updates_sorted:
                    comps = u.get("affected_components") or []
                    if not start_time and any(c.get("new_status") == "major_outage" for c in comps):
                        start_time = self.parse_datetime_safe(u.get("created_at"))
                    if start_time and any(
                        c.get("old_status") == "major_outage" and c.get("new_status") == "operational" for c in comps
                    ):
                        end_time = self.parse_datetime_safe(u.get("created_at"))
                        break

                if start_time and end_time:
                    duration = round((end_time - start_time).total_seconds() / 3600, 2)

            if duration == 0 and started and ended:
                duration = round((ended - started).total_seconds() / 3600, 2)

            affected_components = [
                components.get(c.get("id"), "Unknown Component") for c in inc.get("components", [])
            ] or ["Unmapped"]

            for name in affected_components:
                if resolved_assets and name not in resolved_assets:
                    continue
                elif asset_filter and not resolved_assets and asset_filter.lower() not in name.lower():
                    continue

                grouped_summary[name][priority] += 1
                grouped_summary[name]["Total"] += 1

                # ✅ Add duration only for outage mode (critical/major)
                if mode == "outage" and impact in ["critical", "major"]:
                    grouped_summary[name]["DurationHours"] += duration

                # ✅ When mode == "incident", do NOT include duration in the incident object
                incident_obj = {
                    "incident_id": inc.get("id"),
                    "name": inc.get("name"),
                    "impact": inc.get("impact"),
                    "status": inc.get("status"),
                    "created_at": inc.get("created_at"),
                    "resolved_at": inc.get("resolved_at"),
                }
                if mode == "outage":
                    incident_obj["duration_hours"] = duration

                grouped_summary[name]["Incidents"].append(incident_obj)

        formatted = dict(grouped_summary)

        # ✅ Calculate total downtime for outage mode only
        total_duration_summary = {"TotalDurationAllAssets_Hours": 0.0}
        if mode == "outage":
            unique_incident_ids = set()
            unique_durations = []
            for asset_data in formatted.values():
                for inc in asset_data["Incidents"]:
                    impact = (inc.get("impact") or "").lower()
                    inc_id = inc.get("incident_id")
                    if impact not in ["critical", "major"]:
                        continue
                    if inc_id and inc_id not in unique_incident_ids:
                        unique_incident_ids.add(inc_id)
                        unique_durations.append(inc.get("duration_hours", 0.0))
            total_duration_summary["TotalDurationAllAssets_Hours"] = round(sum(unique_durations), 2)

            # ✅ NEW: Calculate uptime percentage as addon
            lookback_hours = lookback_days * 24
            downtime_hours = total_duration_summary["TotalDurationAllAssets_Hours"]

            if lookback_hours > 0:
                uptime_pct = ((lookback_hours - downtime_hours) / lookback_hours) * 100
                downtime_pct = (downtime_hours / lookback_hours) * 100
            else:
                uptime_pct = 100.0
                downtime_pct = 0.0

            total_duration_summary["lookback_days"] = lookback_days
            total_duration_summary["lookback_hours"] = lookback_hours
            total_duration_summary["uptime_percentage"] = round(max(0, min(100, uptime_pct)), 2)
            total_duration_summary["downtime_percentage"] = round(max(0, min(100, downtime_pct)), 2)

        # ✅ Dynamic explanation based on mode
        summary_type = "incident summary" if mode == "incident" else "outage summary"

        # ✅ NEW: Determine status color based on uptime (outage mode only)
        if mode == "outage":
            uptime_pct = total_duration_summary.get("uptime_percentage", 100.0)
            downtime_hrs = total_duration_summary.get("TotalDurationAllAssets_Hours", 0.0)

            # Uptime thresholds (following Site24x7 pattern)
            if uptime_pct >= 99.5:
                status_color = "Green"
                status_text = f"Excellent uptime ({uptime_pct:.2f}%)"
            elif uptime_pct >= 99.0:
                status_color = "Yellow"
                status_text = f"Acceptable uptime ({uptime_pct:.2f}%), {downtime_hrs:.1f}h downtime"
            else:
                status_color = "Red"
                status_text = f"Poor uptime ({uptime_pct:.2f}%), {downtime_hrs:.1f}h downtime"

            explanation_text = (
                f"Fetched {summary_type} for last {lookback_days} days. "
                f"Uptime: {uptime_pct:.2f}% | Downtime: {downtime_hrs:.1f} hours. "
                f"Includes P1–P5 counts, per-asset durations, and detailed incident list."
            )
        else:
            status_color = "Green"
            explanation_text = (
                f"Fetched {summary_type} for last {lookback_days} days. "
                f"Includes P1–P5 counts and detailed incident list."
            )

        explanations = [
            StatusNExplanation(
                status=status_color,
                explanation=explanation_text,
            )
        ]

        merged_data = {
            "summary": total_duration_summary if mode == "outage" else {},
            "assets": formatted,
        }
        
        total_data = self.aggregate_project_data(merged_data)

        return APIResponseModel(
            status="success",
            projectName_fromUser=asset_filter or "All Assets",
            projectsData=merged_data,
            totalProjectCount=len(formatted),
            issueCount=IssuesCountNGroup(
                total_count_dict=total_data,
                project_level_counts=None
            ),
            statusNExplanation=explanations,
        )
