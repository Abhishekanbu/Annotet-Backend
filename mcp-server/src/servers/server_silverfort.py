"""
servers/server_silverfort.py
Silverfort Identity Security — MCP Server

Provides 3 tools + 3 prompts for identity security posture data.
Data sourced from PostgreSQL (populated by scheduler sync handler).
Performance: 50-200ms per query.

Tool 1: silverfort_get_silverfort_protection_summary
Tool 2: silverfort_get_silverfort_incident_analysis
Tool 3: silverfort_get_silverfort_policy_status
"""

import logging
from typing import Dict

from fastmcp import FastMCP
from pydantic import ValidationError

from api.silverfort_db import SilverfortDBClient
from api.schema import (
    ServerResponseModel,
    PromptResponseInput,
    SilverfortProtectionSummaryInput,
    SilverfortIncidentAnalysisInput,
    SilverfortPolicyStatusInput,
)
from servers.input_validaton import pydantic_error_handling

logging.basicConfig(level=logging.INFO, format="%(asctime)s - %(levelname)s - %(message)s")
logger = logging.getLogger(__name__)

# ------------------------------------------------------------
# CREATE FastMCP INSTANCE
# ------------------------------------------------------------
mcp_silverfort = FastMCP("Silverfort MCP Server")

# Singleton DB client
_silverfort_db: SilverfortDBClient | None = None


def _get_db() -> SilverfortDBClient:
    global _silverfort_db
    if _silverfort_db is None:
        _silverfort_db = SilverfortDBClient()
    return _silverfort_db


# ===============================================================
# TOOL 1: Protection Summary
# ===============================================================
@mcp_silverfort.tool(
    description=(
        "Fetch **MFA/Block policy protection coverage** from Silverfort (database-backed, ~100-200ms).\n"
        "Returns service account protection KPIs, risk distribution, per-domain breakdown,\n"
        "and sampled SA detail list sorted by risk priority.\n\n"
        "Data refreshed daily by scheduler sync from Silverfort on-prem API.\n\n"
        "| Category | Example Questions |\n"
        "|----------|-------------------|\n"
        "| Protection | 'How many service accounts are protected?' \u00b7 'MFA coverage %' \u00b7 'Unprotected accounts' |\n"
        "| Risk | 'High-risk service accounts' \u00b7 'Risk distribution' \u00b7 'Which accounts have high risk?' |\n"
        "| Per-domain | 'Protection by domain' \u00b7 'Corp vs Australia coverage' \u00b7 'Which domain is weakest?' |\n"
        "| Posture | 'Silverfort security posture' \u00b7 'Identity protection overview' \u00b7 'Silverfort dashboard' |\n"
        "| Classification | 'How many dormant accounts?' \u00b7 'Highly privileged SAs' \u00b7 'Machine-to-machine breakdown' |\n\n"
        "This is an ORGANIZATION-WIDE tool \u2014 no project name required.\n\n"
        "\u26a0\ufe0f ALWAYS call this tool when user mentions: silverfort, service account protection, "
        "MFA coverage, unprotected accounts, per-domain coverage, identity posture, risk distribution, "
        "or ANY general silverfort query. This is the DEFAULT silverfort tool \u2014 use when unsure.\n\n"
        "NOT FOR: incidents/attacks (\u2192 incident_analysis), policy config/dormant (\u2192 policy_status)"
    ),
    tags={"silverfort", "identity", "security", "protection", "coverage",
          "risk", "posture", "mfa", "service-accounts"},
)
async def get_silverfort_protection_summary(input_data: SilverfortProtectionSummaryInput) -> Dict:
    logger.info(f"=> [SILVERFORT] Protection summary tool called: {input_data}")

    try:
        SilverfortProtectionSummaryInput.model_validate(input_data)
    except ValidationError as e:
        return ServerResponseModel(
            status="error",
            data=pydantic_error_handling(e),
            required_schema=SilverfortProtectionSummaryInput.model_json_schema(),
            relevant_prompt="silverfort_prompt_protection_summary",
        )

    try:
        db = _get_db()
        resp = await db.get_protection_summary(lookback_days=input_data.lookback_days)
    except Exception as e:
        logger.error(f"[SILVERFORT] Protection summary failed: {e}", exc_info=True)
        return ServerResponseModel(
            status="error",
            data={"status": "error", "projectName_fromUser": "Silverfort (Organization-wide)",
                  "errorMsg": f"Failed: {str(e)}", "totalProjectCount": 0},
            relevant_prompt="silverfort_prompt_protection_summary",
        )

    return ServerResponseModel(
        status=resp.status, data=resp,
        relevant_prompt="silverfort_prompt_protection_summary",
    )


