"""
Run from the repository root:
    uv run servers/server_opsgenie.py
"""

import asyncio
import logging
from typing import Dict

from dotenv import load_dotenv
from fastmcp import FastMCP
from pydantic import ValidationError

# ✅ Demo-style imports
from api.opsgenie_api import OpsgenieClient
from api.schema import (
    ServerResponseModel,
    PromptResponseInput,
)
from servers.input_validaton import pydantic_error_handling
from settings import app_settings
from helper_methods import check_for_project_name_mapping  # ✅ Added mapping import

# ------------------------------------------------------------
# LOGGING CONFIGURATION
# ------------------------------------------------------------
logging.basicConfig(level=logging.INFO, format="%(asctime)s - %(levelname)s - %(message)s")
logger = logging.getLogger(__name__)

# ------------------------------------------------------------
# CREATE FastMCP INSTANCE
# ------------------------------------------------------------
mcp_opsgenie = FastMCP("Opsgenie MCP Server")

# -------------------------------------------------------------------
# TOOL 1: get_opsgenie_alert_metrics
# -------------------------------------------------------------------
@mcp_opsgenie.tool(
    description=(
        "Fetches Opsgenie MTTA or MTTR metrics for alerts/incidents "
        "over a configurable period (1 month or 2 months). "
        "Applies Demo SLA color thresholds for alert responsiveness and resolution."
    ),
    tags={"opsgenie", "alerts", "incidents", "mtta", "mttr", "sla"},
)
async def get_opsgenie_alert_metrics(
    project_name: str,
    period: str = "1m",
    metric_type: str = "both"  # "mtta", "mttr", or "both"
) -> Dict:
    """
    Compute MTTA (Mean Time to Acknowledge) or MTTR (Mean Time to Resolve)
    for Opsgenie alerts over the specified period (1m or 2m),
    applying SLA logic:
      - MTTA: Critical/High/Medium ≤15 min; Low ≤60 min
      - MTTR: Critical/High ≤4 hours
    """
    logger.info(
        f"=> [OPSGENIE] Received request for tag='{project_name}', "
        f"period='{period}', metric_type='{metric_type}'"
    )

    # ✅ Step 1: Resolve project mapping before API call
    try:
        mapping = check_for_project_name_mapping(project_name, "opsgenie")
        if mapping and getattr(mapping, "projectNames", None):
            mapped_project = mapping.projectNames
            logger.info(f"=> [OPSGENIE] Mapped '{project_name}' → '{mapped_project}' before API call")
        else:
            mapped_project = project_name
            logger.warning(f"⚠️ No mapping found for '{project_name}', using original value")
    except Exception as e:
        logger.error(f"❌ Mapping error for '{project_name}': {e}")
        mapped_project = project_name

    # Call async client method directly (no executor needed - truly async now)
    try:
        # Step 2: Initialize Opsgenie API Client (inside try to catch missing API key)
        ops_client = OpsgenieClient(
            api_key=(app_settings.opsgenie_api_key.get_secret_value() if app_settings.opsgenie_api_key else "")
        )
        # ✅ Step 3: Fetch MTTA or MTTR or both, depending on user request
        resp = await ops_client.get_mtta_mttr_by_tag(
            tag_name=mapped_project,
            period=period,
            metric_type=metric_type.lower(),
        )
    except Exception as e:
        logger.error(f"OpsGenie alert metrics tool execution failed: {e}", exc_info=True)
        return ServerResponseModel(
            status="error",
            data={"error": str(e)},
            relevant_prompt="opsgenie_prompt_alert_metrics",
        )

    # Step 4: Return standardized MCP response
    return ServerResponseModel(
        status=resp.status,
        data=resp,
        relevant_prompt="opsgenie_prompt_alert_metrics",
    )


