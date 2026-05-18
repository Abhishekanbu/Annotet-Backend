# ===========================
# src/api/umbrella_api.py
# Cisco Umbrella DNS Security API Client
# OAuth2 client_credentials + 4 data methods
# ===========================

import base64
import logging
import time
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple

from api.base_api import BaseAPIClient
from api.schema import (
    APIResponseModel,
    IssuesCountNGroup,
    StatusNExplanation,
)
from settings import app_settings

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)


def _safe_float(val, default=0.0):
    """Safely coerce a value to float, returning default on None/invalid."""
    try:
        return float(val) if val is not None else default
    except (ValueError, TypeError):
        return default


# Security categories that warrant immediate attention
CRITICAL_CATEGORIES = {
    "Malware", "Command and Control", "Phishing", "Cryptomining",
    "Potentially Harmful", "Dynamic DNS", "Newly Seen Domains",
}


class UmbrellaClient(BaseAPIClient):
    """Cisco Umbrella API client with OAuth2 client_credentials authentication."""

    BASE_URL = "https://api.umbrella.com"
    REPORTS_BASE_URL = "https://reports.api.umbrella.com"

    def __init__(
        self,
        api_key: str = "",
        key_secret: str = "",
        org_id: str = "",
        token_url: str = "https://api.umbrella.com/auth/v2/token",
        timeout: int = 15,
        max_retries: int = 2,
    ):
        # Resolve from settings if not provided
        resolved_key = api_key or (app_settings.umbrella_api_key or "")
        resolved_secret = key_secret or (
            app_settings.umbrella_key_secret.get_secret_value()
            if app_settings.umbrella_key_secret else ""
        )
        resolved_org = org_id or app_settings.umbrella_org_id
        resolved_token_url = token_url or app_settings.umbrella_token_url

        # BaseAPIClient requires a non-empty api_key; use client_id as placeholder
        super().__init__(resolved_key or "UMBRELLA_PLACEHOLDER", timeout, max_retries)

        self.client_id = resolved_key
        self.client_secret = resolved_secret
        self.org_id = resolved_org
        self.token_url = resolved_token_url
        self._access_token: Optional[str] = None
        self._token_expiry: float = 0.0

    # ------------------------------------------------------------------
    # OAuth2 Token Management (client_credentials grant)
    # ------------------------------------------------------------------
    async def _ensure_token(self) -> bool:
        """Obtain or refresh OAuth2 access token using client_credentials grant."""
        if self._access_token and time.time() < (self._token_expiry - 60):
            return True

        if not self.client_id or not self.client_secret:
            logger.error("❌ Missing Umbrella API credentials (UMBRELLA_API_KEY / UMBRELLA_KEY_SECRET)")
            return False

        credentials = base64.b64encode(
            f"{self.client_id}:{self.client_secret}".encode()
        ).decode()

        try:
            from api.async_http import AsyncHTTPClient

            data = await AsyncHTTPClient.request(
                method="POST",
                url=self.token_url,
                headers={
                    "Authorization": f"Basic {credentials}",
                    "Content-Type": "application/x-www-form-urlencoded",
                },
                data={"grant_type": "client_credentials"},
            )

            if data and data.get("access_token"):
                self._access_token = data["access_token"]
                self._token_expiry = time.time() + data.get("expires_in", 3600)
                logger.info("✅ Umbrella OAuth2 token obtained successfully.")
                return True

            logger.error(f"❌ Umbrella token response missing access_token: {data}")
        except Exception as e:
            logger.exception(f"❌ Umbrella OAuth2 token request failed: {e}")

        return False

    async def _safe_request(
        self, method: str, url: str, **kwargs
    ) -> Tuple[Optional[Any], Optional[str]]:
        """Make authenticated request with auto-refresh on 401."""
        if not await self._ensure_token():
            return None, "Failed to obtain Umbrella OAuth2 token"

        # Merge caller-supplied headers with auth headers (CRITICAL-1: don't overwrite)
        caller_headers = kwargs.pop("headers", {}) or {}
        headers = {
            "Authorization": f"Bearer {self._access_token}",
            "Accept": "application/json",
            **caller_headers,  # caller can override Accept but Auth is set first
        }
        kwargs["headers"] = headers

        data, error = await self._make_request_async(method, url, **kwargs)

        # Retry on 401 (token expired)
        if error and ("401" in str(error) or "Unauthorized" in str(error)):
            logger.warning("⚠️ Umbrella token expired, refreshing and retrying...")
            self._access_token = None
            if await self._ensure_token():
                headers = {
                    "Authorization": f"Bearer {self._access_token}",
                    "Accept": "application/json",
                    **caller_headers,
                }
                kwargs["headers"] = headers
                data, error = await self._make_request_async(method, url, **kwargs)

        if error:
            return None, str(error)
        return data, None

    # ------------------------------------------------------------------
    # METHOD 1: Security Summary (deployments + policies + networks)
    # ------------------------------------------------------------------
    async def get_security_summary(self, lookback_days: int = 7) -> APIResponseModel:
        """Fetch organization-wide DNS security posture from deployments, policies, and networks."""
        logger.info(f"=> [UMBRELLA] Fetching security summary (lookback={lookback_days}d)")

        # --- API call 1: Paginate roaming computers (reuse pagination from get_deployment_coverage) ---
        all_devices: List[Dict] = []
        page = 1
        while page <= 50:
            url = f"{self.BASE_URL}/deployments/v2/roamingcomputers?limit=200&page={page}"
            data, err = await self._safe_request("GET", url)
            if err or not data:
                if page == 1 and err:
                    return APIResponseModel(
                        status="error",
                        projectName_fromUser="Demo (Organization-wide)",
                        errorMsg=f"Failed to fetch roaming computers: {err}",
                        projectsData=None,
                        totalProjectCount=0,
                        issueCount=None,
                        statusNExplanation=None,
                    )
                break
            devices = data if isinstance(data, list) else data.get("data", data.get("roamingComputers", []))
            if not isinstance(devices, list):
                break
            all_devices.extend(devices)
            if len(devices) < 200:
                break
            page += 1

        # --- API call 2: Networks ---
        networks_data, _ = await self._safe_request("GET", f"{self.BASE_URL}/deployments/v2/networks")
        networks_list = []
        if networks_data:
            nets = networks_data if isinstance(networks_data, list) else networks_data.get("data", [])
            if isinstance(nets, list):
                networks_list = nets

        # --- API call 3: Destination lists ---
        dest_lists_data, _ = await self._safe_request("GET", f"{self.BASE_URL}/policies/v2/destinationlists")
        dest_lists = []
        if dest_lists_data:
            dest_lists = dest_lists_data if isinstance(dest_lists_data, list) else dest_lists_data.get("data", [])
            if not isinstance(dest_lists, list):
                dest_lists = []

        # --- API call 4: Categories ---
        categories_data, _ = await self._safe_request("GET", f"{self.BASE_URL}/policies/v2/categories")
        categories = categories_data if isinstance(categories_data, list) else []

        # --- Aggregate endpoint statistics ---
        total_endpoints = len(all_devices)
        status_counts = {"Encrypted": 0, "Off": 0, "Transparent": 0, "Open": 0, "Other": 0}
        swg_protected = 0

        for d in all_devices:
            status = d.get("status", "Other")
            if status in status_counts:
                status_counts[status] += 1
            else:
                status_counts["Other"] += 1
            # SWG (Secure Web Gateway) protection
            swg_status = d.get("swgStatus") or d.get("swg_status") or ""
            if str(swg_status).lower() in ("protected", "on", "enabled"):
                swg_protected += 1

        active_count = status_counts["Encrypted"] + status_counts["Transparent"]
        coverage_pct = round((active_count / total_endpoints) * 100, 2) if total_endpoints > 0 else 0.0
        swg_coverage_pct = round((swg_protected / total_endpoints) * 100, 2) if total_endpoints > 0 else 0.0

        # --- Aggregate network statistics ---
        protected_networks = len(networks_list)

        # --- Aggregate policy statistics ---
        block_lists = [
            dl for dl in dest_lists
            if dl.get("access") == "block"
            or "block" in (dl.get("name") or "").lower()
        ]
        blocked_domains_total = sum(
            (dl.get("meta", {}) or {}).get("destinationCount", 0)
            for dl in block_lists
        )

        # --- Aggregate category statistics ---
        total_categories = len(categories)
        security_categories = [c for c in categories if c.get("type") == "security" or c.get("categoryTypeId") == 2]
        security_categories_count = len(security_categories)

        # --- Color status logic ---
        off_pct = (status_counts["Off"] / total_endpoints * 100) if total_endpoints > 0 else 0.0

        if coverage_pct < 95.0 or swg_coverage_pct < 80.0 or off_pct > 10:
            status_color = "Red"
            explanation = (
                f"Protection gaps detected: {coverage_pct:.1f}% endpoint coverage, "
                f"{swg_coverage_pct:.1f}% SWG coverage, "
                f"{status_counts['Off']} devices in Off state."
            )
        elif coverage_pct < 98.0 or swg_coverage_pct < 90.0 or off_pct > 5:
            status_color = "Yellow"
            explanation = (
                f"Minor gaps: {coverage_pct:.1f}% endpoint coverage, "
                f"{swg_coverage_pct:.1f}% SWG coverage. "
                f"{status_counts['Off']} devices need attention."
            )
        else:
            status_color = "Green"
            explanation = (
                f"Strong security posture: {coverage_pct:.1f}% endpoint coverage, "
                f"{swg_coverage_pct:.1f}% SWG coverage. "
                f"{protected_networks} networks protected, "
                f"{blocked_domains_total} domains blocked."
            )

        return APIResponseModel(
            status="success",
            projectName_fromUser="Demo (Organization-wide)",
            projectsData={
                "organization_summary": {
                    "lookback_days": lookback_days,
                    "total_endpoints": total_endpoints,
                    "active_endpoints": active_count,
                    "inactive_endpoints": total_endpoints - active_count,
                    "endpoint_coverage_percent": coverage_pct,
                    "swg_protected_endpoints": swg_protected,
                    "swg_coverage_percent": swg_coverage_pct,
                    "protected_networks": protected_networks,
                    "dns_block_lists": len(block_lists),
                    "blocked_domains_total": blocked_domains_total,
                    "policy_categories_total": total_categories,
                    "security_categories_count": security_categories_count,
                    "status_distribution": status_counts,
                }
            },
            totalProjectCount=1,
            issueCount=IssuesCountNGroup(
                total_count_dict={
                    "total_endpoints": total_endpoints,
                    "active_endpoints": active_count,
                    "endpoint_coverage_percent": coverage_pct,
                    "blocked_domains_total": blocked_domains_total,
                    "protected_networks": protected_networks,
                },
                project_level_counts=None,
            ),
            statusNExplanation=[
                StatusNExplanation(
                    status=status_color,
                    explanation=explanation,
                    grade=None,
                    metric_name="DNS Security Posture",
                )
            ],
        )

    # ------------------------------------------------------------------
    # METHOD 2: Deployment Coverage
    # ------------------------------------------------------------------
    async def get_deployment_coverage(self, include_device_details: bool = False) -> APIResponseModel:
        """Fetch endpoint deployment coverage and version compliance."""
        logger.info(f"=> [UMBRELLA] Fetching deployment coverage (details={include_device_details})")

        # Paginate roaming computers
        all_devices: List[Dict] = []
        page = 1
        while page <= 50:
            url = f"{self.BASE_URL}/deployments/v2/roamingcomputers?limit=200&page={page}"
            data, err = await self._safe_request("GET", url)
            if err or not data:
                if page == 1 and err:
                    return APIResponseModel(
                        status="error",
                        projectName_fromUser="Demo (All Endpoints)",
                        errorMsg=f"Failed to fetch roaming computers: {err}",
                        projectsData=None,
                        totalProjectCount=0,
                        issueCount=None,
                        statusNExplanation=None,
                    )
                if err:
                    logger.warning(f"⚠️ Umbrella pagination stopped at page {page}: {err}")
                break
            devices = data if isinstance(data, list) else data.get("data", data.get("roamingComputers", []))
            if not isinstance(devices, list):
                break
            all_devices.extend(devices)
            if len(devices) < 200:
                break
            page += 1

        # Fetch networks
        networks_url = f"{self.BASE_URL}/deployments/v2/networks"
        networks_data, _ = await self._safe_request("GET", networks_url)
        networks_list = []
        if networks_data:
            nets = networks_data if isinstance(networks_data, list) else networks_data.get("data", [])
            if isinstance(nets, list):
                networks_list = [
                    {"name": n.get("name", ""), "isDynamic": n.get("isDynamic", False)}
                    for n in nets[:20]
                ]

        # Aggregate statistics
        total = len(all_devices)
        status_counts = {"Encrypted": 0, "Off": 0, "Transparent": 0, "Open": 0, "Other": 0}
        os_counts: Dict[str, int] = {}
        version_counts: Dict[str, int] = {}

        for d in all_devices:
            # Status
            status = d.get("status", "Other")
            if status in status_counts:
                status_counts[status] += 1
            else:
                status_counts["Other"] += 1

            # OS
            os_ver = d.get("osVersion") or d.get("osVersionName") or "Unknown"
            os_counts[os_ver] = os_counts.get(os_ver, 0) + 1

            # Client version
            ver = d.get("clientVersion") or d.get("version") or "unknown"
            version_counts[ver] = version_counts.get(ver, 0) + 1

        # Compute coverage
        active_count = status_counts["Encrypted"] + status_counts["Transparent"]
        coverage_pct = round((active_count / total) * 100, 2) if total > 0 else 0.0

        # Version compliance
        latest_version = "unknown"
        if version_counts:
            try:
                latest_version = max(
                    (v for v in version_counts if v != "unknown"),
                    key=lambda v: [int(x) for x in v.split(".") if x.isdigit()],
                    default="unknown",
                )
            except (ValueError, AttributeError):
                latest_version = max(version_counts, key=version_counts.get)

        compliant_count = version_counts.get(latest_version, 0)
        version_compliance_pct = round((compliant_count / total) * 100, 2) if total > 0 else 0.0

        # Color status
        if coverage_pct < 95.0 or version_compliance_pct < 87.0:
            status_color = "Red"
            explanation = (
                f"Critical coverage gaps: {coverage_pct:.1f}% coverage "
                f"({active_count}/{total} active), "
                f"{version_compliance_pct:.1f}% version compliance. "
                f"Immediate action needed."
            )
        elif version_compliance_pct < 90.0:
            status_color = "Yellow"
            explanation = (
                f"Coverage adequate ({coverage_pct:.1f}%) but version compliance low "
                f"({version_compliance_pct:.1f}%). "
                f"{total - compliant_count} devices need updates."
            )
        else:
            status_color = "Green"
            explanation = (
                f"Healthy deployment: {coverage_pct:.1f}% coverage, "
                f"{version_compliance_pct:.1f}% version compliance "
                f"across {total} endpoints."
            )

        # Build summary metrics (always returned)
        summary_data = {
            "total_endpoints": total,
            "active_endpoints": active_count,
            "inactive_endpoints": total - active_count,
            "coverage_percent": coverage_pct,
            "version_compliance_percent": version_compliance_pct,
            "latest_client_version": latest_version,
            "status_distribution": status_counts,
            "os_distribution": dict(sorted(os_counts.items(), key=lambda x: -x[1])[:5]),
            "version_distribution": dict(sorted(version_counts.items(), key=lambda x: -x[1])[:3]),
            "network_count": len(networks_list),
        }

        if include_device_details:
            # Flat table format for device list
            device_headers = ["name", "os", "status", "client_version", "last_sync"]
            device_rows = [
                {
                    "name": (d.get("name") or "Unknown")[:50],
                    "os": d.get("osVersion") or d.get("osVersionName") or "Unknown",
                    "status": d.get("status", "Unknown"),
                    "client_version": d.get("clientVersion") or d.get("version") or "Unknown",
                    "last_sync": (d.get("lastSync") or d.get("lastSyncTime") or "—")[:19],
                }
                for d in all_devices[:50]
            ]
            projects_data = {
                "format": "table",
                "headers": device_headers,
                "rows": device_rows,
                "summary": summary_data,
            }
        else:
            projects_data = {"deployment_coverage": summary_data}

        return APIResponseModel(
            status="success",
            projectName_fromUser="Demo (All Endpoints)",
            projectsData=projects_data,
            totalProjectCount=total,
            issueCount=IssuesCountNGroup(
                total_count_dict={
                    "total_endpoints": total,
                    "active": active_count,
                    "inactive": total - active_count,
                    "coverage_percent": coverage_pct,
                    "version_compliance_percent": version_compliance_pct,
                },
                project_level_counts=None,
            ),
            statusNExplanation=[
                StatusNExplanation(
                    status=status_color,
                    explanation=explanation,
                    grade=None,
                    metric_name="Endpoint Coverage & Compliance",
                )
            ],
        )

    # ------------------------------------------------------------------
    # METHOD 3: Top Threats (block lists + investigate enrichment)
    # ------------------------------------------------------------------
    async def get_top_threats(self, lookback_days: int = 7, limit: int = 10) -> APIResponseModel:
        """Fetch blocked domain intelligence with threat enrichment from Investigate API."""
        logger.info(f"=> [UMBRELLA] Fetching top threats (lookback={lookback_days}d, limit={limit})")

        # --- Step 1: Get all destination lists, filter block lists ---
        dest_lists_data, err_dl = await self._safe_request(
            "GET", f"{self.BASE_URL}/policies/v2/destinationlists"
        )
        if err_dl or not dest_lists_data:
            return APIResponseModel(
                status="error",
                projectName_fromUser="Demo (Organization-wide)",
                errorMsg=f"Failed to fetch destination lists: {err_dl}",
                projectsData=None,
                totalProjectCount=0,
                issueCount=None,
                statusNExplanation=None,
            )

        all_lists = dest_lists_data if isinstance(dest_lists_data, list) else dest_lists_data.get("data", [])
        if not isinstance(all_lists, list):
            all_lists = []

        block_lists = [
            dl for dl in all_lists
            if dl.get("access") == "block"
            or "block" in (dl.get("name") or "").lower()
        ]

        # Build summary of block lists
        blocked_destination_lists = [
            {
                "name": bl.get("name", "Unknown"),
                "domain_count": (bl.get("meta", {}) or {}).get("destinationCount", 0),
                "access": bl.get("access", "block"),
            }
            for bl in block_lists
        ]
        total_blocked_domains = sum(bl["domain_count"] for bl in blocked_destination_lists)

        # --- Step 2: Fetch blocked domains from each block list (cap at 100 total) ---
        all_blocked_domains: List[Dict] = []
        for bl in block_lists:
            bl_id = bl.get("id")
            if not bl_id:
                continue
            domains_data, _ = await self._safe_request(
                "GET",
                f"{self.BASE_URL}/policies/v2/destinationlists/{bl_id}/destinations?limit=100",
            )
            if not domains_data:
                continue
            entries = domains_data if isinstance(domains_data, list) else domains_data.get("data", [])
            if not isinstance(entries, list):
                continue
            for entry in entries:
                dest = entry.get("destination") or entry.get("domain") or ""
                if dest:
                    all_blocked_domains.append({
                        "domain": dest,
                        "type": entry.get("type", "domain"),
                        "comment": entry.get("comment") or "",
                        "created_at": entry.get("createdAt") or "",
                        "list_name": bl.get("name", "Unknown"),
                    })
            if len(all_blocked_domains) >= 100:
                all_blocked_domains = all_blocked_domains[:100]
                break

        # --- Step 3: Investigate top N domains with Investigate API ---
        investigated: List[Dict] = []
        for domain_entry in all_blocked_domains[:limit]:
            domain = domain_entry["domain"]

            # Categorization
            cat_data, _ = await self._safe_request(
                "GET", f"{self.BASE_URL}/investigate/v2/domains/categorization/{domain}"
            )
            # Security scores
            sec_data, _ = await self._safe_request(
                "GET", f"{self.BASE_URL}/investigate/v2/security/name/{domain}"
            )

            # Parse categorization
            domain_info = cat_data.get(domain, cat_data) if isinstance(cat_data, dict) and cat_data else {}
            status_code = domain_info.get("status", 0)
            security_cats = domain_info.get("security_categories", [])
            content_cats = domain_info.get("content_categories", [])
            # Normalize dicts to lists of strings
            if isinstance(security_cats, dict):
                security_cats = list(security_cats.values())
            if isinstance(content_cats, dict):
                content_cats = list(content_cats.values())

            # Parse security scores
            sec = sec_data or {}
            dga_score = _safe_float(sec.get("dga_score"))

            investigated.append({
                "domain": domain,
                "list_name": domain_entry["list_name"],
                "comment": domain_entry["comment"],
                "status": {-1: "Malicious", 0: "Uncategorized", 1: "Benign"}.get(status_code, "Unknown"),
                "status_code": status_code,
                "security_categories": [str(c) for c in security_cats] if security_cats else [],
                "content_categories": [str(c) for c in content_cats] if content_cats else [],
                "dga_score": dga_score,
            })

        # --- Step 4: Detect critical categories across investigated domains ---
        critical_categories_found: set = set()
        critical_count = 0
        for inv in investigated:
            for cat in inv["security_categories"]:
                if cat in CRITICAL_CATEGORIES:
                    critical_categories_found.add(cat)
                    critical_count += 1

        malicious_count = sum(1 for d in investigated if d["status_code"] == -1)

        # --- Step 5: Get security policy categories ---
        categories_data, _ = await self._safe_request(
            "GET", f"{self.BASE_URL}/policies/v2/categories"
        )
        security_policy_categories = []
        if isinstance(categories_data, list):
            security_policy_categories = [
                {"name": c.get("label") or c.get("name", ""), "id": c.get("id", 0), "description": c.get("description", "")}
                for c in categories_data
                if c.get("type") == "security" or c.get("categoryTypeId") == 2
                or (c.get("label") or c.get("name", "")) in CRITICAL_CATEGORIES
            ]

        # --- Color status ---
        if malicious_count > 0 or len(critical_categories_found) > 5:
            status_color = "Red"
            top_cats = ", ".join(sorted(critical_categories_found)[:3])
            explanation = (
                f"Active threats detected: {malicious_count} malicious domain(s) in block lists, "
                f"{len(critical_categories_found)} critical threat categories"
                f"{f' ({top_cats})' if top_cats else ''}. "
                f"Investigate blocked domains immediately."
            )
        elif (
            any(d["status_code"] == 0 for d in investigated)
            or len(critical_categories_found) >= 1
            or any(d["dga_score"] > 50 for d in investigated)
        ):
            status_color = "Yellow"
            uncategorized_count = sum(1 for d in investigated if d["status_code"] == 0)
            explanation = (
                f"Potential threats: {len(critical_categories_found)} critical categories detected. "
                f"{uncategorized_count} uncategorized domain(s) need review."
            )
        else:
            status_color = "Green"
            explanation = (
                f"DNS threat posture is healthy: {len(all_blocked_domains)} domains in block lists, "
                f"all investigated domains are benign with no critical threat categories."
            )

        # --- Build flat table rows from investigated domains ---
        table_headers = ["domain", "status", "security_categories", "dga_score", "block_list", "comment"]
        table_rows = []
        for inv in investigated:
            sec_cats = ", ".join(inv["security_categories"][:3]) if inv["security_categories"] else "—"
            raw_comment = inv["comment"] or "—"
            comment = raw_comment[:80] + "..." if len(raw_comment) > 80 else raw_comment
            table_rows.append({
                "domain": inv["domain"],
                "status": inv["status"],
                "security_categories": sec_cats,
                "dga_score": inv["dga_score"],
                "block_list": inv["list_name"],
                "comment": comment,
            })

        # --- Build block list summary (compact one-liner) instead of full objects ---
        block_list_summary = ", ".join(
            f"{bl['name']}: {bl['domain_count']} domains"
            for bl in blocked_destination_lists[:5]
        )

        return APIResponseModel(
            status="success",
            projectName_fromUser="Demo (Organization-wide)",
            projectsData={
                "format": "table",
                "headers": table_headers,
                "rows": table_rows,
                "summary": {
                    "lookback_days": lookback_days,
                    "block_lists": block_list_summary,
                    "total_blocked_domains": total_blocked_domains,
                    "total_block_lists": len(blocked_destination_lists),
                    "critical_categories": sorted(critical_categories_found),
                },
            },
            totalProjectCount=1,
            issueCount=IssuesCountNGroup(
                total_count_dict={
                    "total_blocked_domains": total_blocked_domains,
                    "investigated_count": len(investigated),
                    "malicious": malicious_count,
                    "uncategorized": sum(1 for d in investigated if d["status_code"] == 0),
                    "benign": sum(1 for d in investigated if d["status_code"] == 1),
                    "critical_categories": len(critical_categories_found),
                    "high_dga_domains": sum(1 for d in investigated if d["dga_score"] and d["dga_score"] > 50),
                },
                project_level_counts=None,
            ),
            statusNExplanation=[
                StatusNExplanation(
                    status=status_color,
                    explanation=explanation,
                    grade=None,
                    metric_name="DNS Threat Activity",
                )
            ],
        )

    # ------------------------------------------------------------------
    # METHOD 4: Domain Investigation
    # ------------------------------------------------------------------
    async def investigate_domain(self, domain: str) -> APIResponseModel:
        """Investigate a specific domain using Umbrella Investigate API."""
        logger.info(f"=> [UMBRELLA] Investigating domain: {domain}")

        # API call 1: Categorization
        cat_url = f"{self.BASE_URL}/investigate/v2/domains/categorization/{domain}"
        cat_data, err1 = await self._safe_request("GET", cat_url)

        # API call 2: Security scores
        sec_url = f"{self.BASE_URL}/investigate/v2/security/name/{domain}"
        sec_data, err2 = await self._safe_request("GET", sec_url)

        # API call 3: WHOIS
        whois_url = f"{self.BASE_URL}/investigate/v2/whois/{domain}"
        whois_data, err3 = await self._safe_request("GET", whois_url)

        if err1 and err2 and err3:
            return APIResponseModel(
                status="error",
                projectName_fromUser=domain,
                errorMsg=f"Failed to investigate domain '{domain}': {err1}; {err2}; {err3}",
                projectsData=None,
                totalProjectCount=0,
                issueCount=None,
                statusNExplanation=None,
            )

        # Parse categorization
        cat_info = {}
        if cat_data:
            cat_info = cat_data.get(domain, cat_data) if isinstance(cat_data, dict) else {}
        domain_status = cat_info.get("status", 0)
        security_cats = cat_info.get("security_categories", [])
        content_cats = cat_info.get("content_categories", [])

        # Normalize category lists to strings
        if isinstance(security_cats, dict):
            security_cats = list(security_cats.values())
        if isinstance(content_cats, dict):
            content_cats = list(content_cats.values())

        # Parse security scores (HIGH-2: coerce all to numeric at parse time)
        security_data = sec_data or {}
        sec_scores = {
            "dga_score": _safe_float(security_data.get("dga_score")),
            "perplexity": _safe_float(security_data.get("perplexity")),
            "entropy": _safe_float(security_data.get("entropy")),
            "popularity": _safe_float(security_data.get("popularity")),
            "asn_score": _safe_float(security_data.get("asn_score")),
            "prefix_score": _safe_float(security_data.get("prefix_score")),
            "rip_score": _safe_float(security_data.get("rip_score")),
            "attack": security_data.get("attack") or "",
            "threat_type": security_data.get("threat_type") or "",
        }

        # Parse WHOIS
        whois_info = {}
        if whois_data:
            whois_info = {
                "registrant_name": whois_data.get("registrantName", ""),
                "created": whois_data.get("created", ""),
                "updated": whois_data.get("updated", ""),
                "expires": whois_data.get("expires", ""),
                "name_servers": whois_data.get("nameServers", []),
                "registrar_name": whois_data.get("registrarName", ""),
            }

        # Domain age
        domain_age_days = None
        if whois_info.get("created"):
            try:
                from dateutil import parser as date_parser
                created_dt = date_parser.parse(whois_info["created"])
                # CRITICAL-2: Force UTC if naive to prevent TypeError on subtraction
                if created_dt.tzinfo is None:
                    created_dt = created_dt.replace(tzinfo=timezone.utc)
                domain_age_days = (datetime.now(timezone.utc) - created_dt).days
            except Exception:
                pass

        # Color status
        status_map = {1: "Benign", 0: "Uncategorized", -1: "Malicious"}
        if domain_status == -1 or len(security_cats) > 0:
            status_color = "Red"
            explanation = (
                f"Domain '{domain}' is classified as MALICIOUS by Umbrella. "
                f"Security categories: {', '.join(str(c) for c in security_cats) if security_cats else 'flagged'}. "
                f"DGA Score: {sec_scores['dga_score']}, Popularity: {sec_scores['popularity']}."
            )
        elif domain_status == 0 or sec_scores["dga_score"] > 50 or (domain_age_days is not None and domain_age_days < 30):
            status_color = "Yellow"
            reasons = []
            if domain_status == 0:
                reasons.append("uncategorized")
            if sec_scores["dga_score"] > 50:
                reasons.append(f"high DGA score ({sec_scores['dga_score']})")
            if domain_age_days is not None and domain_age_days < 30:
                reasons.append(f"recently registered ({domain_age_days} days)")
            explanation = (
                f"Domain '{domain}' requires review: {', '.join(reasons)}. "
                f"Popularity: {sec_scores['popularity']}, "
                f"Entropy: {sec_scores['entropy']:.2f}."
            )
        else:
            status_color = "Green"
            explanation = (
                f"Domain '{domain}' is classified as BENIGN by Umbrella. "
                f"Content categories: {', '.join(str(c) for c in content_cats) if content_cats else 'none'}. "
                f"Popularity rank: {sec_scores['popularity']}."
            )

        return APIResponseModel(
            status="success",
            projectName_fromUser=domain,
            projectsData={
                "domain_investigation": {
                    "domain": domain,
                    "status": status_map.get(domain_status, "Unknown"),
                    "status_code": domain_status,
                    "security_categories": security_cats,
                    "content_categories": content_cats,
                    "security_scores": sec_scores,
                    "whois": whois_info,
                    "domain_age_days": domain_age_days,
                }
            },
            totalProjectCount=1,
            issueCount=IssuesCountNGroup(
                total_count_dict={
                    "domain_status": domain_status,
                    "security_categories": len(security_cats),
                    "dga_score": sec_scores["dga_score"],
                },
                project_level_counts=None,
            ),
            statusNExplanation=[
                StatusNExplanation(
                    status=status_color,
                    explanation=explanation,
                    grade=None,
                    metric_name="Domain Security Status",
                )
            ],
        )
