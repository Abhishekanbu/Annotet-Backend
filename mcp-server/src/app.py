# CRITICAL: Import settings FIRST to fix sys.path before any server imports
from settings import app_settings

import os
from contextlib import asynccontextmanager, AsyncExitStack
from starlette.applications import Starlette
from starlette.routing import Mount, Route
from starlette.responses import JSONResponse
from starlette.middleware import Middleware
from starlette.middleware.cors import CORSMiddleware
from fastmcp import FastMCP
from servers.server_datadog import mcp_datadog
from servers.server_weather import mcp_weather
from servers.server_sonar import mcp_sonar
from servers.server_jira import mcp_jira
from servers.server_snyk import mcp_snyk
from servers.server_servicenow import mcp_servicenow
from servers.servers_prompt import mcp_prompts
from servers.server_qualys import mcp_qualys
from servers.server_statuspage import mcp_statuspage
from servers.server_site247 import mcp_site24x7
from servers.server_opsgenie import mcp_opsgenie
from servers.server_umbrella import mcp_umbrella
from servers.server_sentinelone import mcp_sentinelone
from servers.server_silverfort import mcp_silverfort
from servers.server_silverfort_data import mcp_silverfort_data
from servers.server_dynatrace import mcp_dynatrace
from servers.server_itam import mcp_itam
from servers.server_jira_tickets import mcp_jira_tickets
from authentication.simpleAuth import SimpleAPIKeyVerifier
from api.agent_singletons import initialize_all_adapters, get_adapters_health, reset_adapters
from api.db_pool import DatabasePool, DatabasePoolConfig
import asyncio
import atexit
import signal
import sys
import threading
import uvicorn
import logging

# Configure logging
logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

# Define main server
main_mcp = FastMCP(name="Demo MainApp Server", 
                   auth=SimpleAPIKeyVerifier(api_key=app_settings.mcp_server_client_key.get_secret_value()))

# Import subserver
async def setup():
    await main_mcp.import_server(mcp_datadog, prefix="datadog")
    await main_mcp.import_server(mcp_weather, prefix="weather")
    await main_mcp.import_server(mcp_jira, prefix="jira")
    await main_mcp.import_server(mcp_snyk, prefix="snyk")
    await main_mcp.import_server(mcp_sonar, prefix="sonar")
    await main_mcp.import_server(mcp_servicenow, prefix="servicenow")
    await main_mcp.import_server(mcp_prompts, prefix="prompts")
    await main_mcp.import_server(mcp_qualys, prefix="qualys") 
    await main_mcp.import_server(mcp_statuspage, prefix="statuspage")  # ✅ NEW LINE
    await main_mcp.import_server(mcp_site24x7, prefix="site24x7")  # ✅ NEW LINE
    await main_mcp.import_server(mcp_opsgenie, prefix="opsgenie")
    await main_mcp.import_server(mcp_umbrella, prefix="umbrella")
    await main_mcp.import_server(mcp_sentinelone, prefix="sentinelone")
    await main_mcp.import_server(mcp_silverfort, prefix="silverfort")
    await main_mcp.import_server(mcp_silverfort_data, prefix="silverfort_data")
    await main_mcp.import_server(mcp_dynatrace, prefix="dynatrace")
    await main_mcp.import_server(mcp_itam, prefix="itam")
    await main_mcp.import_server(mcp_jira_tickets, prefix="jira_tickets")

    # INITIALIZE DATABASE POOL - Must be done before SQL agents
    # Pool size configurable via environment variables: DB_POOL_MIN, DB_POOL_MAX
    logger.info("🔧 Initializing database connection pool...")
    pool_config = DatabasePoolConfig(
        host=app_settings.pg_host,
        port=app_settings.pg_port,
        database=app_settings.pg_database,
        user=app_settings.pg_user,
        password=app_settings.pg_password.get_secret_value(),
        min_connections=int(os.getenv("DB_POOL_MIN", "5")),  # Increased from 2 to 5
        max_connections=int(os.getenv("DB_POOL_MAX", "25")),  # Increased from 10 to 25
        connection_timeout=int(os.getenv("DB_CONNECT_TIMEOUT", "10"))
    )
    DatabasePool.get_instance(pool_config)
    logger.info(
        f"✅ Database pool initialized "
        f"(min={pool_config.min_connections}, max={pool_config.max_connections})"
    )

    # EAGER INITIALIZATION - Initialize SQL agents at startup
    # This eliminates per-request TF-IDF, schema fetch, and LLM init overhead
    initialize_all_adapters()


