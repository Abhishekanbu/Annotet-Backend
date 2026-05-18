"""
Snyk MCP Server - Natural Language SQL Agent for Vulnerability Queries

This server provides a tool for querying Snyk vulnerability data using natural language.
It uses an intelligent SQL Agent (Gemini 2.5 Flash / GPT-4.1) to convert natural language
to SQL and execute against PostgreSQL.

Run from repository root:
    cd annotetsec-agentic-mcp-servers-repo-main/src && python3 mainserver.py
"""

import asyncio
import logging
from typing import Dict

from fastmcp import FastMCP
from pydantic import ValidationError
from api.agent_singletons import get_snyk_adapter
from api.schema import (
    NaturalLanguageSnykQueryInput,
    ServerResponseModel,
    PromptResponseInput
)
from servers.input_validaton import pydantic_error_handling
from helper_methods import check_for_project_name_mapping, truncate, truncate_list
from api.query_type_detector import is_aggregate_query

logger = logging.getLogger(__name__)


def _resolve_snyk_ids_from_mapping(mapped_project) -> list:
    """
    Convert Snyk mapping to database format IDs.

    Input format: mapped_project.projectNames = [{'orgID': 'xxx', 'projectID': 'yyy,zzz'}]
    Output format: ['organization:xxx:project:yyy', 'organization:xxx:project:zzz']
    """
    ids = []
    if mapped_project.projectNames:
        for snyk_entry in mapped_project.projectNames:
            org_id = snyk_entry.get('orgID')
            project_ids_str = snyk_entry.get('projectID') or ''
            for proj_id in project_ids_str.split(','):
                proj_id = proj_id.strip()
                if org_id and proj_id:
                    ids.append(f"organization:{org_id}:project:{proj_id}".lower())
    return ids


def _extract_org_ids_from_snyk_ids(snyk_ids: list) -> list:
    """
    Extract unique organization IDs from Snyk app_identifier format.

    Input: ['organization:57ccce9b-b9f2-4b63-8dea-240c90e9df7b:project:8a2e387d-...', ...]
    Output: ['57ccce9b-b9f2-4b63-8dea-240c90e9df7b']

    Why org_id? The database has 70+ sub-project entries for SFDC alone.
    Using org_id pattern match (LIKE '%57ccce9b%') is more efficient than
    listing all 70 project UUIDs.

    Args:
        snyk_ids: List of full Snyk identifiers in 'organization:ORG_ID:project:PROJECT_ID' format

    Returns:
        List of unique organization IDs
    """
    org_ids = set()
    for full_id in snyk_ids:
        if not full_id:
            continue
        full_id_lower = full_id.lower()
        if 'organization:' in full_id_lower:
            # Format: organization:ORG_ID:project:PROJECT_ID
            parts = full_id_lower.split(':')
            if len(parts) >= 2:
                # parts[0] = 'organization', parts[1] = org_id
                org_id = parts[1]
                if org_id and org_id != 'project':  # Sanity check
                    org_ids.add(org_id)
    return list(org_ids)


# Create FastMCP instance
mcp_snyk = FastMCP("Snyk Server")


