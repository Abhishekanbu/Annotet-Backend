"""Dynatrace MCP Server"""
from fastmcp import FastMCP
from pydantic import BaseModel, Field
from typing import Optional, Dict
from api.dynatrace_adapter import DynatraceAdapter
from api.schema import ServerResponseModel
import logging

logger = logging.getLogger(__name__)

mcp_dynatrace = FastMCP("Dynatrace Server")


class DynatraceLogsInput(BaseModel):
    service_name: Optional[str] = Field(default=None, description="Service name to filter (e.g., 'search-service', 'auth-service')")
    log_level: Optional[str] = Field(default=None, description="Log level: INFO, WARN, ERROR, FATAL")
    limit: int = Field(default=100, description="Maximum number of logs to return")


class DynatraceMetricsInput(BaseModel):
    service_name: Optional[str] = Field(default=None, description="Service name to filter")
    metric_name: Optional[str] = Field(default=None, description="Metric name: cpu_usage, memory_usage")
    limit: int = Field(default=100, description="Maximum number of metrics to return")


@mcp_dynatrace.tool()
async def query_dynatrace_logs(input_data: DynatraceLogsInput) -> Dict:
    """
    Query Dynatrace logs from dt_logs table.
    
    Examples:
    - Show me Dynatrace error logs
    - What are the authentication exceptions?
    - Show me logs for search-service
    """
    logger.info(f"Querying Dynatrace logs: service={input_data.service_name}, level={input_data.log_level}")
    
    adapter = DynatraceAdapter()
    result = adapter.query_logs(
        service_name=input_data.service_name,
        log_level=input_data.log_level,
        limit=input_data.limit
    )
    
    return ServerResponseModel(
        status=result.status,
        data=result.model_dump()
    ).model_dump()


@mcp_dynatrace.tool()
async def query_dynatrace_metrics(input_data: DynatraceMetricsInput) -> Dict:
    """
    Query Dynatrace metrics from dt_metrics table.
    
    Examples:
    - What is the CPU usage for payment-service?
    - Show me memory usage across all services
    - Which services have high CPU usage?
    """
    logger.info(f"Querying Dynatrace metrics: service={input_data.service_name}, metric={input_data.metric_name}")
    
    adapter = DynatraceAdapter()
    result = adapter.query_metrics(
        service_name=input_data.service_name,
        metric_name=input_data.metric_name,
        limit=input_data.limit
    )
    
    return ServerResponseModel(
        status=result.status,
        data=result.model_dump()
    ).model_dump()