def create_lifespan(mcp_app):
    """
    Factory function to create a combined lifespan that chains:
    1. FastMCP's built-in lifespan (for StreamableHTTPSessionManager)
    2. Custom database and HTTP client cleanup

    Args:
        mcp_app: The FastMCP http_app instance with its own lifespan

    Returns:
        An async context manager for Starlette's lifespan parameter
    """
    @asynccontextmanager
    async def combined_lifespan(app: Starlette):
        """
        Manage application lifecycle with proper async cleanup.

        Handles startup and shutdown tasks in an async-native way:
        - Startup: Initialize FastMCP task group, then database pool and SQL agents
        - Shutdown: Close database pool and async HTTP client, then FastMCP cleanup

        This properly chains FastMCP's lifespan with our custom cleanup,
        fixing the StreamableHTTPSessionManager initialization issue.
        """
        async with AsyncExitStack() as stack:
            # CRITICAL: Enter FastMCP's lifespan first to initialize StreamableHTTPSessionManager
            await stack.enter_async_context(mcp_app.lifespan(app))

            # Then run custom setup
            logger.info("🚀 Starting MCP Server...")
            await setup()  # Initialize all sub-servers and database pool
            logger.info("✅ Server startup complete")

            yield  # Server runs here

            # Custom shutdown runs BEFORE FastMCP's shutdown (LIFO order)
            logger.info("🛑 Shutting down MCP Server...")

            # Release adapter singletons (TF-IDF matrices, credentials, DB client refs)
            try:
                reset_adapters()
            except Exception as e:
                logger.warning(f"Error resetting adapters: {e}")

            # Close database pool (sync operation)
            try:
                pool = DatabasePool.get_instance()
                stats = pool.pool_stats
                logger.info(f"📊 Final pool stats before shutdown: {stats}")
                pool.close_all()
                logger.info("✅ Database pool closed")
            except ValueError:
                logger.info("Database pool was not initialized, skipping cleanup")
            except Exception as e:
                logger.error(f"Error closing database pool: {e}")

            # Close ServiceNow session (sync operation)
            try:
                from api.servicenow_api import SESSION
                if SESSION:
                    SESSION.close()
                    logger.info("✅ ServiceNow session closed")
            except ImportError:
                pass
            except Exception as e:
                logger.warning(f"Error closing ServiceNow session: {e}")

            # Close AsyncHTTPClient (async operation) - NO EVENT LOOP ISSUES!
            try:
                from api.async_http import AsyncHTTPClient
                await AsyncHTTPClient.close()
                logger.info("✅ Async HTTP client closed")
            except ImportError:
                pass
            except Exception as e:
                logger.error(f"Error closing async HTTP client: {e}")

            logger.info("✅ Server shutdown complete")

    return combined_lifespan


# Configure CORS for browser-based clients
middleware = [
    Middleware(
        CORSMiddleware,
        allow_origins=["*"],  # Allow all origins; use specific origins for security
        allow_methods=["GET", "POST"],
        allow_headers=["*"]
    )
]

async def healthcheck(request):
    """
    Healthcheck endpoint with SQL adapter and database pool status.

    Returns:
        - 200: All systems healthy
        - 503: One or more SQL adapters failed to initialize

    Response includes:
        - MCP server status
        - SQL adapter initialization status (Snyk, Datadog)
        - Schema cache status (columns cached from PostgreSQL)
        - LLM provider info (gemini/openai)
        - Database pool metrics (connections, checkouts, errors)

    NOTE: Schema is cached at startup. To refresh schema after DB changes,
    restart the server or call reset_adapters() + initialize_all_adapters().
    """
    # Get SQL adapter health
    adapters_health = get_adapters_health()

    # Get database pool stats
    pool_stats = {}
    try:
        pool = DatabasePool.get_instance()
        pool_stats = pool.pool_stats
    except ValueError:
        pool_stats = {"error": "Pool not initialized"}
    except Exception as e:
        pool_stats = {"error": str(e)}

    response = {
        "status": 200 if adapters_health["status"] == "healthy" else 503,
        "message": "MCP SERVER RUNNING OKAY -- please use /server/mcp to connect to tools",
        "sql_agents": adapters_health,
        "database_pool": pool_stats
    }

    status_code = 200 if adapters_health["status"] == "healthy" else 503
    return JSONResponse(response, status_code=status_code)

if __name__ == "__main__":

    logger.info("=> STARTING MCP SERVER USING Starlette ======== ")

    # Create the ASGI app
    mcp_app = main_mcp.http_app(path='/mcp')

    # Create a Starlette app and mount the MCP server
    # MCP endpoint is at /server/mcp (Mount at /server + path /mcp)
    app = Starlette(
        routes=[
            Mount("/server", app=mcp_app),
            Route("/health", endpoint=healthcheck),
            # Add other routes as needed
        ],
        lifespan=create_lifespan(mcp_app),  # 🔥 Chain FastMCP lifespan + custom cleanup
        # Note: redirect_slashes not supported in Starlette 0.46.1
        # The 307 redirect issue was resolved by other fixes
    )

    # Configure uvicorn for stability
    # Note: workers parameter requires running via CLI, not uvicorn.run()
    uvicorn.run(
        app,
        host="0.0.0.0",
        port=8000,
        loop="asyncio",
        limit_concurrency=100,          # Max concurrent connections
        timeout_keep_alive=30,          # Close idle connections after 30s
        timeout_graceful_shutdown=15    # Allow 15s for graceful shutdown (CTRL+C)
    )