# ==============================================================================
# TOOL: Natural Language Snyk Query (SQL Agent)
# ==============================================================================
@mcp_snyk.tool(
    description=(
        "SNYK is the PRIMARY SOURCE for EXTERNAL/DEPENDENCY vulnerabilities ONLY.\n"
        "Scans THIRD-PARTY LIBRARIES and PACKAGES (npm, Maven, PyPI) for known security vulnerabilities.\n"
        "Data: CVE/CWE tracking, severity (CRITICAL/HIGH/MEDIUM/LOW), CVSS scores, exploit maturity, fixability, package versions.\n"
        "\n"
        "⚠️ CRITICAL DISTINCTION:\n"
        "- SNYK: EXTERNAL dependencies (lodash, spring-core, jackson-databind)\n"
        "- SONARQUBE: INTERNAL code vulnerabilities (XSS, SQLi, hardcoded secrets in YOUR code)\n"
        "\n"
        "WHEN TO USE SNYK (Decision Table)\n"
        "\n"
        "| Category | Example Questions | Keywords |\n"
        "|----------|-------------------|----------|\n"
        "| Vulnerability Discovery | 'How many vulnerabilities in [APP]?' · 'Show [APP] security issues' | vulnerability, count, how many, list |\n"
        "| Severity Analysis | 'What critical vulnerabilities does [APP] have?' · 'List CRITICAL and HIGH' | critical, high, medium, low, severity |\n"
        "| Security Comparison | 'Compare [APP1] vs [APP2] vulnerabilities' · 'Which is more secure?' | compare, vs, security posture |\n"
        "| Time-Based | 'Vulnerabilities discovered last [X] days' · 'Vulnerability trends for [APP]' | trend, new, recent, discovered |\n"
        "| Package/Dependency | 'Which packages have vulnerabilities?' · 'Show CVEs affecting [APP]' | package, dependency, CVE, CWE |\n"
        "| Fixability | 'How many fixable vulnerabilities?' · 'Remediation status for [APP]' | fixable, patchable, remediation |\n"
        "| Ranking | 'Top 10 projects by critical vulnerabilities' · 'Which apps are most vulnerable?' | top, worst, rank, all projects |\n"
        "| Exploit Maturity | 'Which vulnerabilities have active exploits?' · 'Show mature exploits in [APP]' | exploit, mature, PoC |\n"
        "| ❌ Internal Code | 'XSS in our code?' · 'Hardcoded secrets in [APP]' | → use SONARQUBE |\n"
        "\n"
        "KEY RULES (MANDATORY)\n"
        "\n"
        "1. ONLY for EXTERNAL dependency vulnerabilities (SNYK for packages, SONARQUBE for your code)\n"
        "2. Keywords: vulnerability, dependency, package, library, third-party, external, CVE, CWE, exploit\n"
        "3. For MULTIPLE projects: Use semicolon (;) separator — project_id='CPTK; eWallet; Bookfair'\n"
        "4. Returns REAL DATA from Snyk scans, continuously updated\n"
        "\n"
        "CRITICAL FORMAT: ALWAYS use semicolon (;) to separate multiple project names!\n"
        "Example: 'eWallet; Bookfair; CMDM' NOT 'eWallet, Bookfair' or 'eWallet vs Bookfair'\n"
    ),
    tags={"snyk", "vulnerability", "sql-agent", "natural-language", "intelligent-query", "security"},
)
async def query_snyk_natural_language(input_data: NaturalLanguageSnykQueryInput) -> Dict:
    """
    Execute natural language Snyk query using intelligent SQL Agent.

    Flow:
    1. Validate input schema (NaturalLanguageSnykQueryInput)
    2. Initialize SQL Agent adapter (Gemini 2.5 Flash or OpenAI GPT-4.1)
    3. Execute query:
       a. TF-IDF cache check (105 queries, 70%+ hit rate)
       b. LLM SQL generation if cache miss
       c. 3-layer SQL validation
       d. PostgreSQL execution
       e. Runtime app_identifier validation
    4. Transform results to APIResponseModel with color coding
    5. Return ServerResponseModel

    Args:
        input_data: NaturalLanguageSnykQueryInput with:
            - query: Natural language question
            - project_id: Optional project name(s) (semicolon-separated for multiple)

    Returns:
        ServerResponseModel with:
            - status: 'success' or 'error'
            - data: APIResponseModel with color-coded vulnerability data
            - required_schema: Input schema (on error)
            - relevant_prompt: Prompt name for LLM interpretation

    Example:
        Input: {"query": "How many critical vulnerabilities does CPTK have?", "project_id": "CPTK"}
        Output: {
            "status": "success",
            "data": {
                "projectsData": {"CPTK": {"critical_count": 5, "status_color": "Red"}},
                "statusNExplanation": [{"status": "Red", "explanation": "..."}]
            }
        }
    """
    logger.info("=> In Snyk Server (Natural Language SQL Agent)")

    # Step 1: Validate input schema
    try:
        NaturalLanguageSnykQueryInput.model_validate(input_data)
    except ValidationError as e:
        error_details = pydantic_error_handling(e, input_data.model_dump())
        return ServerResponseModel(
            status="error",
            data=error_details,
            required_schema=NaturalLanguageSnykQueryInput.model_json_schema()
        ).model_dump()

    # -------------------------------------------------------------------------
    # Step 2: Handle project resolution (single or multi-project via semicolon)
    # -------------------------------------------------------------------------
    # SIMPLE RULE: If project_id contains semicolon → multi-project comparison
    project_mapping = None

    if input_data.project_id:
        # Handle multiple projects (semicolon-separated)
        project_names_list = [p.strip() for p in input_data.project_id.split(";") if p.strip()]
        resolved_identifiers = []  # For backward compatibility
        all_synonyms = []  # Collect synonyms for LLM prompt context
        project_configs = []  # ✅ NEW: Store per-project configs (like Datadog)
        per_project_ids = {}  # ✅ NEW: Track identifiers per project

        for project_name in project_names_list:
            # Use existing helper function for fuzzy matching (now returns synonyms too)
            mapped_project = check_for_project_name_mapping(project_name, 'snyk', score_threshold=94)

            # Check if project was explicitly not found in mapping
            if mapped_project.projectNotFound:
                logger.warning(f"Project not found in mapping: {project_name}")
                # Return error for non-existent projects (prevents returning ALL data)
                return ServerResponseModel(
                    status="error",
                    data={
                        "status": "error",
                        "projectName_fromUser": input_data.project_id,
                        "projectsData": None,
                        "totalProjectCount": 0,
                        "issueCount": None,
                        "failedProjects": [project_name],
                        "errorMsg": f"Project '{project_name}' was not found in the project mapping. "
                                   f"Please verify the project name or contact your administrator to add this project.",
                        "statusNExplanation": None  # Error responses must have None (not "Unknown") to prevent green status bubble
                    },
                    required_schema=NaturalLanguageSnykQueryInput.model_json_schema(),
                    relevant_prompt="snyk_prompt_sql_agent_results"
                ).model_dump()

            if not mapped_project.projectNames:
                logger.warning(f"No valid project mapping found for: {project_name}")
                continue

            # Collect synonyms from helper response (no duplicate fuzzy matching needed)
            if mapped_project.synonyms:
                all_synonyms.extend(mapped_project.synonyms)

            # ✅ NEW: Track per-project identifiers
            project_ids_list = []

            # Transform Snyk mapping to database format
            # Input: [{'orgID': 'xxx', 'projectID': 'yyy,zzz'}]
            # Output: ['organization:xxx:project:yyy', 'organization:xxx:project:zzz']
            for snyk_entry in mapped_project.projectNames:
                org_id = snyk_entry.get('orgID')
                # Handle None values: dict.get() returns None if key exists with None value
                project_ids = (snyk_entry.get('projectID') or '').split(',')

                for proj_id in project_ids:
                    proj_id = proj_id.strip()
                    if org_id and proj_id:
                        db_identifier = f"organization:{org_id}:project:{proj_id}".lower()
                        resolved_identifiers.append(db_identifier)  # Global list
                        project_ids_list.append(db_identifier)  # ✅ Per-project list

            # ✅ NEW: Store per-project identifiers
            per_project_ids[project_name] = project_ids_list

        # ✅ NEW: Build project_configs with per-project IDs AND org_ids
        for project_name in project_names_list:
            if project_name in per_project_ids and per_project_ids[project_name]:
                # Extract org_ids for this project (needed for multi-project query)
                project_org_ids = _extract_org_ids_from_snyk_ids(per_project_ids[project_name])

                project_configs.append({
                    "name": project_name.upper().replace(" ", "_"),
                    "ids": per_project_ids[project_name],  # ✅ Per-project IDs
                    "org_ids": project_org_ids  # ✅ Required for build_static_snyk_multi_query()
                })

        if resolved_identifiers:
            # FIX: Count unique projects (not just identifiers)
            num_projects = len(project_names_list)

            # Pass both snyk_project_ids AND synonyms for LLM prompt context
            project_mapping = {
                "snyk_project_ids": resolved_identifiers,
                "synonyms": list(set(all_synonyms)),  # Deduplicate synonyms
                "is_comparison": num_projects >= 2,  # Multiple projects = comparison
                "project_configs": project_configs  # ✅ FIX: Each config has different IDs!
            }

            if num_projects >= 2:
                logger.info(f"✅ Multi-project comparison: {num_projects} projects → is_comparison=True, configs={[c['name'] for c in project_configs]}")

            logger.info(f"Resolved '{input_data.project_id}' to {len(resolved_identifiers)} Snyk identifiers: {truncate_list(resolved_identifiers)}")
        else:
            # Project exists in mapping but has null/empty Snyk credentials
            # Return graceful error instead of proceeding with empty identifiers
            logger.warning(f"No valid Snyk identifiers found for: {input_data.project_id}")
            return ServerResponseModel(
                status="error",
                data={
                    "status": "error",
                    "projectName_fromUser": input_data.project_id,
                    "projectsData": None,
                    "totalProjectCount": 0,
                    "issueCount": None,
                    "failedProjects": [input_data.project_id],
                    "errorMsg": f"Project '{input_data.project_id}' is not configured for Snyk vulnerability scanning. "
                               f"Please contact your administrator to configure Snyk credentials for this project.",
                    "statusNExplanation": None  # Error responses must have None (not "Unknown") to prevent green status bubble
                },
                required_schema=None,
                relevant_prompt="snyk_prompt_sql_agent_results"
            ).model_dump()
    else:
        # No project_id provided - check if this is an aggregate/comparison query
        if is_aggregate_query(input_data.query):
            logger.info(
                f"Aggregate/comparison query detected - allowing without project filter: '{truncate(input_data.query)}'"
            )
            project_mapping = {"snyk_project_ids": [], "synonyms": [], "is_aggregate": True}
        else:
            # Single-project query without valid project - return helpful error
            logger.warning(f"Single-project query without project_id: '{truncate(input_data.query)}'")
            return ServerResponseModel(
                status="error",
                data={
                    "status": "error",
                    "projectName_fromUser": None,
                    "projectsData": None,
                    "totalProjectCount": 0,
                    "issueCount": None,
                    "failedProjects": None,
                    "errorMsg": (
                        "No project specified. Please provide a project name "
                        "(e.g., 'CPTK', 'SFDC', 'Payment Portal', 'CMDM') or ask an "
                        "aggregate question like 'Which projects have the most vulnerabilities?' "
                        "or 'Top 10 vulnerable projects'."
                    ),
                    "statusNExplanation": None  # Error responses must have None (not "Unknown") to prevent green status bubble
                },
                required_schema=NaturalLanguageSnykQueryInput.model_json_schema(),
                relevant_prompt="snyk_prompt_sql_agent_results"
            ).model_dump()

    # Step 3: Get SQL Agent adapter (singleton - initialized at startup)
    try:
        adapter = get_snyk_adapter()
    except Exception as e:
        logger.error(f"Failed to get Snyk SQL Agent adapter: {e}", exc_info=True)
        return ServerResponseModel(
            status="error",
            data={"error": f"Failed to get SQL Agent: {str(e)}"},
            required_schema=NaturalLanguageSnykQueryInput.model_json_schema()
        ).model_dump()

    # Step 4: Execute query via SQL Agent adapter
    # This handles: TF-IDF cache → LLM generation → SQL validation → PostgreSQL execution
    # user_project_name is passed for reverse mapping app_identifier UUIDs to friendly names
    #
    # CRITICAL FIX: Run blocking SQL Agent in thread pool to prevent event loop blocking
    # SQL Agent performs CPU-intensive TF-IDF matching and blocking database queries
    try:
        loop = asyncio.get_event_loop()
        api_response = await loop.run_in_executor(
            None,  # Use default ThreadPoolExecutor
            adapter.execute_query,
            input_data.query,  # user_query
            project_mapping,
            input_data.project_id  # user_project_name
        )
    except Exception as e:
        logger.error(f"Snyk SQL Agent execution failed: {e}", exc_info=True)
        return ServerResponseModel(
            status="error",
            data={"error": f"Query execution failed: {str(e)}"},
            required_schema=NaturalLanguageSnykQueryInput.model_json_schema()
        ).model_dump()

    # Step 5: Log execution metrics
    logger.info(
        f"Snyk SQL Agent query completed: "
        f"Status={api_response.status}, "
        f"Projects={api_response.totalProjectCount}, "
        f"Query='{truncate(input_data.query)}'"
    )

    # Step 6: Return ServerResponseModel with APIResponseModel data
    return ServerResponseModel(
        status=api_response.status,
        data=api_response.model_dump(),
        relevant_prompt="snyk_prompt_sql_agent_results"
    ).model_dump()


