"""
Run from the repository root:
    uv run src/servers/server_statuspage.py
"""

import asyncio
import logging
from typing import Dict, Any

from pydantic import ValidationError
from fastmcp import FastMCP
from api.statuspage_api import StatuspageClient
from api.schema import StatuspageDataInput, ServerResponseModel, PromptResponseInput
from servers.input_validaton import pydantic_error_handling
from settings import app_settings


# ------------------------------------------------------------
# LOGGING CONFIGURATION
# ------------------------------------------------------------
logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)


# ------------------------------------------------------------
# CREATE FastMCP INSTANCE
# ------------------------------------------------------------
mcp_statuspage = FastMCP("Statuspage Server")


# =====================================================================
# TOOL 1: GET OUTAGE SUMMARY (INCIDENTS + DOWNTIME)
# =====================================================================
@mcp_statuspage.tool(
    description=(
        "Fetch **outage summary**, **uptime**, and **availability** data from Atlassian Statuspage.\n"
        "✅ PRIMARY TOOL for general uptime/availability queries!\n\n"
        "Use this tool when the user asks about:\n"
        "  • **uptime**, **availability**, **availability percentage**\n"
        "  • **outages**, **downtime**, **service disruption**\n"
        "  • **system availability**, **SLA**, **service level**\n"
        "  • **maintenance events**, **downtime incidents**\n\n"
        "❌ DO NOT confuse with Site24x7 (which is ONLY for synthetic/E2E monitoring).\n\n"
        "💡 Keywords: uptime, availability, outage, downtime, maintenance, system unavailable, "
        "service disruption, availability issue, SLA, uptime percentage."
    ),
    tags={
        "statuspage", "outage", "outages", "downtime", "availability",
        "uptime", "incident", "maintenance", "degraded", "disruption", "performance",
        "system-down", "service-impact", "service-availability", "summary", "sla"
    },
)
async def get_outage_summary(input_data: StatuspageDataInput) -> Dict:
    """Get outage summary including incidents + maintenance from Statuspage."""
    try:
        StatuspageDataInput.model_validate(input_data)
    except ValidationError as e:
        error_details = pydantic_error_handling(e, input_data.model_dump())
        return ServerResponseModel(
            status="error",
            data=error_details,
            required_schema=StatuspageDataInput.model_json_schema(),
        )

    except Exception as err:
        return ServerResponseModel(
            status="error",
            data=str(err),
            required_schema=StatuspageDataInput.model_json_schema(),
        )

    api_key = app_settings.statuspage_api_key.get_secret_value()
    page_id = app_settings.statuspage_page_id
    client = StatuspageClient(api_key=api_key, page_id=page_id)

    # Call async client method directly (no executor needed - truly async now)
    try:
        response = await client.get_incident_summary(
            lookback_days=input_data.lookback_days,
            asset_filter=input_data.asset_filter,
            mode="outage",  # ✅ explicitly tell the client this is outage mode
        )
    except Exception as e:
        logger.error(f"Statuspage outage summary tool execution failed: {e}", exc_info=True)
        return ServerResponseModel(
            status="error",
            data={"error": str(e)},
            relevant_prompt="statuspage_prompt_outages",
        )

    return ServerResponseModel(
        status=response.status,
        data=response,
        relevant_prompt="statuspage_prompt_outages",
    )


