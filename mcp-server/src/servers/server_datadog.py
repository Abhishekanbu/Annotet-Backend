"""DataDog MCP Server"""
from fastmcp import FastMCP
from pydantic import BaseModel, Field
from typing import Optional, Dict
from api.datadog_adapter import DatadogSQLAdapter
import logging

logger = logging.getLogger(__name__)

mcp_datadog = FastMCP("DataDog Server")


class DataDogLogsInput(BaseModel):
    service_name: Optional[str] = Field(default=None, description="Service name to filter")
    log_level: Optional[str] = Field(default=None, description="Log level: INFO, WARN, ERROR, FATAL")
    environment: Optional[str] = Field(default=None, description="Environment: production, staging, development")
    error_type: Optional[str] = Field(default=None, description="Error type to filter")
    limit: int = Field(default=100, description="Maximum number of logs to return")


@mcp_datadog.tool()
async def query_datadog_data(input_data: DataDogLogsInput) -> Dict:
    """
    Query DataDog logs from datadog_logs table.
    
    Examples:
    - Show me DataDog error logs
    - Show me DataDog logs for production environment
    - What are the fatal errors in DataDog?
    """
    adapter = DatadogSQLAdapter()
    result = adapter.query_logs(
        service_name=input_data.service_name,
        log_level=input_data.log_level,
        environment=input_data.environment,
        error_type=input_data.error_type,
        limit=input_data.limit
    )
    
    return {
        "status": result.status,
        "data": result.model_dump(),
        "structuredContent": {
            "data": result.model_dump()
        }
    }
