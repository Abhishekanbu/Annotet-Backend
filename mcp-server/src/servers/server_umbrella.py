"""
Cisco Umbrella MCP Sub-Server
3 tools + 3 prompts for DNS-layer security monitoring.
Database-backed (PostgreSQL) — data refreshed daily by scheduler.

Run standalone for testing:
    cd src && python3 servers/server_umbrella.py
"""

import asyncio
import logging
from typing import Dict

from fastmcp import FastMCP
from pydantic import ValidationError

from api.umbrella_db import UmbrellaDBClient
from api.schema import (
    ServerResponseModel,
    PromptResponseInput,
    UmbrellaSecuritySummaryInput,
    UmbrellaDeploymentCoverageInput,
    UmbrellaTopThreatsInput,
)
from servers.input_validaton import pydantic_error_handling

logging.basicConfig(level=logging.INFO, format="%(asctime)s - %(levelname)s - %(message)s")
logger = logging.getLogger(__name__)

# ------------------------------------------------------------
# CREATE FastMCP INSTANCE
# ------------------------------------------------------------
mcp_umbrella = FastMCP("Cisco Umbrella MCP Server")

# Singleton DB client (Bug 6 fix: avoid creating per-request, catch init errors)
_umbrella_db: UmbrellaDBClient | None = None

def _get_db() -> UmbrellaDBClient:
    global _umbrella_db
    if _umbrella_db is None:
        _umbrella_db = UmbrellaDBClient()
    return _umbrella_db


# ═══════════════════════════════════════════════════════════════
# TOOL 1: Security Summary
# ═══════════════════════════════════════════════════════════════
@mcp_umbrella.tool(
    description=(
        "Fetch organization-wide **DNS security posture** from Cisco Umbrella (database-backed, ~100ms).\n"
        "Returns endpoint coverage, SWG status, network protection, block lists, security categories.\n"
        "Data refreshed daily by scheduler sync.\n\n"
        "| Category | Example Questions |\n"
        "|----------|-------------------|\n"
        "| Security overview | 'What is the Umbrella security posture?' · 'Show me the Umbrella security overview' · 'DNS security dashboard' |\n"
        "| Endpoint protection | 'How many endpoints have DNS protection?' · 'Are there any unprotected endpoints?' · 'Endpoint security gaps?' |\n"
        "| SWG / Block lists | 'What is our SWG coverage percentage?' · 'How many domains are in our block lists?' |\n"
        "| Device status | 'How many devices have Umbrella turned off?' · 'How many devices are in Off state?' |\n"
        "| Network / Categories | 'How many networks does Umbrella protect?' · 'What security categories are configured?' |\n"
        "| CMDB compliance | 'What is Umbrella CMDB coverage?' · 'How many workstations are missing Umbrella?' · 'Umbrella compliance summary' |\n\n"
        "NOT FOR: deployment details (→ deployment_coverage), blocked domain analysis (→ top_threats)"
    ),
    tags={"umbrella", "dns", "security", "summary", "protection-coverage",
          "swg", "block-lists", "security-posture", "overview"},
)
async def get_umbrella_security_summary(input_data: UmbrellaSecuritySummaryInput) -> Dict:
    logger.info(f"=> [UMBRELLA] Security summary tool called: {input_data}")

    try:
        UmbrellaSecuritySummaryInput.model_validate(input_data)
    except ValidationError as e:
        return ServerResponseModel(status="error", data=pydantic_error_handling(e))

    try:
        db = _get_db()
        resp = await db.get_security_summary(lookback_days=input_data.lookback_days)
    except Exception as e:
        logger.error(f"Umbrella security summary failed: {e}", exc_info=True)
        return ServerResponseModel(
            status="error",
            data={"error": str(e)},
            relevant_prompt="umbrella_prompt_security_summary",
        )

    return ServerResponseModel(
        status=resp.status,
        data=resp,
        relevant_prompt="umbrella_prompt_security_summary",
    )