# -------------------------------------------------------------------
# TOOL 3: get_opsgenie_alert_fatigue
# -------------------------------------------------------------------
@mcp_opsgenie.tool(
    description=(
        "Fetches Opsgenie Alert Fatigue metrics for alerts over a configurable period "
        "(1 month or 2 months). Calculates false positive percentage and color thresholds."
    ),
    tags={"opsgenie", "alerts", "alert_fatigue", "false_positives", "sla"},
)
async def get_opsgenie_alert_fatigue(
    project_name: str,
    period: str = "1m",
) -> Dict:
    """
    Compute Opsgenie Alert Fatigue (False Positives Ratio)
    - Red: ≥ 40%
    - Yellow: 10–39%
    - Green: < 10%
    """
    logger.info(f"=> [OPSGENIE] Received request for Alert Fatigue | tag='{project_name}', period='{period}'")

    # ✅ Step 1: Resolve project mapping before API call
    try:
        mapping = check_for_project_name_mapping(project_name, "opsgenie")
        if mapping and getattr(mapping, "projectNames", None):
            mapped_project = mapping.projectNames
            logger.info(f"=> [OPSGENIE] Mapped '{project_name}' → '{mapped_project}' before API call")
        else:
            mapped_project = project_name
            logger.warning(f"⚠️ No mapping found for '{project_name}', using original value")
    except Exception as e:
        logger.error(f"❌ Mapping error for '{project_name}': {e}")
        mapped_project = project_name

    # Call async client method directly (no executor needed - truly async now)
    try:
        # Step 2: Initialize Opsgenie Client (inside try to catch missing API key)
        ops_client = OpsgenieClient(
            api_key=(app_settings.opsgenie_api_key.get_secret_value() if app_settings.opsgenie_api_key else "")
        )
        # ✅ Step 3: Fetch Alert Fatigue
        resp = await ops_client.get_alert_fatigue_by_tag(
            tag_name=mapped_project,
            period=period,
        )
    except Exception as e:
        logger.error(f"OpsGenie alert fatigue tool execution failed: {e}", exc_info=True)
        return ServerResponseModel(
            status="error",
            data={"error": str(e)},
            relevant_prompt="opsgenie_prompt_alert_fatigue",
        )

    # Step 4: Return standardized response
    return ServerResponseModel(
        status=resp.status,
        data=resp,
        relevant_prompt="opsgenie_prompt_alert_fatigue",
    )


# -------------------------------------------------------------------
# TOOL 2: get_overall_opsgenie_summary
# -------------------------------------------------------------------
@mcp_opsgenie.tool(
    description=(
        "Aggregates Opsgenie alert responsiveness and resolution metrics "
        "across all monitored tags for the selected period (1m or 2m). "
        "Returns organization-wide MTTA and MTTR color-coded summary."
    ),
    tags={"opsgenie", "alerts", "incidents", "overall", "summary"},
)
async def get_overall_opsgenie_summary(period: str = "1m") -> Dict:
    """
    Fetches Opsgenie MTTA/MTTR metrics for all alerts (no tag filter),
    showing overall operational responsiveness for a given month window.
    """
    logger.info(f"=> [OPSGENIE] Fetching overall Opsgenie alert summary for period={period}")

    # Call async client method directly (no executor needed - truly async now)
    try:
        # Step 1: Initialize client (inside try to catch missing API key)
        ops_client = OpsgenieClient(
            api_key=(app_settings.opsgenie_api_key.get_secret_value() if app_settings.opsgenie_api_key else "")
        )
        # ✅ Step 2: Fetch both MTTA & MTTR for all alerts
        resp = await ops_client.get_mtta_mttr_by_tag(
            tag_name=None,
            period=period,
            metric_type="both",
        )
    except Exception as e:
        logger.error(f"OpsGenie overall summary tool execution failed: {e}", exc_info=True)
        return ServerResponseModel(
            status="error",
            data={"error": str(e)},
            relevant_prompt="opsgenie_prompt_overall_summary",
        )

    # Step 3: Return standardized response
    return ServerResponseModel(
        status=resp.status,
        data=resp,
        relevant_prompt="opsgenie_prompt_overall_summary",
    )