# =====================================================================
# TOOL 2: GET INCIDENT SUMMARY (INCIDENTS ONLY)
# =====================================================================
@mcp_statuspage.tool(
    description=(
        "Fetch **incident summary** (excluding maintenance and planned downtimes) from Atlassian Statuspage.\n"
        "Use this tool whenever the user asks about **incidents, incident counts, issue status, service issues, system failures, or problem reports**.\n"
        "Returns open and resolved incidents with priority mapping (P1–P5) and resolution details.\n\n"
        "💡 Keywords: incident, incidents, issue, issue status, service incident, production issue, failure, service disruption, site down, system issue, P1 incident."
    ),
    tags={
        "statuspage", "incident", "incidents", "issues", "failures", "disruption",
        "incident-summary", "incident-status", "problem", "service-issue", "site-down",
        "system-issue", "availability", "summary"
    },
)
async def get_incident_summary(input_data: StatuspageDataInput) -> Dict:
    """Get incidents only (no downtime or maintenance) from Statuspage."""
    try:
        StatuspageDataInput.model_validate(input_data)
    except ValidationError as e:
        error_details = pydantic_error_handling(e, input_data.model_dump())
        return ServerResponseModel(
            status="error",
            data=error_details,
            required_schema=StatuspageDataInput.model_json_schema(),
        )
    except Exception as err:
        return ServerResponseModel(
            status="error",
            data=str(err),
            required_schema=StatuspageDataInput.model_json_schema(),
        )

    api_key = app_settings.statuspage_api_key.get_secret_value()
    page_id = app_settings.statuspage_page_id
    client = StatuspageClient(api_key=api_key, page_id=page_id)

    # Call async client method directly (no executor needed - truly async now)
    try:
        # ✅ Tell the client to use "incident" mode (controls explanation text)
        response = await client.get_incident_summary(
            lookback_days=input_data.lookback_days,
            asset_filter=input_data.asset_filter,
            mode="incident",  # 👈 This ensures no downtime or maintenance details
        )
    except Exception as e:
        logger.error(f"Statuspage incident summary tool execution failed: {e}", exc_info=True)
        return ServerResponseModel(
            status="error",
            data={"error": str(e)},
            relevant_prompt="statuspage_prompt_incidents",
        )

    return ServerResponseModel(
        status=response.status,
        data=response,
        relevant_prompt="statuspage_prompt_incidents",
    )


# =====================================================================
# PROMPT: INCIDENT SUMMARY EXPLANATION
# =====================================================================
@mcp_statuspage.prompt(
    description=(
        "Explain the Statuspage **incident summary** (incident-only data). "
        "Focus only on actual incidents by priority and resolution state."
    ),
    tags={"statuspage", "incident", "incidents", "incident-summary", "availability"},
)
async def statuspage_prompt_incidents(promptinput: PromptResponseInput = None) -> str:
    prompt_text = """
    The Statuspage **incident summary** lists only real incidents,
    excluding scheduled maintenance or downtime duration metrics.

    ### Priority Mapping:
    - P1 (Critical): Complete outage or major user impact
    - P2 (Major): Partial outage or degraded performance
    - P3 (Minor): Minor or localized issue
    - P4/P5: Informational or non-impacting issues

    ### How to Interpret:
    - Count of incidents per priority reflects system stability.
    - No downtime durations are included in this mode.

    ### Example:
    **Application:** Reading Clubs Online CA  
    **Status:** Green – Total 1 Incident (Critical, resolved)  

    **Explanation:**  
    Only 1 P1 incident was reported and has been resolved. No other open incidents exist.
    """
    return prompt_text


# =====================================================================
# PROMPT: OUTAGE SUMMARY EXPLANATION
# =====================================================================
@mcp_statuspage.prompt(
    description=(
        "Explain the Statuspage **outage summary** (incidents + maintenance). "
        "Includes both downtime duration and incident details."
    ),
    tags={"statuspage", "outage", "outages", "incident", "downtime", "availability"},
)
async def statuspage_prompt_outages(promptinput: PromptResponseInput = None) -> str:
    prompt_text = """
    The Statuspage **outage summary** includes all reported incidents and maintenance events.

    ### Priority Mapping:
    - P1 (Critical): Major outage or total service disruption
    - P2 (Major): Partial outage or degraded performance
    - P3 (Minor): Minor user impact
    - P4 (Maintenance): Scheduled or planned downtime
    - P5 (Informational): Non-impacting update

    ### How to Interpret:
    - P1/P2 incidents represent high severity events.
    - P4 events indicate planned maintenance.
    - Total downtime duration sums all events in the lookback window.

    ### Example:
    **Application:** CMDM  
    **Status:** Yellow – 2 Events (1 P1, 1 Maintenance)  
    **Total Downtime:** 6.7 hours  

    **Explanation:**  
    CMDM experienced one major outage and one maintenance event in the last 30 days.
    Total downtime was 6.7 hours across all components.
    """
    return prompt_text


# =====================================================================
# LOCAL EXECUTION (for testing)
# =====================================================================
if __name__ == "__main__":
    async def main():
        # Test incident-only endpoint
        print("=== INCIDENT SUMMARY TEST ===")
        test_incident_input = StatuspageDataInput(lookback_days=50, asset_filter="rco ca")
        incident_result = await get_incident_summary(test_incident_input)
        print(incident_result.model_dump())

        # Test outage endpoint
        print("\n=== OUTAGE SUMMARY TEST ===")
        test_outage_input = StatuspageDataInput(lookback_days=50, asset_filter="rco ca")
        outage_result = await get_outage_summary(test_outage_input)
        print(outage_result.model_dump())

    asyncio.run(main())