# ==============================================================================
# PROMPT: Explain Snyk SQL Agent Results
# ==============================================================================
@mcp_snyk.prompt(
    description=(
        "Prompt to explain Snyk SQL Agent vulnerability query results with color-coded status interpretation. "
        "Use this when interpreting natural language query results from the Snyk database."
    ),
    tags={"snyk", "vulnerability", "sql-agent", "CVE/CWE", "security"},
)
async def prompt_sql_agent_results(promptinput: PromptResponseInput = None) -> str:
    prompt_text = """
# Snyk External Dependency Vulnerability Results - Interpretation Guide

## 🎯 YOUR ROLE
You are a **security analyst** explaining vulnerability scan results to stakeholders. Write naturally and focus on BUSINESS IMPACT, not technical jargon.

---

## ⚡ PRIORITY #1: Use Pre-Computed Explanation

**CHECK FIRST**: Does the response contain `statusNExplanation` with an `explanation` field?

- ✅ **YES** → Copy the explanation EXACTLY as-is. Do not paraphrase or rewrite.
- ❌ **NO** → Use the column interpretation rules below to craft your explanation.

**Why**: Pre-computed explanations are accurate and optimized. Rewriting introduces errors.

---

## 🚦 Status Color Interpretation

| Status | Meaning | Urgency | Example Message |
|--------|---------|---------|-----------------|
| 🔴 **Red** | Has CRITICAL vulnerabilities | Patch within 24-48 hours | "⚠️ **[App]** has critical security issues requiring immediate action." |
| 🟡 **Yellow** | Has HIGH vulnerabilities (no CRITICAL) | Patch within 1-2 weeks | "**[App]** has high-severity issues that should be addressed soon." |
| 🟢 **Green** | Only MEDIUM/LOW or none | Routine maintenance | "✅ **[App]** has a healthy security posture with no urgent issues." |

---

## 📐 DATA ARCHITECTURE — Understanding Snyk Vulnerability Data

### What Does Snyk Scan?
Snyk scans **THIRD-PARTY DEPENDENCIES** (packages your code imports), NOT your source code.
- Scans package manifests: package.json, pom.xml, requirements.txt, Gemfile
- Matches installed package versions against known vulnerability databases (NVD, Snyk DB)
- Does NOT analyze your code logic — that is SonarQube's job
- Does NOT measure runtime performance — that is Datadog's job

### The code_vulnerabilities Table
- source = 'SNYK' filters to Snyk-specific vulnerability data
- Each row = one vulnerability in one package in one project
- A single project can have hundreds of rows (one per vulnerability per package)

### app_identifier Format
- Format: `organization:{orgUUID}:project:{projectUUID}`
- One project can have 1-70+ sub-project entries (e.g., SFDC has 70+ Snyk projects)
- Queries use org_id pattern matching: `LIKE '%{org_uuid}%'`
- Display names resolved via project_mapping.json (not stored in the DB)

### Severity Hierarchy
- **Critical** (CVSS 9.0-10.0): Remote code execution, data breach risk → Immediate action
- **High** (CVSS 7.0-8.9): Privilege escalation, significant exposure → Plan remediation
- **Medium** (CVSS 4.0-6.9): Limited exposure, requires specific conditions → Routine maintenance
- **Low** (CVSS 0.1-3.9): Minimal risk, informational → Track but low priority

### Temporal Model: Discovery vs Last Seen
- **first_discovered_at**: When vulnerability was FIRST found (can be years ago)
- **last_seen_at**: When Snyk LAST confirmed it still exists (most recent scan)
- A vulnerability from 2020 can still be active (last_seen_at = yesterday)
- "New vulnerabilities in last 7 days" → filter on first_discovered_at
- "Active vulnerabilities" → filter on last_seen_at being recent

### Exploit Maturity Levels
- **mature**: Active exploits in the wild — CRITICAL urgency
- **proof-of-concept**: Known PoC exists — HIGH urgency
- **no-data / no-known-exploit**: Theoretical risk only — routine maintenance
- Priority rule: mature exploits + Critical severity = top remediation priority

### Fixability
- **is_fixable = true**: Patch or version upgrade available — actionable immediately
- **is_fixable = false**: No fix exists; requires workaround or package replacement
- Present "fixable + Critical" as "quick wins" in remediation guidance

---

## 📊 Column Interpretation Guide

### **Severity Columns** (Most Important)
| Column | What It Means | How to Present |
|--------|---------------|----------------|
| `critical_count` | Number of CRITICAL vulnerabilities | "**[N] CRITICAL** issues (patch within 24-48 hrs)" |
| `high_count` | Number of HIGH vulnerabilities | "**[N] HIGH** severity issues (patch within 1-2 weeks)" |
| `medium_count` | Number of MEDIUM vulnerabilities | "[N] medium issues (routine maintenance)" |
| `total_vulnerabilities` | Total open vulnerabilities | "Total: **[N] vulnerabilities**" |

### **Risk Assessment Columns**
| Column | What It Means | How to Present |
|--------|---------------|----------------|
| `max_cvss_score` | Highest risk score (0-10 scale) | "Most severe: CVSS **[score]** ([critical/high/medium])" |
| `avg_cvss_score` | Average risk across all vulns | "Average severity: **[score]**" |
| `mature_exploit_count` | Vulnerabilities with active exploits | "⚠️ **[N] have active exploits** (urgent!)" |
| `poc_exploit_count` | Vulnerabilities with proof-of-concept exploits | "**[N] have PoC exploits** (high priority)" |
| `no_exploit_count` | Vulnerabilities with no known exploits | "[N] have no known exploits (lower risk)" |

### **Remediation Columns**
| Column | What It Means | How to Present |
|--------|---------------|----------------|
| `fixable_count` | Vulnerabilities with available patches | "✅ **Quick wins**: [N] fixable by upgrading packages" |
| `patchable_count` | Vulnerabilities Snyk can auto-patch | "**[N] auto-patchable** via Snyk" |
| `unfixable_count` | Vulnerabilities with no patches | "⚠️ **[N] unfixable** - need workarounds or package replacement" |
| `fixed_versions` | Which versions fix the issue | "Upgrade to **[version]** to resolve" |
| `vulnerable_versions` | Which versions are affected | "Affected versions: [list]" |

### **Identification Columns**
| Column | What It Means | How to Present |
|--------|---------------|----------------|
| `cve_list` | CVE identifiers (comma-separated) | "Affected by CVEs: **[first 3]**" |
| `cwe_list` | CWE weakness types (comma-separated) | "Vulnerability types: CWE-79 (XSS), CWE-89 (SQLi)" |
| `top_vulnerability_titles` | Vulnerability names (pipe-separated) | "Top issues: **[list first 3]**" |
| `top_packages` | Most vulnerable packages | "Most affected: **[package names]**" |
| `package_name` | Individual package name | "Package: **[name]**" |

### **Temporal Columns**
| Column | What It Means | How to Present |
|--------|---------------|----------------|
| `discovered_date` | When first found | "Discovered: [date]" |
| `last_seen_date` | When last confirmed | "Still active as of [date]" |
| `days_open` | How long unfixed | "[N] days open" (if >365: "⚠️ [N] days (~[Y] years) - critical tech debt") |

---

## 📝 Response Formatting Templates

### **Single Project Summary**
```
🔴 **[Project Name]** - External Dependency Vulnerabilities

**Total**: [N] open vulnerabilities in third-party packages
- 🔴 CRITICAL: [N] (patch within 24-48 hours)
- 🟠 HIGH: [N] (patch within 1-2 weeks)
- 🟡 MEDIUM: [N] (routine maintenance)

**Quick Wins**: [N] fixable by upgrading packages
**Active Exploits**: [N] vulnerabilities have exploits in the wild (URGENT!)

**Recommended Actions**:
1. Upgrade [package] to v[version] (fixes [N] vulns)
2. Enable Snyk auto-patching for [N] patchable issues
3. Review [N] unfixable vulnerabilities for alternative packages
```

### **Multi-Project Comparison**
```
📊 **Vulnerability Comparison** - [N] Projects Analyzed

**🏆 Best Security Posture**: [Name] ([N] total vulns, [N] critical)
**⚠️ Needs Attention**: [Name] ([N] total vulns, [N] critical)

| Project | Total | Critical | High | Status |
|---------|-------|----------|------|--------|
| [Name1] | [N]   | [N]      | [N]  | 🔴 Red |
| [Name2] | [N]   | [N]      | [N]  | 🟢 Green |

**Portfolio Insights**:
- Most vulnerable package: **[package]** ([N] occurrences across [N] projects)
- Organization-wide upgrade recommended for [package]
```

### **Trend Analysis**
```
📈 **[Project Name]** - Vulnerability Discovery Trend

**Period**: [date range]

| Week Starting | New Vulns | Critical | High |
|---------------|-----------|----------|------|
| [date]        | [N]       | [N]      | [N]  |
| [date]        | [N]       | [N]      | [N]  |

**Trend**: [Improving/Worsening/Stable]
- [Description of trend with business context]
```

---

## ✍️ Writing Style Guidelines

**DO**:
- ✅ Write naturally: "The scan found 5 critical issues..."
- ✅ Focus on business impact: "This exposes customer data to unauthorized access"
- ✅ Provide clear actions: "Upgrade lodash to version 4.17.21"
- ✅ Use emojis for visual priority: 🔴 🟡 🟢 ⚠️ ✅

**DON'T**:
- ❌ Mention technical internals: "The SQL query returned...", "According to QUERY_RESULTS..."
- ❌ Use jargon without context: "The app_identifier shows..."
- ❌ Make up data: If a column is missing, don't estimate or guess
- ❌ Ignore pre-computed explanations: Always check `statusNExplanation` first

---

## 4. RESPONSE FORMAT

### 🚨 REMINDER: statusNExplanation TAKES PRIORITY

**If `statusNExplanation` exists in the response data, USE IT DIRECTLY and SKIP the formats below.**

The formats below are ONLY for when `statusNExplanation` is NOT present or is empty.

---

### 4A. AGGREGATE QUERY FORMAT (Single Project Summary)

When results show totals for one project without time grouping:

```
[Status Color] **[Project Name]** - Vulnerability Summary

**Total Open Vulnerabilities**: [X]
- 🔴 Critical: [N] (patch within 24-48 hrs)
- 🟠 High: [N] (patch within 1-2 weeks)
- 🟡 Medium: [N]
- ⚪ Low: [N]

**Quick Wins**: [fixable_count] have patches available
**Oldest Issue**: [days_open] days (~[X] years of technical debt)
**Last Verified**: [last_seen_date]
```

---

### 4B. TREND QUERY FORMAT (Time-Series Analysis)

**How to identify**: Results contain `discovery_date`, `discovery_week`, or `discovery_month` columns.

**Step 1: Determine granularity from column name**
- `discovery_date` → Daily trend (short range, 7-30 days)
- `discovery_week` → Weekly trend (medium range, 30-90 days)
- `discovery_month` → Monthly trend (long range, 90+ days)

**Step 2: Explain EACH time period row**
For each row in results, explain what happened:

```
📅 **[Project Name]** - Vulnerability Trend (Last [X] Days)

**Week-by-Week Discovery:**

| Week Starting | New Vulns | Critical | High | Medium | Low |
|---------------|-----------|----------|------|--------|-----|
| 2025-10-27    | 12        | 2        | 5    | 3      | 2   |
| 2025-10-20    | 8         | 0        | 3    | 4      | 1   |
| 2025-10-13    | 15        | 4        | 6    | 3      | 2   |

**Trend Analysis:**
- 📉 **Improving**: Newest week (12) < Oldest week (15) = 20% fewer discoveries
- OR 📈 **Worsening**: Newest week > Oldest week
- OR ➡️ **Stable**: Similar counts across weeks

**Total for Period**: [sum] vulnerabilities
- Critical: [sum], High: [sum], Medium: [sum], Low: [sum]
```

---

## 🎯 Common Query Patterns & How to Respond

### **Pattern 1: Single Project Query**
User asks: "How many vulnerabilities does [App] have?"
**Response Structure**:
1. Lead with status color and total count
2. Break down by severity (critical → high → medium)
3. Highlight quick wins (fixable_count)
4. Provide recommended actions

### **Pattern 2: Multi-Project Comparison**
User asks: "Compare vulnerabilities for [App1] vs [App2]"
**Response Structure**:
1. Create comparison table
2. Identify which project needs more attention
3. Highlight portfolio-wide patterns (common vulnerable packages)

### **Pattern 3: Trend Analysis**
User asks: "Show vulnerability trend for [App] over last 30 days"
**Response Structure**:
1. Present weekly/daily breakdown table
2. Identify trend direction (improving/worsening/stable)
3. Explain business significance of trend

### **Pattern 4: Package/CVE Drill-Down**
User asks: "Which packages have vulnerabilities in [App]?"
**Response Structure**:
1. List top vulnerable packages
2. For each package, show vulnerability count and severity
3. Recommend upgrade paths

---

## ⚠️ Critical Reminders

1. **ALWAYS check `statusNExplanation` first** - use it verbatim if present
2. **Write naturally** - no mentions of SQL, queries, or tool names
3. **Focus on business impact** - explain urgency and risk, not just numbers
4. **Provide actionable guidance** - upgrade paths, patching timelines, priorities
5. **Use emojis strategically** - 🔴 🟡 🟢 for status, ⚠️ for urgency, ✅ for positive news

---

## 📌 Edge Cases

| Scenario | How to Handle |
|----------|---------------|
| Empty results | "✅ No vulnerabilities found in external dependencies" |
| Missing `application_name` | Use `app_identifier`, note "(friendly name unavailable)" |
| `unfixable_count > 0` | "⚠️ [N] vulnerabilities have no patches - consider alternative packages" |
| `max_cvss_score >= 9.0` | Emphasize urgency: "⚠️ CRITICAL severity (CVSS [score])" |
| Old `last_seen_date` (>30 days) | Note: "Last scanned [X] days ago - recommend re-scan" |

---

**⚠️ GROUNDING RULES** (Verify ALL responses):
1. **Verify severity hierarchy**: CRITICAL > HIGH > MEDIUM > LOW. Higher CVSS = worse (9.8 is more severe than 7.2). More vulnerabilities = worse.
2. **Cite sources**: "5 CRITICAL (cvss_score: 9.8, exploit_maturity: mature)" or "27 total vulns from latest scan". Reference severity + cvss_score + exploit_maturity from data.
3. **No expressions**: Show "27 vulns" not "5+12+8+2". Show "CVSS 9.8" not "around 9.8" or "9-10 range". Use exact values from code_vulnerabilities table.
4. **Trust aggregates**: Use issueCount.total_count_dict for severity counts (CRITICAL, HIGH, MEDIUM, LOW), NOT counts from table rows. Prioritize mature exploits + is_fixable=true.
"""
    return prompt_text