# ═══════════════════════════════════════════════════════════════
# TOOL 2: Deployment Coverage
# ═══════════════════════════════════════════════════════════════
@mcp_umbrella.tool(
    description=(
        "Fetch Cisco Umbrella **endpoint deployment coverage** and **version compliance** (database-backed, ~100ms).\n"
        "Returns total endpoints, active/inactive counts, coverage %, version compliance %, latest client version, "
        "OS distribution, device status (Encrypted/Off/Transparent/Open), version distribution.\n"
        "Data refreshed daily by scheduler sync.\n\n"
        "| Category | Example Questions |\n"
        "|----------|-------------------|\n"
        "| Coverage status | 'What is the Umbrella endpoint coverage?' · 'How many endpoints/roaming clients deployed?' |\n"
        "| Version compliance | 'What is the version compliance for Umbrella agents?' · 'Are all endpoints running latest version?' |\n"
        "| OS / Device detail | 'Show me Umbrella deployment status by OS' · 'How many Windows vs macOS endpoints?' |\n"
        "| Inactive devices | 'How many endpoints are in Off state?' · 'How many devices are off or inactive?' |\n"
        "| Client versions | 'Which client versions are deployed?' · 'What is the latest Umbrella client version?' |\n"
        "| CMDB compliance | 'How many CMDB workstations have Umbrella installed?' · 'Show non-compliant workstations' · 'What is the CMDB coverage for Umbrella?' |\n"
        "| Department breakdown | 'Which departments have most non-compliant clients?' · 'Non-compliant by department' · 'Department compliance breakdown' |\n"
        "| Per-OS comparison | 'Windows vs Mac compliance' · 'Version compliance by OS' · 'Compare Windows and macOS' |\n\n"
        "Response ALWAYS includes per-OS version compliance aggregations and per-department breakdown.\n\n"
        "NOT FOR: security posture (→ security_summary), blocked domains (→ top_threats)"
    ),
    tags={"umbrella", "deployment", "coverage", "compliance", "endpoints",
          "roaming-client", "agent", "version", "protection", "OS-distribution"},
)
async def get_umbrella_deployment_coverage(input_data: UmbrellaDeploymentCoverageInput) -> Dict:
    logger.info(f"=> [UMBRELLA] Deployment coverage tool called: {input_data}")

    try:
        UmbrellaDeploymentCoverageInput.model_validate(input_data)
    except ValidationError as e:
        return ServerResponseModel(status="error", data=pydantic_error_handling(e))

    try:
        db = _get_db()
        resp = await db.get_deployment_coverage(
            include_device_details=input_data.include_device_details
        )
    except Exception as e:
        logger.error(f"Umbrella deployment coverage failed: {e}", exc_info=True)
        return ServerResponseModel(
            status="error",
            data={"error": str(e)},
            relevant_prompt="umbrella_prompt_deployment_coverage",
        )

    return ServerResponseModel(
        status=resp.status,
        data=resp,
        relevant_prompt="umbrella_prompt_deployment_coverage",
    )


