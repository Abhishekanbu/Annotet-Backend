# ===========================
# src/api/opsgenie_api.py
# ===========================

import logging
import requests
from datetime import datetime, timedelta
from typing import Any, Dict, Optional, List

from api.base_api import BaseAPIClient
from api.schema import (
    APIResponseModel,
    StatusNExplanation,
    IssuesCountNGroup,
)
from helper_methods import check_for_project_name_mapping   # ✅ Added for project mapping
from settings import app_settings

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)


class OpsgenieClient(BaseAPIClient):
    BASE_URL = "https://api.opsgenie.com/v2"

    def __init__(self, api_key: str = "", timeout: int = 10, max_retries: int = 2):
        # Resolve API key: use provided key, or fall back to settings (guard against None)
        resolved_key = api_key
        if not resolved_key and app_settings.opsgenie_api_key is not None:
            resolved_key = app_settings.opsgenie_api_key.get_secret_value()
        super().__init__(resolved_key or "", timeout, max_retries)
        if not self.api_key:
            logger.error("❌ Missing Opsgenie API key — set OPSGENIE_API_KEY env var")
            raise ValueError("Opsgenie API key missing — set OPSGENIE_API_KEY environment variable")

    def _get_default_headers(self) -> Dict:
        return {
            "Authorization": f"GenieKey {self.api_key}",
            "Content-Type": "application/json",
        }

    # =========================================================
    # MTTA / MTTR computation by tag and time period
    # =========================================================
    async def get_mtta_mttr_by_tag(
        self,
        tag_name: Optional[str] = None,
        period: str = "1m",
        metric_type: str = "both",  # can be "mtta", "mttr", or "both"
    ) -> APIResponseModel:

        # ✅ Proper project validation with error handling
        mapped_project = tag_name
        if tag_name:
            mapping = check_for_project_name_mapping(tag_name, "opsgenie")

            # ✅ Check for project not found
            if mapping.projectNotFound:
                logger.warning(f"⚠️ Project NOT FOUND in mapping: {tag_name}")
                return APIResponseModel(
                    status="error",
                    projectName_fromUser=tag_name,
                    errorMsg=f"Project '{tag_name}' was not found in the project mapping. Please verify the project name.",
                    projectsData=None,
                    totalProjectCount=0,
                    issueCount=None,
                    statusNExplanation=None,
                )

            # ✅ Check for service not configured
            if mapping.serviceNotConfigured:
                matched_name = mapping.matchedProjectName or tag_name
                logger.warning(f"⚠️ Project found but Opsgenie not configured: {matched_name}")
                return APIResponseModel(
                    status="error",
                    projectName_fromUser=tag_name,
                    errorMsg=f"The '{matched_name}' project does not have Opsgenie configured. Please contact your administrator.",
                    projectsData=None,
                    totalProjectCount=0,
                    issueCount=None,
                    statusNExplanation=None,
                )

            if mapping and mapping.projectNames:
                mapped_project = mapping.projectNames
                logger.info(f"=> Mapped Opsgenie tag(s) for '{tag_name}': {mapped_project}")
            else:
                logger.warning(f"⚠️ No Opsgenie mapping found for '{tag_name}', using original value.")

        # -----------------------------------------------------
        # Original logic untouched
        # -----------------------------------------------------
        days = 30 if period.lower() == "1m" else 60
        end_date = datetime.utcnow()
        start_date = end_date - timedelta(days=days)

        logger.info(f"=> Fetching Opsgenie data for tag '{mapped_project}' ({metric_type.upper()}) - last {days} days")

        # ✅ Opsgenie uses dd-MM-yyyy format
        start_str = start_date.strftime("%d-%m-%YT00:00:00Z")
        end_str = end_date.strftime("%d-%m-%YT00:00:00Z")

        query = f'(createdAt>"{start_str}" AND createdAt<"{end_str}")'
        if mapped_project:
            query += f' AND tags:"{mapped_project}"'

        logger.info(f"=> Final Opsgenie query: {query}")

        next_url = f"{self.BASE_URL}/alerts?limit=100&sort=createdAt&order=desc&query={query}"
        headers = self._get_default_headers()
        all_alerts: List[Dict] = []

        # =========================================================
        # Fetch Alerts with Pagination (limited to prevent infinite loops)
        # =========================================================
        MAX_PAGES = 50
        page_count = 0
        while next_url and page_count < MAX_PAGES:
            page_count += 1
            try:
                resp, error = await self._make_request_async(
                    method="GET",
                    url=next_url,
                    headers=headers
                )
                logger.info(f"📡 Fetching page {page_count}")
                if error or not resp:
                    logger.error(f"❌ Opsgenie request failed: {error}")
                    break
            except Exception as e:
                logger.error(f"❌ Request error: {e}")
                break

            alerts = resp.get("data", [])
            all_alerts.extend(alerts)
            next_url = (resp.get("paging") or {}).get("next")

        if page_count >= MAX_PAGES:
            logger.warning(f"Reached max pagination limit ({MAX_PAGES} pages) for Opsgenie alerts")

        logger.info(f"=> Retrieved {len(all_alerts)} alerts for tag '{mapped_project}'")

        if not all_alerts:
            metric_label = metric_type.upper()
            return APIResponseModel(
                status="success",
                projectName_fromUser=mapped_project or "All",
                projectsData={mapped_project or "All": {f"{metric_label}_min": 0, "total_alerts": 0}},
                totalProjectCount=1,
                issueCount=IssuesCountNGroup(total_count_dict={"alerts": 0}, project_level_counts={}),
                statusNExplanation=[
                    StatusNExplanation(
                        status="Green",
                        explanation=f"No alerts found in last {days} days for tag '{mapped_project}' ({metric_label})",
                    )
                ],
            )

        # =========================================================
        # Extract MTTA & MTTR Metrics
        # =========================================================
        total_alerts = len(all_alerts)
        priority_groups = {"P1": [], "P2": [], "P3": [], "P4": [], "P5": []}

        for alert in all_alerts:
            rpt = alert.get("report", {})
            prio = alert.get("priority", "P3")
            if not rpt or prio not in priority_groups:
                continue

            # MTTA (ackTime)
            if "ackTime" in rpt and isinstance(rpt["ackTime"], (int, float)):
                ack_min = rpt["ackTime"] / 60000
                priority_groups[prio].append(("mtta", ack_min))

            # MTTR (closeTime)
            if "closeTime" in rpt and isinstance(rpt["closeTime"], (int, float)):
                close_min = rpt["closeTime"] / 60000
                priority_groups[prio].append(("mttr", close_min))

        # Flatten and group
        mtta_values, mttr_values = [], []
        for prio, entries in priority_groups.items():
            for metric, value in entries:
                if metric == "mtta":
                    mtta_values.append((prio, value))
                elif metric == "mttr":
                    mttr_values.append((prio, value))

        # Compute averages by priority band
        def avg(values: List[float]) -> float:
            return round(sum(values) / len(values), 2) if values else 0.0

        # MTTA: group into CHM and Low
        chm_mtta = [v for p, v in mtta_values if p in ("P1", "P2", "P3")]
        low_mtta = [v for p, v in mtta_values if p in ("P4", "P5")]

        avg_chm_mtta = avg(chm_mtta)
        avg_low_mtta = avg(low_mtta)

        # MTTR: group into Critical+High
        ch_mttr = [v for p, v in mttr_values if p in ("P1", "P2")]
        avg_ch_mttr = avg(ch_mttr)

        # =========================================================
        # SLA Color Logic
        # =========================================================
        color_mtta = color_mttr = None

        if metric_type in ("mtta", "both"):
            if (avg_chm_mtta > 15) or (avg_low_mtta > 60):
                color_mtta = "Red"
            else:
                color_mtta = "Green"

        if metric_type in ("mttr", "both"):
            if 60 <= avg_ch_mttr <= 240:
                color_mttr = "Red"
            elif avg_ch_mttr < 60:
                color_mttr = "Green"
            else:
                color_mttr = "Green"

        # =========================================================
        # Prepare Payload + Logging
        # =========================================================
        payload = {
            "period_days": days,
            "total_alerts": total_alerts,
            "avg_chm_mtta_min": avg_chm_mtta,
            "avg_low_mtta_min": avg_low_mtta,
            "avg_ch_mttr_min": avg_ch_mttr,
        }
        if color_mtta:
            payload["color_mtta"] = color_mtta
        if color_mttr:
            payload["color_mttr"] = color_mttr

        logger.info(
            f"✅ Tag='{mapped_project}' | CHM_MTTA={avg_chm_mtta} min, LOW_MTTA={avg_low_mtta} min "
            f"({color_mtta}) | CH_MTTR={avg_ch_mttr} min ({color_mttr}) | Mode={metric_type.upper()}"
        )

        print("\n================ OPSGENIE METRIC SUMMARY ================")
        print(f"🔹 Tag: {mapped_project}")
        print(f"🔹 Alerts Found: {total_alerts}")
        if metric_type in ("mtta", "both"):
            print(f"🔹 MTTA (CHM): {avg_chm_mtta} min | MTTA (Low): {avg_low_mtta} min | 🎨 {color_mtta}")
        if metric_type in ("mttr", "both"):
            print(f"🔹 MTTR (Critical+High): {avg_ch_mttr} min | 🎨 {color_mttr}")
        print(f"🏁 Mode: {metric_type.upper()}")
        print("=========================================================\n")

        # =========================================================
        # Return MCP Response
        # =========================================================
        return APIResponseModel(
            status="success",
            projectName_fromUser=mapped_project or "All",
            projectsData={mapped_project or "All": payload},
            totalProjectCount=1,
            issueCount=IssuesCountNGroup(
                total_count_dict={"alerts": total_alerts},
                project_level_counts={mapped_project or "All": {"alerts": total_alerts}},
            ),
            failedProjects=[],
            statusNExplanation=[
                StatusNExplanation(
                    status=(color_mtta if metric_type == "mtta" else color_mttr) or "Green",
                    explanation=f"Opsgenie {metric_type.upper()} summary for tag '{mapped_project or 'All'}' ({days} days)",
                )
            ],
        )

    # =========================================================
    # ALERT FATIGUE computation by tag and time period
    # =========================================================
    async def get_alert_fatigue_by_tag(
        self,
        tag_name: Optional[str] = None,
        period: str = "1m",
    ) -> APIResponseModel:
        """
        Computes Opsgenie Alert Fatigue:
        - False Positive: Alerts closed within 1 minute (60000 ms)
        - Color logic:
            🟥 Red: >= 40%
            🟨 Yellow: 10–39%
            🟩 Green: < 10%
        """

        # ✅ Proper project validation with error handling
        mapped_project = tag_name
        if tag_name:
            mapping = check_for_project_name_mapping(tag_name, "opsgenie")

            # ✅ Check for project not found
            if mapping.projectNotFound:
                logger.warning(f"⚠️ Project NOT FOUND in mapping: {tag_name}")
                return APIResponseModel(
                    status="error",
                    projectName_fromUser=tag_name,
                    errorMsg=f"Project '{tag_name}' was not found in the project mapping. Please verify the project name.",
                    projectsData=None,
                    totalProjectCount=0,
                    issueCount=None,
                    statusNExplanation=None,
                )

            # ✅ Check for service not configured
            if mapping.serviceNotConfigured:
                matched_name = mapping.matchedProjectName or tag_name
                logger.warning(f"⚠️ Project found but Opsgenie not configured: {matched_name}")
                return APIResponseModel(
                    status="error",
                    projectName_fromUser=tag_name,
                    errorMsg=f"The '{matched_name}' project does not have Opsgenie configured. Please contact your administrator.",
                    projectsData=None,
                    totalProjectCount=0,
                    issueCount=None,
                    statusNExplanation=None,
                )

            if mapping and mapping.projectNames:
                mapped_project = mapping.projectNames
                logger.info(f"=> Mapped Opsgenie tag(s) for '{tag_name}': {mapped_project}")
            else:
                logger.warning(f"⚠️ No Opsgenie mapping found for '{tag_name}', using original value.")

        days = 30 if period.lower() == "1m" else 60
        end_date = datetime.utcnow()
        start_date = end_date - timedelta(days=days)

        logger.info(f"=> Fetching Alert Fatigue for tag '{mapped_project}' - last {days} days")

        start_str = start_date.strftime("%d-%m-%YT00:00:00Z")
        end_str = end_date.strftime("%d-%m-%YT00:00:00Z")

        query = f'(createdAt>"{start_str}" AND createdAt<"{end_str}")'
        if mapped_project:
            query += f' AND tags:"{mapped_project}"'

        logger.info(f"=> Final Opsgenie query: {query}")

        next_url = f"{self.BASE_URL}/alerts?limit=100&sort=createdAt&order=desc&query={query}"
        headers = self._get_default_headers()
        all_alerts: List[Dict] = []

        # =========================================================
        # Fetch Alerts (limited to prevent infinite loops)
        # =========================================================
        MAX_PAGES = 50
        page_count = 0
        while next_url and page_count < MAX_PAGES:
            page_count += 1
            try:
                resp, error = await self._make_request_async(
                    method="GET",
                    url=next_url,
                    headers=headers
                )
                logger.info(f"📡 Fetching page {page_count}")
                if error or not resp:
                    logger.error(f"❌ Opsgenie request failed: {error}")
                    break
            except Exception as e:
                logger.error(f"❌ Request error: {e}")
                break

            alerts = resp.get("data", [])
            all_alerts.extend(alerts)
            next_url = (resp.get("paging") or {}).get("next")

        if page_count >= MAX_PAGES:
            logger.warning(f"Reached max pagination limit ({MAX_PAGES} pages) for Alert Fatigue")

        logger.info(f"=> Retrieved {len(all_alerts)} alerts for Alert Fatigue tag '{mapped_project}'")

        if not all_alerts:
            return APIResponseModel(
                status="success",
                projectName_fromUser=mapped_project or "All",
                projectsData={mapped_project or "All": {"alert_fatigue_percent": 0, "false_positives": 0}},
                totalProjectCount=1,
                issueCount=IssuesCountNGroup(total_count_dict={"alerts": 0}, project_level_counts={}),
                statusNExplanation=[
                    StatusNExplanation(
                        status="Green",
                        explanation=f"No alerts found in last {days} days for tag '{mapped_project}'",
                    )
                ],
            )

        # =========================================================
        # Compute False Positives
        # =========================================================
        total_alerts = len(all_alerts)
        false_positives = 0
        for alert in all_alerts:
            rpt = alert.get("report", {})
            if "closeTime" in rpt and isinstance(rpt["closeTime"], (int, float)):
                if rpt["closeTime"] <= 60000:
                    false_positives += 1

        fatigue_percent = round((false_positives / total_alerts) * 100, 2) if total_alerts else 0

        # =========================================================
        # Color Logic
        # =========================================================
        if fatigue_percent >= 40:
            fatigue_color = "Red"
        elif 10 <= fatigue_percent < 40:
            fatigue_color = "Yellow"
        else:
            fatigue_color = "Green"

        logger.info(
            f"📊 ALERT FATIGUE for '{mapped_project}' → {fatigue_percent}% false positives "
            f"({false_positives}/{total_alerts}) → {fatigue_color}"
        )

        # =========================================================
        # Prepare Payload
        # =========================================================
        payload = {
            "period_days": days,
            "total_alerts": total_alerts,
            "false_positives": false_positives,
            "alert_fatigue_percent": fatigue_percent,
            "alert_fatigue_color": fatigue_color,
            "alert_fatigue_description": (
                "Alerts define the monitoring tools and systems in place for detecting issues related to "
                "Application Performance, Infrastructure, Security, and User Experience."
            ),
        }

        # =========================================================
        # Return Response
        # =========================================================
        return APIResponseModel(
            status="success",
            projectName_fromUser=mapped_project or "All",
            projectsData={mapped_project or "All": payload},
            totalProjectCount=1,
            issueCount=IssuesCountNGroup(
                total_count_dict={"alerts": total_alerts},
                project_level_counts={mapped_project or "All": {"alerts": total_alerts}},
            ),
            statusNExplanation=[
                StatusNExplanation(
                    status=fatigue_color,
                    explanation=f"Alert Fatigue: {fatigue_percent}% false positives "
                                f"({false_positives}/{total_alerts}) in last {days} days.",
                )
            ],
        )