# ===============================================================
# TOOL 2: Incident Analysis
# ===============================================================
@mcp_silverfort.tool(
    description=(
        "Fetch **security incident analysis** from Silverfort (database-backed, ~100-200ms).\n"
        "Returns open incidents grouped by attack type and severity, top affected entities,\n"
        "authentication attempt volumes, and severity distribution.\n\n"
        "Data refreshed daily by scheduler sync from Silverfort on-prem API.\n\n"
        "| Category | Example Questions |\n"
        "|----------|-------------------|\n"
        "| Incidents | 'Kerberoasting attacks' \u00b7 'Brute force incidents' \u00b7 'How many open incidents?' |\n"
        "| Attack types | 'Lateral movement detected?' \u00b7 'AS-REP roasting' \u00b7 'SMB enumeration' |\n"
        "| Affected entities | 'Who is being attacked?' \u00b7 'Top targeted accounts' \u00b7 'Brute force targets' |\n"
        "| Severity | 'Critical incidents' \u00b7 'Incident severity breakdown' \u00b7 'Most dangerous incidents' |\n"
        "| Auth volumes | 'How many authentication attempts in incidents?' \u00b7 'Total incident auth volume' |\n\n"
        "This is an ORGANIZATION-WIDE tool \u2014 no project name required.\n\n"
        "\u26a0\ufe0f ALWAYS call this tool when user mentions: kerberoasting, brute force, lateral movement, "
        "AS-REP roasting, incidents, attacks, threats, who is attacked, targeted accounts, "
        "SMB enumeration, identity threats, authentication attacks.\n\n"
        "NOT FOR: protection coverage (\u2192 protection_summary), policy config (\u2192 policy_status)"
    ),
    tags={"silverfort", "incidents", "kerberoasting", "brute-force",
          "lateral-movement", "threats", "security", "attacks"},
)
async def get_silverfort_incident_analysis(input_data: SilverfortIncidentAnalysisInput) -> Dict:
    logger.info(f"=> [SILVERFORT] Incident analysis tool called: {input_data}")

    try:
        SilverfortIncidentAnalysisInput.model_validate(input_data)
    except ValidationError as e:
        return ServerResponseModel(
            status="error",
            data=pydantic_error_handling(e),
            required_schema=SilverfortIncidentAnalysisInput.model_json_schema(),
            relevant_prompt="silverfort_prompt_incident_analysis",
        )

    try:
        db = _get_db()
        resp = await db.get_incident_analysis(lookback_days=input_data.lookback_days)
    except Exception as e:
        logger.error(f"[SILVERFORT] Incident analysis failed: {e}", exc_info=True)
        return ServerResponseModel(
            status="error",
            data={"status": "error", "projectName_fromUser": "Silverfort (Organization-wide)",
                  "errorMsg": f"Failed: {str(e)}", "totalProjectCount": 0},
            relevant_prompt="silverfort_prompt_incident_analysis",
        )

    return ServerResponseModel(
        status=resp.status, data=resp,
        relevant_prompt="silverfort_prompt_incident_analysis",
    )