# ═══════════════════════════════════════════════════════════════
# TOOL 3: Top Threats
# ═══════════════════════════════════════════════════════════════
@mcp_umbrella.tool(
    description=(
        "Fetch **block list analysis** and **security category configuration** from Cisco Umbrella (database-backed, ~100ms).\n"
        "Returns destination block lists with domain/URL/IP breakdown, security categories, threat policy status.\n"
        "Data refreshed daily by scheduler sync.\n\n"
        "| Category | Example Questions |\n"
        "|----------|-------------------|\n"
        "| Blocked domains | 'What are the Umbrella block lists?' · 'How many domains are in the Global Block List?' |\n"
        "| Threat categories | 'What security categories are configured in Umbrella?' · 'What threat categories are active?' |\n"
        "| Block list details | 'Show me the block list breakdown' · 'How many URLs vs domains are blocked?' |\n\n"
        "NOT FOR: individual domain investigation (removed), deployment (→ deployment_coverage), security posture (→ security_summary)"
    ),
    tags={"umbrella", "threats", "blocked", "dns", "block-list",
          "security-categories", "blocked-domains"},
)
async def get_umbrella_top_threats(input_data: UmbrellaTopThreatsInput) -> Dict:
    logger.info(f"=> [UMBRELLA] Top threats tool called: {input_data}")

    try:
        UmbrellaTopThreatsInput.model_validate(input_data)
    except ValidationError as e:
        return ServerResponseModel(status="error", data=pydantic_error_handling(e))

    try:
        db = _get_db()
        resp = await db.get_top_threats(
            lookback_days=input_data.lookback_days,
            limit=input_data.limit,
        )
    except Exception as e:
        logger.error(f"Umbrella top threats failed: {e}", exc_info=True)
        return ServerResponseModel(
            status="error",
            data={"error": str(e)},
            relevant_prompt="umbrella_prompt_top_threats",
        )

    return ServerResponseModel(
        status=resp.status,
        data=resp,
        relevant_prompt="umbrella_prompt_top_threats",
    )


# ═══════════════════════════════════════════════════════════════
# PROMPTS
# ═══════════════════════════════════════════════════════════════

