

#### ----- DEPRECATED DO NOT USE, USE APP.PY

from fastmcp import FastMCP
import asyncio
import logging
from servers.server_datadog import mcp_datadog
from servers.server_weather import mcp_weather
from servers.server_sonar import mcp_sonar
from servers.server_jira import mcp_jira
from servers.server_snyk import mcp_snyk
from servers.server_servicenow import mcp_servicenow
from servers.servers_prompt import mcp_prompts
from servers.server_qualys import mcp_qualys
from servers.server_statuspage import mcp_statuspage  # ✅ NEW IMPORT
from servers.server_site247 import mcp_site24x7  # ✅ NEW IMPORT
from servers.server_opsgenie import mcp_opsgenie  # ✅ NEW IMPORT


#### ----- DEPRECATED DO NOT USE, USE APP.PY

# Configure logging
logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

# Define main server
main_mcp = FastMCP(name="Demo MainApp Server")

# Import subserver

#### ----- DEPRECATED DO NOT USE, USE APP.PY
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
    await main_mcp.import_server(mcp_opsgenie, prefix="opsgenie")  # ✅ NEW LINE





# Result: main_mcp now contains prefixed components:
# - Tool: "weather_get_forecast"
# - Resource: "data://weather/cities/supported"

if __name__ == "__main__":

    #### ----- DEPRECATED DO NOT USE, USE APP.PY
    logger.info("#### ----- DEPRECATED DO NOT USE, USE APP.PY")
    asyncio.run(setup())
    main_mcp.run(transport="http",
                 host="0.0.0.0",
                 port=8000,)