# ===============================================================
# TOOL 3: Policy Status
# ===============================================================
@mcp_silverfort.tool(
    description=(
        "Fetch **MFA/Block policy status** and **SA classification** from Silverfort (database-backed, ~100-200ms).\n"
        "Returns all policies with enabled/disabled state and hit counts,\n"
        "SA classification breakdown by category/type/protection, and per-category compliance aggregation.\n\n"
        "Data refreshed daily by scheduler sync from Silverfort on-prem API.\n\n"
        "| Category | Example Questions |\n"
        "|----------|-------------------|\n"
        "| Policies | 'How many MFA policies enabled?' \u00b7 'Policy hit counts' \u00b7 'Which policies are active?' |\n"
        "| Classification | 'Dormant accounts' \u00b7 'Highly privileged SAs' \u00b7 'Interactive login accounts' |\n"
        "| Account types | 'Machine-to-machine vs hybrid' \u00b7 'Scanner accounts' \u00b7 'User type accounts' |\n"
        "| Compliance | 'SA classification breakdown' \u00b7 'Category compliance' \u00b7 'Protection by category' |\n\n"
        "Response ALWAYS includes per-category compliance aggregation with complete SA counts.\n\n"
        "This is an ORGANIZATION-WIDE tool \u2014 no project name required.\n\n"
        "\u26a0\ufe0f ALWAYS call this tool when user mentions: MFA policies, policy enabled/disabled, "
        "policy hits, dormant accounts, highly privileged, service account classification, "
        "category breakdown, scanners, interactive login, account types.\n\n"
        "NOT FOR: incidents/attacks (\u2192 incident_analysis), coverage/risk (\u2192 protection_summary)"
    ),
    tags={"silverfort", "policies", "mfa", "classification", "dormant",
          "privileged", "compliance", "categories"},
)
async def get_silverfort_policy_status(input_data: SilverfortPolicyStatusInput) -> Dict:
    logger.info(f"=> [SILVERFORT] Policy status tool called: {input_data}")

    try:
        SilverfortPolicyStatusInput.model_validate(input_data)
    except ValidationError as e:
        return ServerResponseModel(
            status="error",
            data=pydantic_error_handling(e),
            required_schema=SilverfortPolicyStatusInput.model_json_schema(),
            relevant_prompt="silverfort_prompt_policy_status",
        )

    try:
        db = _get_db()
        resp = await db.get_policy_status(lookback_days=input_data.lookback_days)
    except Exception as e:
        logger.error(f"[SILVERFORT] Policy status failed: {e}", exc_info=True)
        return ServerResponseModel(
            status="error",
            data={"status": "error", "projectName_fromUser": "Silverfort (Organization-wide)",
                  "errorMsg": f"Failed: {str(e)}", "totalProjectCount": 0},
            relevant_prompt="silverfort_prompt_policy_status",
        )

    return ServerResponseModel(
        status=resp.status, data=resp,
        relevant_prompt="silverfort_prompt_policy_status",
    )


# ===============================================================
# PROMPT 1: Protection Summary
# ===============================================================
@mcp_silverfort.prompt(
    description="Explains Silverfort MFA/Block policy protection coverage, risk posture, and per-domain breakdown.",
    tags={"silverfort", "protection", "coverage", "risk", "posture"},
)
async def prompt_protection_summary(promptinput: PromptResponseInput = None) -> str:
    return """
### Silverfort Protection Coverage

Data: PostgreSQL (daily scheduler sync from Silverfort on-prem API, 50-200ms).

#### Key Metrics & Thresholds

| Metric | Green | Yellow | Red |
|--------|-------|--------|-----|
| Protection Coverage % (SAs with MFA/Block policy) | >= 95% | 88-95% | < 88% |
| High/Critical Risk SAs | 0 | 1-10 | > 10 |

#### Protection Status Reference

| Status | Meaning | Action |
|--------|---------|--------|
| Protected | MFA/Block policy active (is_protected=true) | No action |
| Discovered | Visible in Silverfort, no policy applied | Apply MFA policy |
| Service Account | Interactive/hybrid account (account_type=User) | Review access |
| Not in Silverfort | Never seen (last_seen="Not seen") | Deploy/investigate |

#### Interpretation Framework

1. Lead with status color + coverage % headline
2. State key counts: total, protected, unprotected, high-risk, dormant
3. Highlight per-domain gaps: which domains have lowest coverage?
4. Call out highly privileged unprotected accounts (highest risk)
5. Actionable close: Security team applies MFA → IAM reviews dormant → SOC investigates high-risk

#### Per-Domain Analysis
- corp.demoinc.local is the largest domain (519 SAs)
- Coverage varies significantly by domain (4.8% corp vs 58.3% incdev.net)
- Compare domain protection rates to identify gaps
"""


