"""
servers/server_sentinelone.py
SentinelOne Endpoint Security — MCP Server

Provides 1 tool + 1 prompt for endpoint security posture data.
Data sourced from PostgreSQL (populated by scheduler sync handler).
Performance: 50-200ms per query.

Tool: sentinelone_get_endpoint_security_posture
Prompt: sentinelone_prompt_endpoint_security
"""

import logging
from typing import Dict

from fastmcp import FastMCP
from pydantic import ValidationError

from api.sentinelone_db import SentinelOneDBClient
from api.schema import (
    ServerResponseModel,
    PromptResponseInput,
    SentinelOneSecurityPostureInput,
)
from servers.input_validaton import pydantic_error_handling

logging.basicConfig(level=logging.INFO, format="%(asctime)s - %(levelname)s - %(message)s")
logger = logging.getLogger(__name__)

# ------------------------------------------------------------
# CREATE FastMCP INSTANCE
# ------------------------------------------------------------
mcp_sentinelone = FastMCP("SentinelOne MCP Server")

# Singleton DB client (avoid creating per-request, catch init errors)
_sentinelone_db: SentinelOneDBClient | None = None


def _get_db() -> SentinelOneDBClient:
    global _sentinelone_db
    if _sentinelone_db is None:
        _sentinelone_db = SentinelOneDBClient()
    return _sentinelone_db


# ===============================================================
# TOOL 1: Endpoint Security Posture
# ===============================================================
@mcp_sentinelone.tool(
    description=(
        "Fetch **endpoint security posture** from SentinelOne (database-backed, ~100-200ms).\n"
        "Returns CMDB compliance coverage, agent version compliance, threat summary,\n"
        "non-compliant workstations, OS distribution, and sync health.\n\n"
        "Data refreshed daily by scheduler sync from SentinelOne API v2.1.\n\n"
        "| Category | Example Questions |\n"
        "|----------|-------------------|\n"
        "| Coverage | 'What is the SentinelOne coverage?' \u00b7 'EDR coverage percentage' |\n"
        "| Compliance | 'Agent version compliance' \u00b7 'How many endpoints are outdated?' |\n"
        "| Threats | 'Are there infected endpoints?' \u00b7 'SentinelOne threat summary' |\n"
        "| Non-compliant | 'Which workstations need S1 installed?' \u00b7 'List non-compliant endpoints' |\n"
        "| Posture | 'SentinelOne security posture' \u00b7 'Endpoint protection status' |\n"
        "| Per-OS comparison | 'Windows vs Mac S1 compliance' \u00b7 'Version compliance by OS' \u00b7 'Compare Windows and macOS agents' |\n"
        "| Version details | 'Which S1 versions are most deployed?' \u00b7 'Latest GA agent version per OS' \u00b7 'How many versions behind is 25.x.x?' |\n\n"
        "This is an ORGANIZATION-WIDE tool \u2014 no project name required.\n"
        "Response ALWAYS includes per-OS version compliance aggregations with device counts.\n\n"
        "NOT FOR: general cybersecurity questions, network firewall rules, "
        "application vulnerability scanning (\u2192 snyk/qualys), code quality (\u2192 sonarqube)"
    ),
    tags={"sentinelone", "edr", "endpoint", "security", "coverage", "compliance", "threats", "posture"},
)
async def get_endpoint_security_posture(input_data: SentinelOneSecurityPostureInput) -> Dict:
    logger.info(f"=> [S1] Endpoint security posture tool called: {input_data}")

    try:
        SentinelOneSecurityPostureInput.model_validate(input_data)
    except ValidationError as e:
        return ServerResponseModel(
            status="error",
            data=pydantic_error_handling(e),
            required_schema=SentinelOneSecurityPostureInput.model_json_schema(),
            relevant_prompt="sentinelone_prompt_endpoint_security",
        )

    try:
        db = _get_db()
        resp = await db.get_endpoint_security_posture(
            lookback_days=input_data.lookback_days,
        )
    except Exception as e:
        logger.error(f"[S1] Endpoint security posture failed: {e}", exc_info=True)
        return ServerResponseModel(
            status="error",
            data={
                "status": "error",
                "projectName_fromUser": "SentinelOne (Organization-wide)",
                "projectsData": None,
                "totalProjectCount": 0,
                "errorMsg": f"Failed to fetch endpoint security data: {str(e)}",
                "statusNExplanation": None,
            },
            relevant_prompt="sentinelone_prompt_endpoint_security",
        )

    return ServerResponseModel(
        status=resp.status,
        data=resp,
        relevant_prompt="sentinelone_prompt_endpoint_security",
    )


