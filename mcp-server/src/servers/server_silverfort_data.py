"""Silverfort MCP Server"""
from fastmcp import FastMCP
from pydantic import BaseModel, Field
from typing import Optional, Dict
from api.silverfort_adapter import SilverfortSQLAdapter
import logging

logger = logging.getLogger(__name__)

mcp_silverfort_data = FastMCP("Silverfort Data Server")


class SilverfortDataInput(BaseModel):
    table_type: str = Field(default='alerts', description="Table to query: 'alerts' or 'auth_logs'")
    severity: Optional[str] = Field(default=None, description="Alert severity: HIGH, MEDIUM, LOW (alerts only)")
    status: Optional[str] = Field(default=None, description="Alert status: Open, Acknowledged, Resolved (alerts only)")
    category: Optional[str] = Field(default=None, description="Alert category (alerts only)")
    alert_type: Optional[str] = Field(default=None, description="Alert type (alerts only)")
    auth_status: Optional[str] = Field(default=None, description="Auth status: Success, Failed (auth_logs only)")
    mfa_used: Optional[bool] = Field(default=None, description="MFA used: true/false (auth_logs only)")
    risk_score_min: Optional[int] = Field(default=None, description="Minimum risk score (auth_logs only)")
    risk_score_max: Optional[int] = Field(default=None, description="Maximum risk score (auth_logs only)")
    location: Optional[str] = Field(default=None, description="Location filter (auth_logs only)")
    limit: int = Field(default=100, description="Maximum number of records to return")


@mcp_silverfort_data.tool()
async def query_silverfort_data(input_data: SilverfortDataInput) -> Dict:
    """
    Query Silverfort alerts or authentication logs.
    
    Examples:
    - Show me Silverfort alerts
    - Show me high severity Silverfort alerts
    - Show me failed authentication attempts
    - Show me Silverfort auth logs with MFA
    """
    adapter = SilverfortSQLAdapter()
    result = adapter.query_data(
        table_type=input_data.table_type,
        severity=input_data.severity,
        status=input_data.status,
        category=input_data.category,
        alert_type=input_data.alert_type,
        auth_status=input_data.auth_status,
        mfa_used=input_data.mfa_used,
        risk_score_min=input_data.risk_score_min,
        risk_score_max=input_data.risk_score_max,
        location=input_data.location,
        limit=input_data.limit
    )
    
    return {
        "status": result.status,
        "data": result.model_dump(),
        "structuredContent": {
            "data": result.model_dump()
        }
    }
