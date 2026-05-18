"""Jira Tickets MCP Server"""
from fastmcp import FastMCP
from pydantic import BaseModel, Field
from typing import Optional, Dict
from api.jira_tickets_adapter import JiraTicketsSQLAdapter
import logging

logger = logging.getLogger(__name__)

mcp_jira_tickets = FastMCP("Jira Tickets Server")


class JiraTicketsInput(BaseModel):
    project_key: Optional[str] = Field(default=None, description="Project key: orion-portal, aurora-search, etc.")
    status: Optional[str] = Field(default=None, description="Status: Open, In Progress, In Review, Done, Closed")
    priority: Optional[str] = Field(default=None, description="Priority: Highest, High, Medium, Low, Lowest")
    assignee: Optional[str] = Field(default=None, description="Assignee name")
    reporter: Optional[str] = Field(default=None, description="Reporter name")
    ticket_type: Optional[str] = Field(default=None, description="Ticket type: Story, Task, Bug, Epic, Sub-task")
    sprint_name: Optional[str] = Field(default=None, description="Sprint name")
    limit: int = Field(default=100, description="Maximum number of records to return")


@mcp_jira_tickets.tool()
async def query_jira_tickets(input_data: JiraTicketsInput) -> Dict:
    """
    Query Jira tickets with fine-grained filters.
    
    Examples:
    - Show me open tickets
    - Show me high priority tickets
    - Show me tickets for orion-portal
    - Show me bugs in Sprint 4
    """
    adapter = JiraTicketsSQLAdapter()
    result = adapter.query_data(
        project_key=input_data.project_key,
        status=input_data.status,
        priority=input_data.priority,
        assignee=input_data.assignee,
        reporter=input_data.reporter,
        ticket_type=input_data.ticket_type,
        sprint_name=input_data.sprint_name,
        limit=input_data.limit
    )
    
    return {
        "status": result.status,
        "data": result.model_dump(),
        "structuredContent": {
            "data": result.model_dump()
        }
    }
