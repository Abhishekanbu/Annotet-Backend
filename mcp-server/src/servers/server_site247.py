"""
Run from the repository root:
    uv run servers/server_site24x7.py
"""

import asyncio
import logging
from typing import Dict

from dotenv import load_dotenv
from fastmcp import FastMCP
from pydantic import ValidationError

# ✅ API Client Import
from api.site24x7_api import Site24x7Client
from api.schema import (
    ServerResponseModel,
    PromptResponseInput,
    Site24x7DataInput,
)
from servers.input_validaton import pydantic_error_handling
from settings import app_settings

logging.basicConfig(level=logging.INFO, format="%(asctime)s - %(levelname)s - %(message)s")
logger = logging.getLogger(__name__)

mcp_site24x7 = FastMCP("Site24x7 MCP Server")

# -------------------------------------------------------------------
# TOOL 1: E2E KPI (uses project-aware tag filtering)
# -------------------------------------------------------------------
@mcp_site24x7.tool(
    description=(
        "Fetch 30-day Site24x7 **E2E/Synthetic Monitoring** KPI for a specific project.\n"
        "⚠️ ONLY use this tool when user EXPLICITLY asks for:\n"
        "  • 'E2E monitoring', 'end-to-end tests', 'synthetic tests'\n"
        "  • 'site24x7' by name\n\n"
        "❌ DO NOT use for general 'uptime' or 'availability' queries!\n"
        "   → Use statuspage_get_outage_summary instead for general uptime/availability.\n\n"
        "💡 Keywords: E2E monitoring, synthetic tests, end-to-end monitoring, site24x7."
    ),
    tags={"site24x7", "monitoring", "E2E", "synthetic", "end-to-end"},
)
async def get_e2e_monitoring_status(input_data: Site24x7DataInput) -> Dict:
    logger.info(f"=> [SITE24x7] Received input data: {input_data}")

    try:
        Site24x7DataInput.model_validate(input_data)
    except ValidationError as e:
        error_details = pydantic_error_handling(e, input_data.model_dump())
        return ServerResponseModel(status="error", data=error_details)

    site_client = Site24x7Client(
        access_token=(app_settings.site24x7_token.get_secret_value() if app_settings.site24x7_token else "")
    )

    # Call async client method directly (no executor needed - truly async now)
    try:
        resp = await site_client.get_tagwise_monthly_summary(project_name=input_data.project_name)
    except Exception as e:
        logger.error(f"Site24x7 E2E monitoring tool execution failed: {e}", exc_info=True)
        return ServerResponseModel(
            status="error",
            data={"error": str(e)},
            relevant_prompt="site24x7_prompt_e2e_monitoring",
        )

    return ServerResponseModel(
        status=resp.status,
        data=resp,
        relevant_prompt="site24x7_prompt_e2e_monitoring",
    )


# -------------------------------------------------------------------
# TOOL 2: Tagwise Monthly Summary (all apps)
# -------------------------------------------------------------------
@mcp_site24x7.tool(
    description=(
        "Fetches 30-day **synthetic monitoring** summary grouped by Site24x7 tags.\n"
        "⚠️ ONLY use this tool when user EXPLICITLY asks for:\n"
        "  • 'site24x7 summary', 'synthetic monitoring summary'\n"
        "  • 'site24x7' by name\n\n"
        "❌ DO NOT use for general 'uptime' or 'availability' queries!\n"
        "   → Use statuspage_get_outage_summary instead for general uptime/availability.\n\n"
        "💡 Keywords: site24x7 summary, synthetic monitoring summary."
    ),
    tags={"site24x7", "monitoring", "synthetic", "tags", "monthly"},
)
async def get_tagwise_monthly_summary() -> Dict:
    site_client = Site24x7Client(
        access_token=(app_settings.site24x7_token.get_secret_value() if app_settings.site24x7_token else "")
    )

    # Call async client method directly (no executor needed - truly async now)
    try:
        resp = await site_client.get_tagwise_monthly_summary()
    except Exception as e:
        logger.error(f"Site24x7 tagwise summary tool execution failed: {e}", exc_info=True)
        return ServerResponseModel(
            status="error",
            data={"error": str(e)},
            relevant_prompt="site24x7_prompt_tag_summary"
        )

    return ServerResponseModel(status=resp.status, data=resp, relevant_prompt="site24x7_prompt_tag_summary")


# -------------------------------------------------------------------
# PROMPTS
# -------------------------------------------------------------------
@mcp_site24x7.prompt(
    description="Explains Site24x7 E2E Monitoring KPI interpretation.",
    tags={"site24x7", "E2E", "KPI"},
)
async def site24x7_prompt_e2e_monitoring(promptinput: PromptResponseInput = None) -> str:
    return """
    ### 🧭 Site24x7 E2E Monitoring KPI
    Shows 30-day uptime and performance summary.
    - 🟩 ≥99%
    - 🟨 95–98.99%
    - 🟥 <95%
    """


@mcp_site24x7.prompt(
    description="Explains Site24x7 Tagwise Monthly Summary interpretation.",
    tags={"site24x7", "tags", "summary"},
)
async def site24x7_prompt_tag_summary(promptinput: PromptResponseInput = None) -> str:
    return """
    ### 📅 Site24x7 Tagwise Monthly Summary
    Aggregates uptime and availability by Site24x7 tags over the past 30 days.
    """


# -------------------------------------------------------------------
# MAIN ENTRYPOINT
# -------------------------------------------------------------------
if __name__ == "__main__":
    logger.info("🚀 Starting Site24x7 MCP Server...")
    mcp_site24x7.run(transport="http", host="0.0.0.0", port=8010)
