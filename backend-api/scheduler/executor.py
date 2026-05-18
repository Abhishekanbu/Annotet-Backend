"""
scheduler/executor.py
Tool executor registry and base handler class.

Each tool gets a handler that receives resolved config values
(endpoint, auth, dates, projects) and returns an ExecutionResult.
Register handlers in HANDLER_REGISTRY at the bottom of this file.
"""

from __future__ import annotations

import abc
import logging
from dataclasses import dataclass
from datetime import date
from typing import Any, Optional

from scheduler.models import ExecutionResult, JobConfig
from scheduler.vault import resolve_secret

logger = logging.getLogger("scheduler.executor")


# ── Resolved config passed to every handler ───────────────

@dataclass
class ResolvedJobContext:
    """
    Pre-resolved values from JobConfig — everything your tool code needs.
    No vault paths, no raw config objects — just the usable values.
    """
    tool_key: str
    endpoint: str
    auth_header: Optional[str]     # resolved Authorization header value (e.g. "Bearer abc123")
    auth_token: Optional[str]      # resolved API key / token value
    projects: list[str]            # scoped project identifiers
    historical: bool               # whether this is a historical backfill
    date_start: Optional[date]     # start of date window (None for non-historical daily)
    date_end: Optional[date]       # end of date window
    config_version: int            # which config version is running
    extra: dict[str, Any]          # escape hatch for tool-specific config


# ── Base handler (abstract) ───────────────────────────────

class BaseToolHandler(abc.ABC):
    """
    Subclass this for each tool. Implement fetch_data() with your
    existing API-calling code. The framework handles:
      - vault secret resolution
      - run record lifecycle (pending → running → success/failed)
      - timeout enforcement
      - retry orchestration

    You just fetch data and return counts.
    """

    @property
    @abc.abstractmethod
    def tool_key(self) -> str:
        """Must match the tool_key in import_tools, e.g. 'qualys'."""
        ...

    @abc.abstractmethod
    async def fetch_data(self, ctx: ResolvedJobContext) -> ExecutionResult:
        """
        YOUR CODE GOES HERE.

        You receive a ResolvedJobContext with:
          - ctx.endpoint        → the API URL from the config
          - ctx.auth_header     → resolved Authorization header value
          - ctx.auth_token      → resolved API token / key value
          - ctx.projects        → list of project identifiers
          - ctx.historical      → True if backfilling a date range
          - ctx.date_start      → start date (or None)
          - ctx.date_end        → end date (or None)

        Return an ExecutionResult with your record counts:
          ExecutionResult(
              records_imported=150,
              records_updated=12,
              records_skipped=3,
              records_errored=0,
              metadata={"pages_fetched": 5, "total_available": 150},
          )
        """
        ...


# ── Executor (orchestrates resolution + dispatch) ─────────

class JobExecutor:
    """
    Resolves config → ResolvedJobContext, looks up the right handler,
    and delegates execution.
    """

    def __init__(self) -> None:
        self._handlers: dict[str, BaseToolHandler] = {}
        self._register_all()

    def _register_all(self) -> None:
        """Instantiate and register all tool handlers."""
        for handler_cls in _get_handler_registry():
            handler = handler_cls()
            self._handlers[handler.tool_key] = handler
            logger.debug("Registered handler: %s", handler.tool_key)

    async def execute(self, config: JobConfig) -> ExecutionResult:
        """Resolve secrets, build context, dispatch to the right handler."""
        ctx = await self._resolve_context(config)

        handler = self._handlers.get(config.tool_key)
        if handler is None:
            # Fall back to generic handler for tools without a dedicated one
            logger.warning(
                "No dedicated handler for '%s' — using GenericHandler",
                config.tool_key,
            )
            handler = GenericHandler()

        logger.info(
            "[%s] Executing via %s (endpoint=%s, historical=%s)",
            config.tool_key,
            type(handler).__name__,
            ctx.endpoint,
            ctx.historical,
        )

        return await handler.fetch_data(ctx)

    async def _resolve_context(self, config: JobConfig) -> ResolvedJobContext:
        """Resolve vault paths and build the context object."""
        auth_header = None
        auth_token = None

        if config.auth_header_vault:
            auth_header = await resolve_secret(config.auth_header_vault)

        if config.auth_token_vault:
            auth_token = await resolve_secret(config.auth_token_vault)

        return ResolvedJobContext(
            tool_key=config.tool_key,
            endpoint=config.endpoint,
            auth_header=auth_header,
            auth_token=auth_token,
            projects=config.projects or [],
            historical=config.historical,
            date_start=config.date_start,
            date_end=config.date_end,
            config_version=config.version,
            extra={},
        )


# ── Generic fallback handler ─────────────────────────────

class GenericHandler(BaseToolHandler):
    """Fallback for tools that don't have a dedicated handler yet."""

    @property
    def tool_key(self) -> str:
        return "__generic__"

    async def fetch_data(self, ctx: ResolvedJobContext) -> ExecutionResult:
        raise NotImplementedError(
            f"No handler implemented for tool '{ctx.tool_key}'. "
            f"Create a handler class in scheduler/handlers/ and add it to HANDLER_REGISTRY."
        )


# ── Handler Registry ─────────────────────────────────────
# Lazy import to avoid circular dependency (handlers import BaseToolHandler from this module).

def _get_handler_registry() -> list[type[BaseToolHandler]]:
    """Return handler classes. Imports are deferred to avoid circular imports."""
    from scheduler.handlers.snyk import SnykHandler
    from scheduler.handlers.sonarqube import SonarQubeHandler
    from scheduler.handlers.sonarqube_quality import SonarQubeQualityHandler
    from scheduler.handlers.umbrella import UmbrellaHandler
    from scheduler.handlers.sentinelone import SentinelOneHandler
    from scheduler.handlers.silverfort import SilverfortHandler
    from scheduler.handlers.cmdb import CMDBHandler
    from scheduler.handlers.datadog import DatadogHandler
    from scheduler.handlers.servicenow_servers import ServiceNowServersHandler
    from scheduler.handlers.servicenow_applications import ServiceNowApplicationsHandler

    from scheduler.handlers.qualys import QualysHandler
    from scheduler.handlers.assets import AssetsHandler
    # Add new handlers here as they are implemented:
    # from scheduler.handlers.jira import JiraHandler
    # etc.

    return [
        SnykHandler,
        SonarQubeHandler,
        SonarQubeQualityHandler,
        UmbrellaHandler,
        SentinelOneHandler,
        SilverfortHandler,
        CMDBHandler,
        DatadogHandler,
        ServiceNowServersHandler,
        ServiceNowApplicationsHandler,
        QualysHandler,
        AssetsHandler,
    ]