# -------------------------------------------------------------------
# PROMPT 1: opsgenie_prompt_alert_metrics
# -------------------------------------------------------------------
@mcp_opsgenie.prompt(
    description="Explains how Opsgenie MTTA and MTTR are calculated and interpreted under Demo SLA policy.",
    tags={"opsgenie", "sla", "metrics", "mtta", "mttr", "alerts"},
)
async def opsgenie_prompt_alert_metrics(promptinput: PromptResponseInput = None) -> str:
    """Provide detailed explanation for Opsgenie MTTA/MTTR SLA logic."""

    return """
    ### ⚙️ Opsgenie MTTA & MTTR SLA Metrics

    **MTTA (Mean Time to Acknowledge)**  
    - Measures how quickly teams respond to alerts.  
    - Defined as the average time between alert creation and acknowledgement.

    **MTTR (Mean Time to Resolve)**  
    - Measures how quickly issues are resolved after they occur.  
    - Defined as the average time between alert creation and closure.

    #### Demo SLA Thresholds

    **🟩 MTTA (Green)**
    - Critical / High / Medium ≤ 15 min  
    - Low ≤ 60 min  

    **🟥 MTTA (Red)**
    - Critical / High / Medium > 15 min  
    - Low > 60 min  

    **🟩 MTTR (Green)**
    - Critical / High ≤ 4 hours (240 min)

    **🟥 MTTR (Red)**
    - Critical / High > 4 hours  

    The MCP tool applies these SLA thresholds to determine overall color-coded health
    for each application or service monitored via Opsgenie.
    """


# -------------------------------------------------------------------
# PROMPT 3: opsgenie_prompt_alert_fatigue
# -------------------------------------------------------------------
@mcp_opsgenie.prompt(
    description="Explains how Opsgenie Alert Fatigue is calculated and color-coded based on false positive ratios.",
    tags={"opsgenie", "alert_fatigue", "sla"},
)
async def opsgenie_prompt_alert_fatigue(promptinput: PromptResponseInput = None) -> str:
    """Provide detailed explanation for Opsgenie Alert Fatigue logic."""

    return """
    ### ⚙️ Opsgenie Alert Fatigue Metric

    **Definition:**  
    Alert Fatigue measures the percentage of alerts that are false positives
    (closed automatically within 1 minute of creation).

    #### Demo SLA Color Thresholds
    - 🟥 **Red:** ≥ 40% of alerts are false positives  
    - 🟨 **Yellow:** 10% ≤ false positives < 40%  
    - 🟩 **Green:** false positives < 10%

    A higher percentage indicates excessive noise in the alerting system,
    leading to reduced reliability and increased alert fatigue among on-call teams.
    """


# -------------------------------------------------------------------
# PROMPT 2: opsgenie_prompt_overall_summary
# -------------------------------------------------------------------
@mcp_opsgenie.prompt(
    description="Describes how the overall Opsgenie SLA performance summary is computed and interpreted.",
    tags={"opsgenie", "sla", "summary", "alerts"},
)
async def opsgenie_prompt_overall_summary(promptinput: PromptResponseInput = None) -> str:
    """Provide context for overall Opsgenie MTTA/MTTR summary view."""

    return """
    ### 🧩 Opsgenie Organization-Level MTTA/MTTR Summary

    This summary aggregates alert responsiveness (MTTA) and resolution (MTTR)
    across **all monitored projects or teams** in Opsgenie.

    - 🟥 **Red:** SLA breached — slow acknowledgment (>15 min for High/Critical) or resolution (>4h).  
    - 🟩 **Green:** SLA within acceptable thresholds.

    These metrics are key performance indicators for DevOps and SRE teams,
    reflecting alert handling efficiency and incident recovery speed.
    """


# -------------------------------------------------------------------
# MAIN ENTRYPOINT
# -------------------------------------------------------------------
if __name__ == "__main__":
    logger.info("🚀 Starting Opsgenie MCP Server...")
    mcp_opsgenie.run(
        transport="http",
        host="0.0.0.0",
        port=8020,  # distinct port from Site24x7 server
    )