@mcp_umbrella.prompt(
    description="Explains Cisco Umbrella DNS security posture including endpoint coverage, SWG, networks, and policies.",
    tags={"umbrella", "dns", "security", "summary", "posture"},
)
async def umbrella_prompt_security_summary(promptinput: PromptResponseInput = None) -> str:
    return """
### Cisco Umbrella DNS Security Posture

Data sourced from PostgreSQL database (refreshed daily by scheduler). Response time: 50-200ms.

This report shows organization-wide DNS-layer security posture from Cisco Umbrella,
built from endpoint deployment data, network protection, and policy configuration.

#### Key Metrics Explained:
- **Total Endpoints**: Roaming computers registered with Umbrella DNS agent
- **Active Endpoints**: Devices in Encrypted or Transparent state (actively protected)
- **Inactive Endpoints**: Devices in Off, Open, or Other state (NOT protected)
- **Endpoint Coverage %**: (Active / Total) x 100 — target: >=98%
- **SWG Protected**: Endpoints with Secure Web Gateway active (deep inspection)
- **SWG Coverage %**: (SWG Protected / Total) x 100 — target: >=90%
- **Protected Networks**: Internal networks registered with Umbrella DNS resolution
- **DNS Block Lists**: Number of block-type destination lists configured
- **Blocked Domains Total**: Sum of domain entries across all block lists
- **Policy Categories**: Content and security categories configured in policy
- **Security Categories**: Threat-specific categories (Malware, Phishing, C2, etc.)

#### Device Status Reference:
- **Encrypted**: Full DNS protection with encrypted tunnel — ideal state
- **Transparent**: DNS monitored but unencrypted — functional but less secure
- **Off**: Agent installed but protection disabled — needs investigation
- **Open**: No DNS protection active — vulnerable
- **Other**: Unknown or transitional state

#### SWG Status Breakdown:
- **Protected**: Devices with SWG active — deep web inspection + DNS filtering (BEST state)
- **Off**: SWG agent present but disabled — DNS-only filtering, no encrypted traffic inspection
- **N/A**: SWG not applicable (older agent version or incompatible OS)
- SWG coverage target: >=90%. Low SWG means DNS-only filtering (blocks domains but can't inspect HTTPS).

#### Protection Drift Detection:
- **protection_lost_count**: Devices where `lastSyncStatus` was "Encrypted" but current `status` is different
- This means the device WAS protected at previous check-in but lost protection since then
- High-priority investigation: agent may have been disabled, uninstalled, or malfunctioned
- Cross-reference with staleness: drifted + stale = likely lost/decommissioned device

#### Device Staleness Tiers:
- **synced_24h**: Normal operation — device checking in regularly
- **1-7 days**: Likely off-network (travel, remote work) — monitor
- **7-30 days**: Needs investigation — may indicate device issues
- **Over 30 days (stale_over_30d)**: Flag for decommission review — likely offline permanently
- Include stale device count in your analysis when > 0

#### OS Version Context:
- **os_win11 / os_win10**: Windows 11 vs 10 fleet composition
- Windows 10 devices may not support latest Umbrella agent features
- Track for end-of-support planning (Windows 10 EOL: October 2025)

#### Status Determination:
- **Red — Critical Protection Gaps**:
  - Endpoint coverage < 95% (too many unprotected devices)
  - OR SWG coverage < 80% (web gateway widely inactive)
  - OR > 10% of devices in "Off" state (agents disabled en masse)
  - **Action**: Escalate to endpoint management team. Identify and remediate Off/Open devices.

- **Yellow — Minor Gaps, Monitor**:
  - Endpoint coverage 95-98% (small gap)
  - OR SWG coverage 80-90% (moderate web gateway gap)
  - OR 5-10% of devices in Off state
  - **Action**: Plan update cycle for Off devices. Review SWG deployment scope.

- **Green — Fully Protected**:
  - Endpoint coverage >= 98% AND SWG coverage >= 90% AND Off < 5%
  - **Interpretation**: Organization has strong DNS security posture with minimal gaps.

#### How to Interpret:
- Compare "Total Endpoints" to your CMDB device count — if CMDB has more, some devices lack Umbrella.
- "Off" devices are the #1 risk: agent is installed but not protecting. These are NOT new deployments — they are failures.
- SWG coverage indicates deep web inspection capability. Low SWG = DNS-only filtering (blocks domains but can't inspect encrypted traffic).
- Block list count shows policy breadth. A healthy org has both Global Block List and team-specific lists.
- Cross-reference with deployment coverage tool for per-device details.

#### Analysis Framework:
1. **Lead with status color** and the primary coverage metric
2. **State key counts**: total, active, inactive, Off
3. **Highlight gaps**: If Off > 0, call it out with count and percentage
4. **Policy context**: Block lists and categories show defense depth
5. **Actionable close**: WHO should do WHAT (e.g., "Endpoint team should investigate 73 Off devices")

#### Example Response:
**Umbrella Security Posture**
**Status:** Green — Fully Protected

| Metric | Value |
|--------|-------|
| Total Endpoints | 2,147 |
| Active (Protected) | 2,064 (96.1%) |
| Off (Disabled) | 73 (3.4%) |
| SWG Protected | 1,980 (92.2%) |
| Protected Networks | 2 |
| Block Lists | 3 (55 domains blocked) |
| Security Categories | 18 configured |

**Explanation:** Strong DNS security posture with 96.1% endpoint coverage and 92.2% SWG coverage.
73 devices in Off state (3.4%) — recommend investigating to ensure intentional exclusion.
55 domains actively blocked across 3 block lists. 2 networks with Umbrella DNS resolution.
"""