# ===============================================================
# PROMPT 1: Endpoint Security Posture
# ===============================================================
@mcp_sentinelone.prompt(
    description=(
        "Explains SentinelOne endpoint security posture including CMDB coverage, "
        "agent version compliance, threat detection, and non-compliant workstations."
    ),
    tags={"sentinelone", "edr", "endpoint", "security", "coverage", "compliance"},
)
async def prompt_endpoint_security(promptinput: PromptResponseInput = None) -> str:
    return """
### SentinelOne Endpoint Security Posture

Data: PostgreSQL (daily scheduler sync from SentinelOne API v2.1, 50-200ms).

#### Key Metrics & Thresholds

| Metric | Green | Yellow | Red |
|--------|-------|--------|-----|
| Coverage % (CMDB workstations with active S1 agent) | >= 95% | 90-95% | < 90% |
| Version Compliance % (agents on latest or previous GA) | >= 90% | 85-90% | < 85% |
| Threat Summary | 0 infected | — | Any infected = Red |

#### Compliance Status Reference

| Status | Meaning | Priority |
|--------|---------|----------|
| `compliant` | Running latest or previous GA version | No action |
| `version_outdated` | 2+ versions behind latest GA | Schedule upgrade |
| `not_installed` | In CMDB but no S1 agent — **no EDR protection** | Immediate install |
| `uninstalled` | Agent explicitly removed | Investigate & reinstall |
| `decommissioned` | Marked decommissioned in S1 console | Verify with CMDB |
| `unknown` | Missing data or sync error | Investigate |

#### Network Status: `connected` (online), `disconnected` (offline), `not_applicable`, `unknown`

#### Interpretation Framework (5 steps)

1. **Lead with status color + coverage %** — e.g. "Coverage is 92.3% — Yellow (below 95% target)."
2. **State key counts** — CMDB total, active agents, not-installed, version-outdated.
3. **Highlight gaps** — `not_installed` = highest risk (zero EDR), `version_outdated` = moderate risk.
4. **Threat context** — If infected > 0, this overrides everything. State count + recommend SOC action.
5. **Actionable close** — WHO does WHAT:
   - Not installed → Desktop Engineering deploys S1
   - Version outdated → S1 admin schedules upgrades
   - Infected → SOC investigates immediately

#### Version Policy

- **Latest GA** → compliant (0 behind) | **Previous GA** → compliant (1 behind) | **2+ behind** → version_outdated
- `versions_behind` is RANK-BASED: counts actual GA releases between device version and latest
  - e.g., 25.1.3.334 = 3 behind, 24.1.6.313 = 6 behind, 23.1.4.650 = 18 behind
  - 99 = version not in known GA list (very old or unknown)
- Tracked per OS (Windows, macOS, Linux).

#### Per-OS Aggregations (ALWAYS available in response):
- **aggregations.per_os_version_compliance**: Complete per-OS × version × compliance breakdown with device counts
- USE THESE for per-OS comparison questions — they contain 100% of fleet data, not a sample
- DO NOT estimate or sample from non-compliant table rows when aggregations are available

#### Status Determination

- **Red**: infected > 0 OR coverage < 85% OR active threats
- **Yellow**: compliance < 90% OR coverage 85-95%
- **Green**: no infections, coverage >= 95%, compliance >= 90%

#### Presentation

- Lead with coverage % and version compliance % as headline KPIs
- Show threat count prominently if > 0
- Include non-compliant workstation table if present
- Show OS distribution for fleet context
- Mention sync health (last refresh timestamp)
- If compliance_history available, describe trend (improving/stable/declining)
- For per-OS questions, use aggregations data (complete fleet counts)

Machine types: Desktop, Laptop (servers excluded).
"""
