import asyncio
import logging
from typing import Any, List, Dict

from dotenv import load_dotenv

logging.basicConfig(level=logging.INFO, format="%(asctime)s - %(levelname)s - %(message)s")
logger = logging.getLogger(__name__)
from mcp.server.auth.provider import AccessToken, TokenVerifier
from mcp.server.auth.settings import AuthSettings
from fastmcp import FastMCP
from pydantic import ValidationError
from api.schema import ServiceNowDataInput, ServerResponseModel, PromptResponseInput
from servers.input_validaton import pydantic_error_handling
from settings import app_settings
from api.servicenow_api import ServiceNowClient

mcp_servicenow = FastMCP("ServiceNow Server")  ## port parameter here

# ---------------- MCP Tools ----------------

"""
@mcp_servicenow.tool(description="ServiceNow tool that fetches incidents by application name. It provides count of incidents grouped by priority and provides operational status of the application.",
                      tags={"servicenow", "incident", "priority", "state"})
async def get_incidents_by_application(input_data: ServiceNowDataInput) -> Dict:

    logger.info(f"=> got input data ServiceNow: {input_data}")
    
    # Validate Input
    try:
        ServiceNowDataInput.model_validate(input_data)
    except ValidationError as e:
        # Parse the validation errors
        error_details = pydantic_error_handling(e, input_data.model_dump())
        return ServerResponseModel(
            status="error",
            data=error_details,
            required_schema=ServiceNowDataInput.model_json_schema()
        )

    except Exception as err:
        return ServerResponseModel(
            status="error",
            data=str(err),
            required_schema=ServiceNowDataInput.model_json_schema()
        )


    service_now_client = ServiceNowClient(api_key=app_settings.snow_password.get_secret_value())

    resp = await service_now_client.get_incident_summary_by_application(input_data)

    return ServerResponseModel(
        status=resp.status,
        data=resp,
        relevant_prompt=None
    )
"""

@mcp_servicenow.tool(
    description="ServiceNow tool that fetches change request summary by application name. Groups results by priority and state.",
    tags={"servicenow", "change_request", "priority", "state"}
)
async def get_change_summary_by_application(input_data: ServiceNowDataInput) -> Dict:
    try:
        ServiceNowDataInput.model_validate(input_data)
    except ValidationError as e:
        error_details = pydantic_error_handling(e, input_data.model_dump())
        return ServerResponseModel(
            status="error",
            data=error_details,
            required_schema=ServiceNowDataInput.model_json_schema()
        )

    service_now_client = ServiceNowClient(api_key=app_settings.snow_password.get_secret_value())

    # Call async client method directly (no executor needed - truly async now)
    try:
        resp = await service_now_client.get_change_summary_by_application(input_data, emergency_only=False)
    except Exception as e:
        logger.error(f"ServiceNow change summary tool execution failed: {e}", exc_info=True)
        return ServerResponseModel(
            status="error",
            data={"error": str(e)},
            relevant_prompt=None
        )

    return ServerResponseModel(
        status=resp.status,
        data=resp.model_dump(),
        relevant_prompt=None
    ).model_dump()


@mcp_servicenow.tool(
    description="ServiceNow tool that fetches **emergency change request** summary by application name. Groups results by priority and state.",
    tags={"servicenow", "change_request", "emergency", "priority", "state"}
)
async def get_emergency_change_summary_by_application(input_data: ServiceNowDataInput) -> Dict:
    try:
        ServiceNowDataInput.model_validate(input_data)
    except ValidationError as e:
        error_details = pydantic_error_handling(e, input_data.model_dump())
        return ServerResponseModel(
            status="error",
            data=error_details,
            required_schema=ServiceNowDataInput.model_json_schema()
        )

    service_now_client = ServiceNowClient(api_key=app_settings.snow_password.get_secret_value())

    # Call async client method directly (no executor needed - truly async now)
    try:
        resp = await service_now_client.get_change_summary_by_application(input_data, emergency_only=True)
    except Exception as e:
        logger.error(f"ServiceNow emergency change tool execution failed: {e}", exc_info=True)
        return ServerResponseModel(
            status="error",
            data={"error": str(e)},
            relevant_prompt=None
        )

    return ServerResponseModel(
        status=resp.status,
        data=resp.model_dump(),
        relevant_prompt=None
    ).model_dump()


@mcp_servicenow.tool(
    description=("""
    Get detailed application information from the Configuration Management Database (CMDB) by application name.

    The tool Returns: An object containing 15 key fields:

        Ownership: App Owner, Business Owner, STS Sponsor, Support Group
        Status: Operational Status, Install Status
        Classification: Business Criticality, Application Category, Data Classification, LOB
        Context: Name, Used For, Application Domain, Data Hosting, STS Asset Name

    Usage: This tool directly answers questions like "Who owns [app]?", "What is the status of [app]?", or "How critical is [app]?"
    """
    ),
    tags={"servicenow", "cmdb", "application", "owner", "operational_status", "lob"}
)

async def get_cmdb_application_summary(input_data: ServiceNowDataInput) -> Dict:
    try:
        ServiceNowDataInput.model_validate(input_data)
    except ValidationError as e:
        error_details = pydantic_error_handling(e, input_data.model_dump())
        return ServerResponseModel(
            status="error",
            data=error_details,
            required_schema=ServiceNowDataInput.model_json_schema()
        )

    service_now_client = ServiceNowClient(api_key=app_settings.snow_password.get_secret_value())

    # Call async client method directly (no executor needed - truly async now)
    try:
        resp = await service_now_client.get_cmdb_application_summary(input_data)
    except Exception as e:
        logger.error(f"ServiceNow CMDB summary tool execution failed: {e}", exc_info=True)
        return ServerResponseModel(
            status="error",
            data={"error": str(e)},
            relevant_prompt=None
        )

    return ServerResponseModel(
        status=resp.status,
        data=resp.model_dump(),
        relevant_prompt=None
    ).model_dump()