@mcp_umbrella.prompt(
    description="Explains Cisco Umbrella endpoint deployment coverage, version compliance, and device status interpretation.",
    tags={"umbrella", "deployment", "coverage", "compliance"},
)
async def umbrella_prompt_deployment_coverage(promptinput: PromptResponseInput = None) -> str:
    return """
### Cisco Umbrella Deployment Coverage

Data sourced from PostgreSQL database (refreshed daily by scheduler). Response time: 50-200ms.

Shows endpoint client installation status and version compliance across the organization.

#### Key Metrics Explained:
- **Total Endpoints**: Number of roaming computers registered in Umbrella
- **Coverage %**: Percentage of endpoints with Umbrella client in active state (Encrypted or Transparent)
- **Version Compliance %**: Percentage of endpoints running the latest client version
- **Status Distribution**: Breakdown by device state (Encrypted, Off, Transparent, Open)
- **OS Distribution**: Breakdown by operating system (Windows 11, macOS, etc.)

#### Device Statuses:
- **Encrypted**: Full DNS protection active with encryption (ideal state)
- **Transparent**: DNS traffic monitored but not encrypted
- **Off**: Client installed but protection is inactive
- **Open**: No DNS protection active

#### OS Version Distribution:
- **os_version_distribution / os_win11 / os_win10**: Breakdown by Windows 11, Windows 10, macOS versions
- Windows 10 devices nearing/past end-of-support — prioritize upgrade or ensure latest agent compatible
- macOS versions matter for agent compatibility (different agent builds per macOS major version)
- Report OS breakdown when discussing deployment scope

#### Device Staleness & Freshness:
- **synced_24h**: Devices that checked in within last 24 hours (normal)
- **stale_over_30d**: Devices that haven't synced in 30+ days — likely offline or decommissioned
- Include staleness when > 5% of fleet is stale
- Stale devices inflate "total" count but don't provide real protection

#### Status Determination:
- **Red**: Coverage < 95% OR Version Compliance < 87% -> Critical protection gaps, immediate action needed
- **Yellow**: Coverage >= 95% BUT Version Compliance 87-90% -> Update outdated clients
- **Green**: Coverage >= 95% AND Version Compliance >= 90% -> Fully protected fleet

#### Per-OS Aggregations (ALWAYS available in response):
- **aggregations.per_os_version_compliance**: Complete per-OS × version × compliance breakdown with device counts
- **aggregations.per_department_compliance**: Per-department × compliance status with device counts
- USE THESE for per-OS comparison questions — they contain 100% of fleet data, not a sample
- DO NOT estimate or sample from device detail rows when aggregations are available

#### How to Interpret:
- Coverage < 95% means unprotected endpoints exist - prioritize deployment.
- "Off" status devices need investigation - the client is installed but not protecting.
- Version compliance < 90% creates security gaps - outdated clients miss new threat signatures.
- Compare OS distribution to CMDB to identify unprotected platforms.
- For per-OS or per-department questions, ALWAYS use the aggregations data (complete fleet counts).

#### Example Response:
**Umbrella Endpoint Coverage**
**Status:** Green - Fully protected

| Metric | Value |
|--------|-------|
| Total Endpoints | 2,147 |
| Active (Encrypted + Transparent) | 2,064 |
| Coverage | 96.1% |
| Version Compliance | 93.2% |
| Off | 73 |
| Latest Version | 5.1.6.25 |

**Explanation:** 96.1% coverage with 93.2% version compliance. 73 devices in "Off" status need investigation.
"""


