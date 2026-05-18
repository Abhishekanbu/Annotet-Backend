"""
Run from the repository root:
    uv run examples/snippets/servers/oauth_server.py
"""

import asyncio
from typing import Any

from dotenv import load_dotenv
from mcp.server.auth.provider import AccessToken, TokenVerifier
from mcp.server.auth.settings import AuthSettings
from fastmcp import FastMCP
from pydantic import ValidationError
from api.schema import OpenWeatherDataInput
from servers.input_validaton import pydantic_error_handling
from api.weather_data import OpenWeatherClient
from typing import Dict
from settings import app_settings


class SimpleTokenVerifier(TokenVerifier):
    """Simple token verifier for demonstration."""

    async def verify_token(self, token: str) -> AccessToken | None:
        pass  # This is where you would implement actual token validation


# Create FastMCP instance as a Resource Server
mcp_weather = FastMCP("Weather Data")  ## port parameter here


@mcp_weather.tool(description="Tool to get weather details for a given location")
async def get_weather_for_locaton(data: OpenWeatherDataInput) -> Dict:
    "Tool to get weather details for a given location"

    # Validate Input
    try:
        OpenWeatherDataInput.model_validate(data)
    except ValidationError as e:
        # Parse the validation errors
        error_details = pydantic_error_handling(e, data.model_dump())
        
        return {"status": "error", "data": error_details, "required_schema": OpenWeatherDataInput.model_json_schema()}

    # result = await ctx.elicit(
    #    message="Please provide the information",
    #    response_type=OpenWeatherData
    # )

    # if result.action == "accept":
    # data_from_user: OpenWeatherData = result.data

    client = OpenWeatherClient(api_key=app_settings.weather_api.get_secret_value())
    resp = await client.get_weather_for_locaton(
        location=data.city_name + "," + data.country_name
    )

    # elif result.action == "decline":
    #    return "Information not provided"
    # else:  # cancel
    #    return "Operation cancelled"

    # print(resp)

    return {"status": "success", "data": resp}

