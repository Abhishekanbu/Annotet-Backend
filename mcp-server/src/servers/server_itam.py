"""ITAM MCP Server"""
from fastmcp import FastMCP
from pydantic import BaseModel, Field
from typing import Optional, Dict
from api.itam_adapter import ITAMSQLAdapter
import logging

logger = logging.getLogger(__name__)

mcp_itam = FastMCP("ITAM Server")


class ITAMDataInput(BaseModel):
    table_type: str = Field(default='assets', description="Table to query: 'assets' or 'ci'")
    asset_type: Optional[str] = Field(default=None, description="Asset type: Laptop, Switch, etc. (assets only)")
    status: Optional[str] = Field(default=None, description="Status: Active, In Storage, Retired, etc.")
    location: Optional[str] = Field(default=None, description="Location filter (assets only)")
    department: Optional[str] = Field(default=None, description="Department: HR, Sales, IT, etc. (assets only)")
    category: Optional[str] = Field(default=None, description="Category: Network, Peripheral, etc. (assets only)")
    condition: Optional[str] = Field(default=None, description="Condition: Good, Fair, Poor (assets only)")
    environment: Optional[str] = Field(default=None, description="Environment: Dev, Prod, Staging (ci only)")
    cloud_provider: Optional[str] = Field(default=None, description="Cloud provider: AWS, Azure, On-Prem (ci only)")
    region: Optional[str] = Field(default=None, description="Region filter (ci only)")
    os: Optional[str] = Field(default=None, description="OS: Linux, Windows (ci only)")
    limit: int = Field(default=100, description="Maximum number of records to return")


@mcp_itam.tool()
async def query_itam_data(input_data: ITAMDataInput) -> Dict:
    """
    Query ITAM assets or configuration items.
    
    Examples:
    - Show me all laptops
    - Show me retired assets
    - Show me production CIs
    - Show me AWS infrastructure
    """
    adapter = ITAMSQLAdapter()
    result = adapter.query_data(
        table_type=input_data.table_type,
        asset_type=input_data.asset_type,
        status=input_data.status,
        location=input_data.location,
        department=input_data.department,
        category=input_data.category,
        condition=input_data.condition,
        environment=input_data.environment,
        cloud_provider=input_data.cloud_provider,
        region=input_data.region,
        os=input_data.os,
        limit=input_data.limit
    )
    
    return {
        "status": result.status,
        "data": result.model_dump(),
        "structuredContent": {
            "data": result.model_dump()
        }
    }