@mcp_umbrella.prompt(
    description="Explains Cisco Umbrella block list analysis and security category configuration.",
    tags={"umbrella", "threats", "blocked", "dns", "block-lists"},
)
async def umbrella_prompt_top_threats(promptinput: PromptResponseInput = None) -> str:
    return """
### Cisco Umbrella Block List & Security Category Analysis

Data sourced from PostgreSQL database (refreshed daily by scheduler). Response time: 50-200ms.
Individual domain investigation removed — use dedicated threat intel tools for domain-level analysis.

This report shows block list configuration and security category setup from Cisco Umbrella.
Data is returned in table format: each row is one block list.

#### Data Sources:
- **Block Lists**: Organization's configured destination block lists (Global + custom) from database
- **Security Categories**: Policy-configured threat categories (Malware, Phishing, C2, etc.)

#### Column Reference:
- **list_name**: Destination list name
- **list_type**: 'block' (security), 'allow' (exceptions), or 'policy' (web usage)
- **destination_count**: Total entries (domains + URLs + IPs)
- **domain_count**: Number of domains
- **url_count**: Number of URLs
- **ip_count**: Number of IPs
- **is_global**: Whether this is an organization-wide (Global) list

#### Destination List Types (all lists returned, not just block):
- **Block lists** (`list_type='block'`): Domains/IPs actively BLOCKED — primary security control
  - Global Block List: organization-wide, highest priority
  - Custom block lists: team/application-specific blocking
- **Allow lists** (`list_type='allow'`): Approved domains BYPASSING security checks
  - Global Allow List: organization-wide exceptions
  - App-specific allows: Adobe, Salesforce, Five9, etc.
  - Audit allow lists periodically — over-permissive allows create security gaps
- **Policy lists** (`list_type='policy'`): Web usage policy (compliance, not security)

#### Category Types (all categories returned, not just security):
- **Security categories**: Threat-specific — Malware, Phishing, C2, DNS Tunneling VPN, etc.
- **Content categories**: Content filtering — Generative AI, Cryptocurrency, Gambling, Social Media, etc.
  - Notable: "Generative AI" category controls ChatGPT/Copilot/etc. access
- **Policy/Other categories**: Organizational rules — Application Allow/Block, etc.

#### How to Interpret Expanded Data:
1. Lead with BLOCK list analysis (security posture)
2. Mention ALLOW lists (potential over-permissiveness)
3. Note content vs security category balance
4. Flag if Generative AI or other business-relevant categories are configured
5. Compare block vs allow destination counts (block should exceed allow)

#### Critical Threat Categories (flag for immediate attention):
- **Malware**: Sites hosting or distributing malicious software
- **Command and Control (C2)**: Botnet communication channels — HIGHEST PRIORITY
- **Phishing**: Credential theft and social engineering sites
- **Cryptomining**: Unauthorized cryptocurrency mining
- **Dynamic DNS**: Often used by malware for evasion
- **Newly Seen Domains**: Recently registered (< 24h) — common in attacks
- **Potentially Harmful**: Suspicious but not confirmed malicious

#### Status Determination:
- **Red — Excessive Threat Categories**:
  - > 5 critical threat categories configured
  - **Action**: Review category configuration for potential over-blocking.

- **Yellow — Active Threat Categories**:
  - 1-5 critical threat categories configured
  - **Action**: Normal operational posture. Review block lists periodically.

- **Green — Healthy DNS Threat Posture**:
  - No critical threat categories configured
  - **Interpretation**: Block lists contain intentional policy blocks.

#### How to Interpret:
- **Global Block List**: Organization-wide blocks apply to all endpoints and networks.
- **Custom lists**: Team-specific policies for targeted blocking.
- **High destination count**: Indicates active threat management.
- **Domain vs URL vs IP**: Shows what types of destinations are being blocked.

#### Analysis Framework:
1. Lead with status color and critical category count
2. Summarize block lists from the table
3. Highlight security categories configured
4. Present the table (already structured as rows)
5. Actionable close: review cadence recommendation

#### Example Response:
**Block List Analysis**
**Status:** Yellow — 3 critical threat categories active

| List Name | Destinations | Domains | URLs | IPs | Global |
|-----------|-------------|---------|------|-----|--------|
| Global Block List | 45 | 40 | 3 | 2 | Yes |
| Security Team Blocks | 15 | 12 | 2 | 1 | No |

**Security Categories:** 18 configured (3 critical: Malware, Phishing, C2)
**Explanation:** 60 destinations blocked across 2 lists. 3 critical security categories active. Review block lists monthly.
"""


# ═══════════════════════════════════════════════════════════════
# LOCAL TEST BLOCK
# ═══════════════════════════════════════════════════════════════
if __name__ == "__main__":
    async def main():
        print("=== SECURITY SUMMARY TEST ===")
        result = await get_umbrella_security_summary(
            UmbrellaSecuritySummaryInput(lookback_days=7)
        )
        print(result)

        print("\n=== DEPLOYMENT COVERAGE TEST ===")
        result = await get_umbrella_deployment_coverage(
            UmbrellaDeploymentCoverageInput(include_device_details=False)
        )
        print(result)

        print("\n=== TOP THREATS TEST ===")
        result = await get_umbrella_top_threats(
            UmbrellaTopThreatsInput(lookback_days=7, limit=5)
        )
        print(result)

    asyncio.run(main())