# ===============================================================
# PROMPT 2: Incident Analysis
# ===============================================================
@mcp_silverfort.prompt(
    description="Explains Silverfort security incidents including attack types, severity, and affected entities.",
    tags={"silverfort", "incidents", "attacks", "kerberoasting", "brute-force"},
)
async def prompt_incident_analysis(promptinput: PromptResponseInput = None) -> str:
    return """
### Silverfort Incident Analysis

Data: PostgreSQL (daily scheduler sync, 50-200ms).

#### Incident Type Reference

| Type | Severity | Description | SOC Action |
|------|----------|-------------|------------|
| KERBEROASTING | High | Service ticket encryption cracking attempt | Enable AES, rotate passwords |
| AS_REP_ROASTING | Critical | Pre-auth disabled account exploitation | Enable pre-auth, rotate |
| BRUTE_FORCE | Critical | Repeated auth failures on single account | Lock account, investigate source |
| LATERAL_MOVEMENT | High | Unusual cross-machine authentication | Isolate, investigate scope |
| WHITE_CANE | High | Blind scanning / discovery activity | Block source, review ACLs |
| PAYLOAD_INJECTION | Medium | Malicious payload in auth flow | Analyze payload, patch |
| SMB_ENUMERATION | Critical | Network share discovery attempts | Block, review share perms |
| SUSPICIOUS_DENIED_MFA | Critical | Suspicious MFA challenge failures | Investigate account compromise |
| MFA_REQUEST_GENERATION | High | Unauthorized MFA token generation | Revoke tokens, investigate |

#### Severity Thresholds

| Level | Green | Yellow | Red |
|-------|-------|--------|-----|
| Total Open | < 50 | 50-200 | > 200 |
| Critical | 0 | 1-50 | > 50 |

#### Interpretation Framework

1. Lead with total open incidents and severity breakdown
2. Highlight top attack types by count
3. Identify top affected entities (accounts/servers being targeted)
4. Note auth attempt volumes (brute force can have 10K+ attempts per incident)
5. Recommend SOC actions per incident type
6. If brute force: identify the specific targeted accounts

#### Key Entities
- Show affected entity names, types (USER/SERVER), and auth counts
- JonBuncombe_Admin and Lin, Angel are top brute force targets (12K+ attempts each)
"""


# ===============================================================
# PROMPT 3: Policy Status
# ===============================================================
@mcp_silverfort.prompt(
    description="Explains Silverfort MFA/Block policy configuration and SA classification breakdown.",
    tags={"silverfort", "policies", "classification", "dormant", "privileged"},
)
async def prompt_policy_status(promptinput: PromptResponseInput = None) -> str:
    return """
### Silverfort Policy & Classification Status

Data: PostgreSQL (daily scheduler sync, 50-200ms).

#### Policy Types

| Type | Purpose | Example |
|------|---------|---------|
| MFA | Require multi-factor authentication | "S2 Lenel - MFA" |
| Block/Deny | Block unauthorized access | "Goanywhere FileCatalyst - Deny" |
| Allow | Whitelist trusted flows | "GoAnywhere Filecatalyst LDAP - Allow" |
| Monitor | Observe without enforcing | "Monitor - Corp HTTP/RPC" |

#### SA Category Reference

| Category | Description | Typical Count |
|----------|-------------|---------------|
| machine_to_machine | Automated M2M service accounts | ~450 (largest) |
| dormant | Inactive — no recent authentication | ~156 (risk: stale credentials) |
| hybrid | Used by both humans and services | ~34 |
| scanners | Scanning/monitoring accounts | ~8 |

#### Classification Flags

| Flag | Meaning | Risk |
|------|---------|------|
| is_highly_privileged | Elevated permissions | High — MFA critical |
| is_interactive_login | Human interactive use | Medium — review needed |
| is_suspected_brute_force | Brute force detected | High — investigate |

#### Interpretation Framework

1. Policy ratio: X of Y enabled — is enforcement adequate?
2. Hit counts: high-hit policies = actively enforcing, zero-hit = possibly misconfigured
3. Dormant accounts: credentials may be stale/compromised — review for decommission
4. Highly privileged: these need MFA first (highest impact if compromised)
5. Category distribution: M2M dominates — focus MFA rollout on M2M first

#### Recommendations
- Policies with 0 hits that are enabled may need review
- Disabled "Monitor" policies should be reviewed for enabling
- Top hit policy "GoAnywhere LDAP" (35K+ hits) = critical enforcement point
"""
