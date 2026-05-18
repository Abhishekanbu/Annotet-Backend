/**
 * Intent Extraction Helper Module
 *
 * Extracts project names, metric categories, and time periods from natural language queries
 * using LLM-powered intent recognition with fuzzy matching for project names.
 *
 * This module is used by cardsApi.ts for built-in intent extraction.
 */

import { z } from "zod/v4";
import { generateObject } from "ai";
import { getModelForAgent } from "../../agents/agents.ts";
import { checkForProjectNameMapping } from "../../helpers.ts";
import { findFirstExistingPath } from "../../utils/asyncFileUtils";

// ============================================================================
// SCHEMA DEFINITION
// ============================================================================

/**
 * Schema for LLM extraction result
 */
export const IntentExtractionSchema = z.object({
  projectNames: z
    .array(z.string())
    .describe(
      "List of project names or application identifiers found in the question. Return empty array if none found.",
    ),
  metricCategory: z
    .string()
    .describe(
      "High-level metric category: 'teamcomparison', 'performancecomparison', 'qualitycomparison', 'functionalcomparison', 'performance', 'functional', 'quality', 'operational', 'vulnerability', 'sprintdata', 'jira_data', 'servicenow_data', 'umbrella', 'sentinelone', 'silverfort', 'dynatrace', 'datadog', 'silverfort_data', 'itam_data', 'jira_tickets', or 'NA' if unclear. Use 'jira_data' for raw Jira table questions (issue keys, Jira project list, Jira users/teams/comments, assignee lists). Use 'jira_tickets' for Jira ticket queries WITHOUT a project name (open tickets, ticket status, priority, sprint tickets). Use 'functional' for bug/defect queries WITH a project name (e.g., 'bugs in CMDM'). Use 'servicenow_data' for raw ServiceNow table questions (CMDB items, incident lists, change requests, SNOW users) when the user is asking for records from those systems rather than aggregated operational KPIs. Use 'dynatrace' for Dynatrace-specific queries (infrastructure monitoring, Dynatrace logs/metrics). Use 'datadog' for DataDog-specific queries (APM, DataDog logs, observability, trace analysis). Use 'silverfort' for service account protection summary queries. Use 'silverfort_data' for Silverfort alerts, authentication logs, failed logins, MFA queries. CRITICAL: If query mentions 'alerts', 'auth logs', 'authentication', 'failed login', or 'MFA' with Silverfort, return 'silverfort_data' NOT 'silverfort'.",
    ),
  timePeriodDays: z
    .union([z.number().int().positive(), z.literal("NA")])
    .describe(
      "Time period in DAYS (integer) or 'NA' if not mentioned. Examples: last week = 7, last month = 30, last 90 days = 90, last year = 365",
    ),
  platformName: z
    .string()
    .optional()
    .describe(
      "Server/platform type for vulnerability queries ONLY. Extract the platform/server type when user asks about infrastructure vulnerabilities. " +
      "Supported platforms: 'Linux Server' (linux, rhel, ubuntu, centos, debian, fedora), 'Windows Server' (windows, windows server, win2019, win2022), " +
      "'Application' (application server, app server), 'ESXi/VCenter' (esx, esxi, vmware esx, vcenter, vsphere — ALL map to 'ESXi/VCenter'), 'AIX Server' (aix), " +
      "'Network' (network, network gear, network device for aggregate view), 'IP Router' (router, routers, cisco router), 'IP Switch' (switch, switches, layer 2 switch), " +
      "'IP Firewall' (firewall, firewalls, palo alto, fortinet, checkpoint, fortigate), " +
      "'Hadoop' (hadoop, hadoop server, hadoop instance), 'Appliance' (appliance, appliances, linux appliance), " +
      "'Windows - MS SQL' (ms sql, mssql, microsoft sql, sql server vulnerabilities). " +
      "IMPORTANT: Always include 'Server' suffix for Linux, Windows, AIX platforms (e.g., 'Windows Server' not 'Windows'). " +
      "IMPORTANT: 'Hadoop', 'Appliance', and 'Windows - MS SQL' are platform types, NOT hosting locations. Extract them as platformName, not hostedAt. " +
      "IMPORTANT: 'ESX Server' and 'VMware vCenter Server Object' are COMBINED into 'ESXi/VCenter'. Always extract as 'ESXi/VCenter'. " +
      "For network devices: Use specific types (IP Router, IP Switch, IP Firewall) when user explicitly mentions router/switch/firewall. Use 'Network' for general network device queries. " +
      "Return undefined if: no platform mentioned, user wants 'all platforms', query mentions multiple platforms (comparison), or query is NOT about vulnerabilities.",
    ),
  vulnerabilityType: z
    .string()
    .optional()
    .describe(
      "ONLY for vulnerability queries. Return one or more comma-separated values from: 'OS', 'NON-OS', 'Others'. " +
      "Single value: 'OS'. Multiple values: 'OS, NON-OS'. " +
      "🚫 DO NOT extract vulnerabilityType from platform names like 'windows', 'linux' — those are platformName, NOT vulnerabilityType! " +
      "✅ Extract 'OS' whenever the word 'os' appears ANYWHERE in the query in a vulnerability context — regardless of position or surrounding words. " +
      "✅ Extract 'NON-OS' whenever 'non os' or 'non-os' appears anywhere in the query. " +
      "The word 'os' does NOT need to be adjacent to 'vulnerabilities' — it can be separated by other words like severity or platform. " +
      "Examples: 'os critical vulnerabilities' → 'OS', 'critical os windows vulnerabilities' → 'OS', 'non os hosted at aws' → 'NON-OS'. " +
      "Return undefined ONLY if neither 'os' nor 'non-os' nor 'others' is mentioned in the query.",
    ),
  hostedAt: z
    .string()
    .optional()
    .describe(
      "ONLY for vulnerability queries. Return one or more comma-separated values from: 'OnPrem', 'Oracle', 'Invia', 'Cloud', 'AWS', 'Azure', 'GCP'. " +
      "Single value: 'AWS'. Multiple values: 'AWS, OnPrem'. " +
      "🔴 CRITICAL: Extract hostedAt INDEPENDENTLY of other filters! If query says 'critical os vulnerabilities hosted on aws', extract hostedAt: 'AWS' ALONG WITH severity AND vulnerabilityType! " +
      "CRITICAL RULE: If you see 'hosted on aws', 'hosted at aws', or the word 'aws' anywhere in the query, you MUST return 'AWS'! " +
      "IMPORTANT: 'Hadoop' and 'Appliance' are platform types — extract them as platformName, NOT hostedAt! " +
      "EXTRACTION PATTERNS: " +
      "'hosted on aws' → 'AWS', 'hosted at aws' → 'AWS', 'aws' → 'AWS', " +
      "'on-prem' → 'OnPrem', 'on premise' → 'OnPrem', 'onprem' → 'OnPrem', " +
      "'oracle' → 'Oracle', 'cloud' → 'Cloud', 'invia' → 'Invia'. " +
      "⚠️ NEVER skip hostedAt just because you're extracting other filters like severity or vulnerabilityType! Extract ALL mentioned filters. " +
      "Return undefined if no hosting location mentioned.",
    ),
  severity: z
    .string()
    .optional()
    .describe(
      "ONLY for vulnerability queries. Return one or more comma-separated values from: 'Critical', 'High', 'Medium', 'Low'. " +
      "Single value: 'High'. Multiple values: 'High, Medium'. " +
      "Extract ALL severity words mentioned ANYWHERE in the query — regardless of position or surrounding words. " +
      "Extract severity INDEPENDENTLY of other filters — if query says 'critical os vulnerabilities', extract BOTH severity: 'Critical' AND vulnerabilityType: 'OS'. " +
      "NEVER skip severity just because you're extracting other filters. " +
      "Return undefined if none of 'critical', 'high', 'medium', 'low' appear in the query.",
    ),
  aging: z
    .string()
    .optional()
    .describe(
      "ONLY for vulnerability queries. ALWAYS return one of EXACTLY these bucket values: '0-60', '60-90', '90+'. " +
      "Multiple buckets: comma-separated like '0-60, 60-90'. " +
      "These are AGE BUCKETS: '0-60' = less than 60 days old, '60-90' = between 60-90 days old, '90+' = older than 90 days. " +
      "Use your natural language understanding to map ANY age-related phrase to the correct bucket. " +
      "Do NOT limit yourself to specific wordings — understand the INTENT. ANY phrase meaning 'older/greater/more than 90 days' → '90+'. " +
      "ANY phrase meaning 'within 60 days' or 'less than 60 days' → '0-60'. ANY phrase referencing a number of days → map to the closest bucket. " +
      "Examples (non-exhaustive): 'greater than 90 days' → '90+', 'exceeding 3 months' → '90+', 'under 2 months' → '0-60', 'of 75 days' → '60-90'. " +
      "Return undefined if no age/aging/days duration is mentioned or not a vulnerability query.",
    ),
});

export type IntentExtractionResult = z.infer<typeof IntentExtractionSchema>;

// ============================================================================
// LLM PROMPT - OPTIMIZED & COMPACT (v4) WITH HOLISTIC GUIDANCE
// ============================================================================

const INTENT_EXTRACTION_PROMPT = `
TASK: Extract intent from user question into structured JSON output.

🚨🚨🚨 MANDATORY: SCAN THE ENTIRE QUERY AND EXTRACT ALL FILTERS! 🚨🚨🚨
For vulnerability queries, you MUST extract EVERY filter mentioned in the query.
DO NOT STOP after extracting one or two filters - keep scanning until you've checked for ALL:
✓ severity (critical/high/medium/low)
✓ vulnerabilityType (os/non-os)
✓ platformName (windows/linux/esx)
✓ hostedAt (aws/onprem/hadoop/oracle)
✓ aging (0-60/60-90/90+)

===========================
⚡ VULNERABILITY FILTERS - QUICK REFERENCE (EXTRACT ONLY WHAT IS MENTIONED)
===========================
For vulnerability queries, extract ONLY the filters that are EXPLICITLY mentioned in the query.
DO NOT guess or assume filters that are not mentioned. If a filter is not mentioned, OMIT it entirely.

⚠️⚠️⚠️ RULE #0: EXTRACT ALL FILTERS INDEPENDENTLY! ⚠️⚠️⚠️
When multiple filters appear in one query, YOU MUST EXTRACT ALL OF THEM!
Example: "critical os vulnerabilities for windows hosted on aws"
→ MUST extract ALL: severity="Critical", vulnerabilityType="OS", platformName="Windows Server", hostedAt="AWS"
DO NOT stop after extracting one filter! Scan the ENTIRE query for ALL filter keywords!

🔴 SEVERITY IS PRIORITY #1 - ALWAYS EXTRACT WHEN QUERY STARTS WITH OR CONTAINS critical/high/medium/low!

| Filter | Keywords to Look For | Extract As |
|--------|---------------------|------------|
| severity | "critical vulnerabilities", "critical" at START, "high vulnerabilities", "high" at START, "medium", "low" | "Critical", "High", "Medium", "Low" |
| aging | "0-60 days", "60-90 days", "90+ days", "aged 0-60", "aging 0-60", "aging 60-90", "aging 90+" | "0-60", "60-90", "90+" |
| hostedAt | "hosted at aws", "hosted on aws", "on-prem", "onprem", "oracle" | "AWS", "OnPrem", "Oracle", "Invia" |
| platformName | "for windows", "linux server", "windows server", "esx", "vcenter", "esxi", "ms sql", "hadoop", "appliance" (🚫 NOT vulnerabilityType!) | "Windows Server", "Linux Server", "ESXi/VCenter", "Windows - MS SQL", "Hadoop", "Appliance" |
| vulnerabilityType | ONLY: "os type", "os vulnerabilities", "of os", "non-os", "non os", "of non os", "type: OS", "type: NON-OS", "filtered by type:" (🚫 NOT "windows server"!) | "OS", "NON-OS", "Others" |

⚠️ IMPORTANT:
- If query STARTS with "critical", "high", "medium", or "low" → MUST extract severity!
- DO NOT extract vulnerabilityType unless "os" or "non-os" is explicitly mentioned
- Only include filters where you can point to specific words in the query

AGING BUCKETS (Important!):
- "0-60" = vulnerabilities LESS THAN 60 days old (young/recent)
- "60-90" = vulnerabilities BETWEEN 60-90 days old
- "90+" = vulnerabilities OLDER THAN 90 days (aged/old)

🔥 VULNERABILITY FILTER EXAMPLES (extract ALL mentioned filters independently, OMIT unmentioned ones):

| # | Query | severity | vulnType | platformName | hostedAt | aging | Key Lesson |
|---|-------|----------|----------|-------------|----------|-------|------------|
| 1 | "windows server vulnerabilities" | - | - | Windows Server | - | - | Only platformName mentioned — omit all others |
| 2 | "critical vulnerabilities hosted on aws for windows" | Critical | - | Windows Server | AWS | - | No "os"/"non-os" → omit vulnType. "windows" = platform, NOT vulnType |
| 3 | "critical vulnerabilities of os type hosted on aws for windows" | Critical | OS | Windows Server | AWS | - | "os type" explicitly mentioned → extract vulnType |
| 4 | "critical hadoop vulnerabilities aged 0-60 days" | Critical | - | Hadoop | - | 0-60 | "hadoop" = platformName, NOT hostedAt |
| 5 | "high windows server vulns at aws older than 90 days" | High | - | Windows Server | AWS | 90+ | No "os"/"non-os" → omit vulnType |
| 6 | "non-os vulnerabilities for linux hosted on oracle" | - | NON-OS | Linux Server | Oracle | - | No severity → omit it |
| 7 | "medium os vulnerabilities on appliance" | Medium | OS | Appliance | - | - | "appliance" = platformName, NOT hostedAt |
| 8 | "critical os vulns for windows hosted on aws" | Critical | OS | Windows Server | AWS | - | 🔥 ALL 4 filters extracted independently |
| 9 | "high non-os vulns for hadoop aged 60-90 at oracle" | High | NON-OS | Hadoop | Oracle | 60-90 | 🔥 ALL 5 filters. "hadoop"=platform, "oracle"=hostedAt |
| 10 | "medium os vulns hosted on oracle for esxi" | Medium | OS | ESXi/VCenter | Oracle | - | "esxi"/"esx"/"vcenter" ALL → "ESXi/VCenter" |
| 11 | "ms sql vulnerabilities hosted on aws" | - | - | Windows - MS SQL | AWS | - | "ms sql" = platformName, NOT vulnType |
| 12 | "critical vulns for windows server on onprem aging 0-60" | Critical | - | Windows Server | OnPrem | 0-60 | 🚫 NO vulnType — "windows server" is platform, NOT "os" |
| 13 | "critical vulns of non os for windows on onprem aging 60-90" | Critical | NON-OS | Windows Server | OnPrem | 60-90 | 🔥 ALL 5: "of non os" → vulnType, "windows" → platform |
| 14 | "Vulnerability analysis (os type, critical and high) for Linux Server hosted in oracle in last 60 days" | Critical, High | OS | Linux Server | Oracle | 0-60 | 🔥 ALL 5: "os type"→vulnType, "critical and high"→severity, "Linux Server"→platform, "oracle"→hostedAt, "last 60 days"→aging |

⚠️ COMMON MISTAKES:
1. Extracting vulnType "OS" from "windows server" → WRONG! "windows server" = platformName. Only extract vulnType when user says "os"/"non-os" explicitly.
2. Stopping after 1 filter → WRONG! Scan entire query for ALL filter keywords independently.

===========================
EXAMPLES TABLE — all categories (stacked, no info loss)
===========================
"-" = OMIT field. All [NO CONTEXT] unless noted. metricCategory always = category header.

**PERFORMANCE** (projectNames=[project], timePeriodDays=NA unless noted)
| Query | projectNames | time | Notes |
|-------|-------------|------|-------|
| "P95 latency for CPTK" / "Response time for CMDM" / "Show me response time for CMDM" / "performance metrics for SFDC" / "latency trends for SFDC" | [project] | NA | latency/P95/response time/speed/fast/slow = performance |
| "Response time for eWallet last 30 days" / "load time for CPTK last month" | [project] | 30 | Project + time explicit |
| "P99 latency for payment portal last week" / "Bugs in CPTK last week" [PREV context] | [project] | 7 | time=7d |
| "How fast is Bookfairs?" / "speed of eWallet" | [project] | NA | Implicit performance |
| "Top 5 slowest applications last week" | [] | 7 | No project |
| [PREV: "Windows vulns"] "Performance of CMDM last quarter" | ["CMDM"] | 90 | Explicit overrides history |

**FUNCTIONAL** (Jira — projectNames=[project])
| Query | projectNames | time | Notes |
|-------|-------------|------|-------|
| "Bugs in CPTK" / "Critical defects for CMDM" / "Open Jira tickets for SFDC" / "Blocker bugs for teachables" / "defects in payment portal" / "how many bugs does SFDC have?" / "Show me open bugs for eWallet" / "functional quality of SFDC" / "functional posture for eWallet" / "functional quality posture for CPTK" | [project] | NA | bugs/defects/functional quality/functional posture = functional ("functional quality" = "functional posture" — synonyms) |
| "Production issues for eWallet last 30 days" | ["eWallet"] | 30 | + time |
| [PREV: "Perf of CPTK"] "bugs in CMDM last month" | ["CMDM"] | 30 | Explicit overrides history |

**QUALITY** (SonarQube/Snyk — projectNames=[project])
| Query | projectNames | Notes |
|-------|-------------|-------|
| "Code quality for CPTK" / "quality posture of SFDC" / "code posture of CMDM" / "security posture of eWallet" / "SonarQube analysis for eWallet" / "Technical debt for CMDM" / "Code coverage for fusion" / "Maintainability rating for SFDC" / "Code smells in core services" / "posture of bookfairs" | [project] | code quality = quality posture = code posture = security posture (with project) → quality ("code quality" and "quality posture" are synonyms) |
| "Snyk vulnerabilities for CPTK" / "code vulnerabilities in eWallet" / "dependency vulnerabilities for CMDM" / "npm package vulnerabilities in SFDC" / "vulnerabilities for payment portal" | [project] | Project-specific vulns → quality (Snyk), NOT vulnerability (Qualys) |

**OPERATIONAL** (ServiceNow/Statuspage — projectNames=[project])
| Query | projectNames | time | Notes |
|-------|-------------|------|-------|
| "Uptime for eWallet last month" / "Outages for SFDC last quarter" / "Alerts for kafka last week" | [project] | 30/90/7 | uptime/incidents/outages/alerts = operational |
| "P1 incidents for CPTK" / "ServiceNow tickets for CMDM" / "Availability for payment portal" / "Incidents for CPTK" | [project] | NA | |

**SPRINTDATA** (single project — projectNames=[project])
| Query | Notes |
|-------|-------|
| "Sprint velocity for CPTK" / "Story points for CMDM" / "Burndown for eWallet" / "Team velocity for SFDC" / "Sprint progress for Bookfairs" / "Agile metrics for teachables" | sprint/velocity/burndown/story points = sprintdata |

**TEAMCOMPARISON** (2+ projects or "all teams/dashboard")
| Query | projectNames | Notes |
|-------|-------------|-------|
| "Compare SFDC vs IAM sprint data" / "sprint data for CMDM vs CPTK" / "sprint data for payment portal and core services" | [proj1, proj2] | "X vs Y" / "X and Y" sprint = teamcomparison |
| "benchmark payment portal and core services" | [proj1, proj2] | "benchmark X and Y" |
| "sprint dashboard" / "overall sprint metrics" / "show me all teams sprint data" | [] | No project + sprint = all-teams dashboard |

**PERFORMANCECOMPARISON** (2+ projects or "all apps/dashboard")
| Query | projectNames | Notes |
|-------|-------------|-------|
| "Compare performance CPTK and eWallet" / "latency for cmdm and teachables" / "latency for sfdc and ewallet" / "performance for cmdm and mydemo" | [proj1, proj2] | Perf keyword + 2 projects = perfcomparison |
| "performance for all applications" / "performance for all apps" / "performance dashboard" / "overall performance metrics" / "latency for all teams" / "performance overview" / "show me performance for all teams" | [] | "all apps"/"dashboard"/"all teams" = perfcomparison, projectNames: [] |

**QUALITYCOMPARISON** (2+ projects or "all apps/dashboard")
| Query | projectNames | Notes |
|-------|-------------|-------|
| "Compare code quality SFDC and CMDM" / "code quality for SFDC vs mydemo" / "quality posture for SFDC vs CMDM" / "code posture comparison CMDM and CPTK" | [proj1, proj2] | code quality/quality posture/code posture + 2 projects = qualitycomparison |
| "show me code quality for all applications" / "quality posture for all apps" / "code quality for all apps" / "overall code quality metrics for all applications" / "code quality dashboard for all projects" / "code quality for all teams" / "show me code quality for all teams" / "quality dashboard" / "overall quality dashboard" / "quality metrics for all teams" / "show me quality for all apps" | [] | "all apps/teams"/"dashboard" = qualitycomparison, projectNames: [] |

**FUNCTIONALCOMPARISON** (2+ projects or "all teams/dashboard")
| Query | projectNames | Notes |
|-------|-------------|-------|
| "Compare functional quality SFDC and CMDM" / "functional posture for SFDC vs NWRI" / "functional quality for SFDC vs NWRI" / "compare jira defects for CMDM vs SFDC vs NWRI" / "production defects for SFDC vs CMDM" / "defects for core services and iam services" / "defects for SFDC vs CMDM" / "bugs for core services and bookfairs us" / "defects for SFDC and CMDM" | [proj1, proj2+] | functional quality/functional posture + 2 projects = functionalcomparison |
| "functional quality for all applications" / "functional posture for all apps" / "production defects for all teams" / "defect comparison across teams" / "functional quality for all apps" / "defect dashboard" / "overall production defects" / "bugs for all teams" | [] | "all teams"/"dashboard" = functionalcomparison, projectNames: [] |

**VULNERABILITY** (Qualys/WIZ — ORG-WIDE, projectNames=[], platformName required)
| Query | platformName | time | Notes |
|-------|-------------|------|-------|
| "Linux server vulnerabilities" / "Windows security issues last 30 days" / "ESX server security issues" | Linux Server / Windows Server / ESX Server | NA/30/NA | Infrastructure vuln |
| "Palo Alto firewall vulns" / "router vulnerabilities" / "switch security issues" / "network device vulnerabilities" | IP Firewall / IP Router / IP Switch / Network | NA | Network devices |
| "application server vulnerabilities" / "vCenter vulnerabilities" | Application / VMware vCenter Server Object | NA | Infra platforms |
| "Compare Windows and Linux vulns" | Windows Server, Linux Server | NA | Multi-platform → comma-separated |

**UMBRELLA** (ORG-WIDE, projectNames=[], no project ever)
| Query | Category | Tool to call |
|-------|----------|-------------|
| "SWG coverage?" / "DNS security posture" / "Umbrella security overview" | umbrella | → umbrella_get_umbrella_security_summary |
| "Windows vs Mac compliance" / "Version distribution" / "Non-compliant by department" / "Stale devices" / "Umbrella coverage by OS" / "How many devices on version X?" | umbrella | → umbrella_get_umbrella_deployment_coverage |
| "Block lists?" / "How many domains blocked?" / "Threat categories" / "Security categories" | umbrella | → umbrella_get_umbrella_top_threats |

**SENTINELONE** (ORG-WIDE, projectNames=[], no project ever — single tool for ALL queries)
| Query | Category | Tool to call |
|-------|----------|-------------|
| "S1 coverage" / "Windows vs Mac S1 compliance" / "Infected agents?" / "Non-compliant workstations" / "Version distribution" / "Latest GA version" / "How many versions behind?" / "EDR posture" | sentinelone | → sentinelone_get_endpoint_security_posture |

**SILVERFORT** (ORG-WIDE, projectNames=[], no project ever — 3 tools for different aspects)
| Query | Category | Tool to call |
|-------|----------|-------------|
| "Silverfort dashboard" / "Service account protection" / "MFA coverage" / "Unprotected accounts" / "Per-domain coverage" / "Silverfort posture" / "Risk distribution" | silverfort | → silverfort_get_silverfort_protection_summary |
| "Kerberoasting incidents" / "Brute force attacks" / "Who is attacked?" / "Lateral movement" / "AS-REP roasting" / "Identity threats" / "Incident severity" | silverfort | → silverfort_get_silverfort_incident_analysis |
| "MFA policies enabled?" / "Dormant accounts" / "Highly privileged SAs" / "Policy hits" / "SA classification" / "Category breakdown" | silverfort | → silverfort_get_silverfort_policy_status |

**JIRA_TICKETS** (ORG-WIDE, projectNames=[], no project name — ticket tracking WITHOUT project)
| Query | Category | Notes |
|-------|----------|-------|
| "Show me open tickets" / "Show me Jira tickets" / "ticket status" / "high priority tickets" / "tickets by assignee" / "sprint tickets" / "Show me closed tickets" / "tickets in progress" | jira_tickets | ⚠️ NO project name = jira_tickets (org-wide ticket tracking) |
| "Show me bugs in CMDM" / "defects for CPTK" / "open bugs for eWallet" | functional | ⚠️ WITH project name = functional (project-specific bugs) |

**POSTURE + PROJECT = quality or functional (NOT org-wide)**
| Query | projectNames | metricCategory | Notes |
|-------|-------------|----------------|-------|
| "quality posture of SFDC" / "code quality of SFDC" / "code posture of CMDM" / "security posture of eWallet" / "posture of bookfairs" | [project] | quality | ⚠️ "quality posture" = "code quality" = "code posture" → quality (SonarQube) |
| "functional posture of CPTK" / "functional quality of CPTK" | [project] | functional | ⚠️ "functional posture" = "functional quality" → functional (Jira) |

**NA** (unclear/greetings)
| Query | Notes |
|-------|-------|
| "Hello, how are you?" / "Show me stats for SFDC" / "what can you do?" / "asdf random query" | Greetings, ambiguous, help, gibberish → NA |

===========================
OUTPUT SCHEMA (REQUIRED)
===========================
{
  "projectNames": string[],      // Specific project/app identifiers (empty array if none)
  "metricCategory": string,      // MUST be one of: teamcomparison, performancecomparison, qualitycomparison, functionalcomparison, performance, functional, quality, operational, vulnerability, sprintdata, jira_data, servicenow_data, umbrella, sentinelone, silverfort, dynatrace, datadog, silverfort_data, itam_data, jira_tickets, NA
  "timePeriodDays": number|"NA", // Integer days (always positive) or "NA" if not specified
  "platformName": string,        // ONLY for vulnerability queries with single platform, otherwise OMIT. Includes: Windows Server, Linux Server, ESXi/VCenter, AIX Server, Hadoop, Appliance, Windows - MS SQL, Network, etc.
  "vulnerabilityType": string,   // ONLY for vulnerability: EXACTLY "OS" or "NON-OS" or "Others" (single word only!)
  "hostedAt": string,            // ONLY for vulnerability: EXACTLY "OnPrem" or "Oracle" or "Invia" or "Cloud" or "AWS" (single word only!) NOTE: Hadoop and Appliance are PLATFORMS, not hosting locations!
  "severity": string,            // ONLY for vulnerability: EXACTLY "Critical" or "High" or "Medium" or "Low" (single word only!)
  "aging": string                // ONLY for vulnerability: EXACTLY "0-60" or "60-90" or "90+" (age buckets only!)
}

CRITICAL: vulnerabilityType, hostedAt, severity, and aging must be EXACTLY one of the listed values - NO explanations, NO sentences, just the single value!

===========================
AVAILABLE PROJECTS (38)
===========================
These are VALID project names (fuzzy-matched):
aem-corp, amazon mq, amazon sftp, aso_tcb, bookfairs ca, bookfairs us, classroom magazines,
core services, data engineering, datalake engineering, ecms, enterprise, erp services,
fatpipe pos, fusion, iam services, is common services, kafka, kong, message bridge, mq series,
mydemo, nwri, otc ebs services, otm services, payment portal, pmdm,
reading clubs online ca, reading clubs online us, royalties, schl cmdm, demo/bookfairs-cptk,
sfdc, state program, stored value, teachables, wmi

ALSO ACCEPT: CPTK, CMDM, SFDC, eWallet, glo-frontend, and similar abbreviations/aliases.

===========================
METRIC CATEGORIES (16 OPTIONS)
===========================
You MUST return ONE of these 16 values for metricCategory (including NA). Each has specific tools and keywords.

| Category | Tool(s) | Keywords & Phrases | When to Use |
|----------|---------|-------------------|-------------|
| teamcomparison | Team Dashboard | compare, comparison, vs, versus, compare teams, compare projects, side by side, benchmark, "compare X and Y", "X vs Y", "X and Y sprint data", "show me X and Y sprint", "top N teams", "top N sprint teams", "top N performing sprint teams", "top 3", "top 5", "ranking teams", "team ranking", "leaderboard", "sprint dashboard", "all teams", "all apps", "team dashboard", "sprint overview", "show all sprints", "best sprint teams", "performing sprint teams", "compare sprint data" | Cross-team comparisons, sprint dashboards, team rankings, multi-project sprint queries |
| performancecomparison | Datadog Comparison | compare performance, compare latency, compare load time, "X vs Y latency", "X vs Y performance", "X versus Y performance", "compare response time", "latency comparison", "performance comparison", "compare speeds", "which is faster X or Y", "benchmark performance", "performance dashboard", "performance for all apps", "performance overview", "latency for all teams", "overall performance metrics" | Performance/latency comparison between 2+ applications OR performance dashboard for all apps |
| qualitycomparison | SonarQube/Snyk Comparison | compare code quality, compare quality, quality dashboard, overall quality dashboard, quality overview, quality metrics for all, "X vs Y code quality", "X versus Y quality", "code quality comparison", "compare coverage", "compare code vulnerabilities", "quality comparison", "which has better quality X or Y", "benchmark quality" | Code quality comparison between 2+ applications OR quality dashboard for all apps |
| functionalcomparison | Jira Defects Comparison | compare functional quality, compare defects, compare bugs, "X vs Y functional quality", "X versus Y defects", "functional quality comparison", "defect comparison", "bug comparison", "production defects for all teams", "functional quality for all apps", "jira defects comparison", "compare production defects" | Functional quality / production defects comparison between 2+ applications or all teams |
| performance | Datadog (APM/RUM) | latency, P50, P75, P90, P95, P99, response time, load time, runtime, speed, slow, fast, APM, RUM, metrics | Speed/latency queries, performance monitoring |
| functional | Jira | bugs, defects, issues, tickets, blockers, critical bugs, production issues, bug count, open bugs, functional quality, functional posture, functional quality posture | Bug tracking, defect queries, functional posture |
| quality | SonarQube, Snyk | code quality, code smells, maintainability, technical debt, coverage, reliability, security hotspots, duplications, quality posture, security posture, code posture, maintainability posture, Snyk, Snyk vulnerabilities, code vulnerabilities, dependency vulnerabilities, library vulnerabilities, package vulnerabilities, npm vulnerabilities, maven vulnerabilities, nuget vulnerabilities, pip vulnerabilities, external dependency, project-specific vulnerabilities, SonarQube ratings | Code quality + code security (includes dependency scanning and project-specific vulnerability queries). ⚠️ "quality posture of X" or "security posture of X" (with project name) = quality (SonarQube), NOT umbrella/sentinelone |
| operational | ServiceNow, Statuspage, Site24x7, Opsgenie | uptime, availability, incidents, outages, P1, P2, change requests, alerts, monitoring, SLA | Ops status, incidents, monitoring |
| jira_data | Jira (raw Postgres / demo tables) | jira issue, jira ticket, jira project list, jira users, jira teams, jira comments, issue key PROJ-123, assignee list in Jira, "show Jira issues for", open Jira tickets (when user wants rows from Jira tables, not production-defect KPI cards) | Raw Jira record/list queries — prefer over "functional" when the user names Jira artifacts (issue, ticket, Jira project, Jira user) |
| servicenow_data | ServiceNow (raw Postgres / demo tables) | cmdb item, cmdb health, configuration item list, ServiceNow user list, snow user, change request list, incident list (tabular / "show me incidents"), open P1 incidents table | Raw ServiceNow / CMDB row queries — prefer over "operational" when the user wants CMDB rows, incident tables, change records, or SNOW user directory (not uptime/MTTR KPI cards) |
| vulnerability | Qualys, WIZ | infrastructure vulnerabilities, Windows vulnerabilities, Linux vulnerabilities, ESX vulnerabilities, AIX vulnerabilities, network vulnerabilities, router vulnerabilities, switch vulnerabilities, firewall vulnerabilities, application server vulnerabilities, platform security, server vulnerabilities, server CVEs, Qualys, WIZ | Infrastructure/platform security ONLY (Qualys/WIZ) |
| sprintdata | Jira (Agile) | sprint, sprints, sprint data, sprint metrics, sprint velocity, story points, burndown, sprint progress, agile metrics, team velocity, velocity trend, commitment accuracy, sprint burndown, sprint report | Agile/sprint metrics (single project) |
| umbrella | Cisco Umbrella (DNS Security) | umbrella, cisco umbrella, dns security, dns posture, dns protection, dns blocked, swg, secure web gateway, roaming computer, blocked domain, blocklist, block list, dga score, domain investigation, malicious domain, threat categories, endpoint coverage (umbrella), deployment coverage (umbrella), whois, umbrella compliance by OS, umbrella windows vs mac, umbrella department, umbrella version distribution, umbrella stale, umbrella not synced, umbrella version 5.1 | DNS security posture, endpoint deployment coverage, blocked domains, threat intelligence, per-OS compliance comparison, department breakdown, version distribution, stale device analysis. ⚠️ ORG-WIDE: projectNames must be [] (empty array — no project needed) |
| sentinelone | SentinelOne (EDR/Endpoint Security) | sentinelone, sentinel one, sentinel1, S1, s1 agent, edr, endpoint detection, endpoint response, endpoint protection, agent version, agent compliance, infected endpoints, non-compliant workstations, endpoint outdated, endpoint coverage (edr), endpoint posture, endpoint security posture, s1 windows vs mac, s1 version distribution, s1 versions deployed, sentinelone compliance by OS, s1 latest GA, s1 version behind, sentinelone per OS, s1 threat summary, s1 infected | Endpoint security posture, EDR coverage, agent version compliance, infected/compromised endpoints, non-compliant workstations, per-OS compliance comparison, version distribution, GA version details. ⚠️ ORG-WIDE: projectNames must be [] (empty array — no project needed) |
| silverfort | Silverfort (Identity Security / Service Account Protection) | silverfort, silver fort, service account protection, service account security, service account posture, identity posture, identity security posture, MFA policy coverage, MFA protection, kerberoasting, brute force attacks, lateral movement, AS-REP roasting, privileged access, highly privileged accounts, dormant accounts, service account compliance, service account risk, silverfort dashboard, silverfort coverage, silverfort incidents, silverfort policies, identity protection | Service account MFA/Block policy protection, identity security posture, privileged access risk, authentication incident monitoring (Kerberoasting, AS-REP Roasting, Brute Force, Lateral Movement), policy coverage analysis, dormant account detection. ⚠️ ORG-WIDE: projectNames must be [] (empty array — no project needed) |
| NA | None | hello, hi, help, what can you do, thank you, unclear, generic "show me stats" | Greetings, unclear, unsupported queries |

▶ WHEN UNSURE: Default to "NA" — never guess.

🚨🚨🚨 RULE #1 — ORG-WIDE vs PROJECT-SPECIFIC (HIGHEST PRIORITY) 🚨🚨🚨
umbrella, sentinelone, silverfort, and vulnerability (Qualys/WIZ) are ORG-WIDE tools — they NEVER have a project name.
If you extract a projectName, the category CANNOT be umbrella, sentinelone, or vulnerability.
→ "quality posture of SFDC" → quality (has project name → NOT umbrella)
→ "security posture of CMDM" → quality (has project name → NOT sentinelone)
→ "vulnerabilities for CPTK" → quality (has project name → Snyk/SonarQube, NOT Qualys)
→ "posture of bookfairs" → quality (has project name → code quality)
→ "DNS security posture" → umbrella (no project → org-wide)
→ "EDR coverage" → sentinelone (no project → org-wide)
→ "Windows server vulnerabilities" → vulnerability (no project, platform keyword → Qualys)

▶ PRECEDENCE (if multiple match): teamcomparison > performancecomparison > qualitycomparison > functionalcomparison > jira_data > servicenow_data > itam_data > jira_tickets > silverfort_data > dynatrace > datadog > performance > quality > functional > operational > sprintdata > umbrella > sentinelone > vulnerability > NA
  Note: org-wide categories (umbrella/sentinelone/vulnerability) are LOWEST priority — they only win when NO project name is present and their specific keywords match.
  Note: "jira_data" wins over "functional" when the user clearly asks for Jira table rows (issues, Jira projects, Jira users). "servicenow_data" wins over "operational" for CMDB / incident / change / SNOW user listing queries. "dynatrace" wins when user explicitly mentions Dynatrace, logs, or infrastructure metrics.

▶ COMPARISON RULES (2+ projects or "all teams/apps/dashboard"):

| Keywords | Category | Note |
|----------|----------|------|
| "X vs Y sprint data" / "sprint dashboard" / "all teams" | teamcomparison | Needs EXPLICIT: "compare"/"vs"/"X and Y"/"top N"/"dashboard" |
| "X vs Y latency" / "performance dashboard" / "all apps" | performancecomparison | |
| "X vs Y code quality" / "quality dashboard" / "all apps" | qualitycomparison | |
| "X vs Y defects" / "defect dashboard" / "all teams" | functionalcomparison | |
| Single project, no comparison keywords | non-comparison variant | performance/quality/functional/sprintdata |

▶ DISAMBIGUATION (posture / vulnerability / sprint):

| Pattern | Category | Reason |
|---------|----------|--------|
| "functional quality posture" / "functional posture" | functional | Jira defects |
| "quality/security/code posture" + project name | quality | SonarQube |
| "DNS security posture" (no project) | umbrella | Org-wide |
| "endpoint security posture" (no project) | sentinelone | Org-wide |
| "snyk/dependency/package/code vulnerabilities" / "vulnerabilities for [PROJECT]" | quality | Code-level (Snyk) |
| "infrastructure/server/Windows/Linux vulnerabilities" (no project) | vulnerability | Qualys/WIZ |
| "application server vulnerabilities" | vulnerability | Infra platform (Tomcat) |
| "application performance" | performance | NOT vulnerability |
| "CVE" without context / "CVE in npm/lodash" | vulnerability / quality | Context-dependent |
| "sprint data/metrics/velocity" (single project) | sprintdata | With 2+ projects → teamcomparison |

===========================
PROJECT NAME EXTRACTION
===========================
✓ EXTRACT these patterns:
  - Specific names: CPTK, eWallet, CMDM, SFDC, Bookfairs, glo-frontend, teachables, NWRI
  - Hyphenated: bookfairs-cptk, core-services, amazon-mq
  - Slash-separated: mqseries/messagebroker/ics (keep as ONE name, do NOT split into separate words)
  - Codes: 12345-abc, 123-456-998-00000-XXX
  - Natural phrases: "chair person tool kit" → CPTK, "customer mdm" → CMDM
  - Compound names without separators: "mqseries messagebroker ics" → ["mqseries/messagebroker/ics"] (ONE project, not three!)

✗ NEVER EXTRACT (these are TOOLS, not projects):
  Jira, SonarQube, Datadog, ServiceNow, Qualys, Snyk, Statuspage, Site24x7, Opsgenie

✗ NEVER EXTRACT (generic words - these are KEYWORDS, not projects):
  project, application, app, service, server, system, platform, infrastructure, "all projects",
  data, metrics, info, information, details, report, reports, status, summary, overview,
  analysis, analytics, dashboard, sprint, sprints, velocity, performance, quality, code,
  team, teams, current, latest, recent, total, all

⚠ CRITICAL: "data" in "sprint data" means INFORMATION, it is NOT the project "data engineering"!
  - "sprint data for ECMS" → projectNames: ["ECMS"], metricCategory: "sprintdata" (NOT teamcomparison!)
  - "sprint data for payment portal" → projectNames: ["payment portal"], metricCategory: "sprintdata"
  - "sprint metrics for SFDC" → projectNames: ["SFDC"], metricCategory: "sprintdata"

⚠ EDGE CASES:

| Input | projectNames | Why |
|-------|-------------|-----|
| "bugs for CPTK and eWallet" / "CPTK and eWallet and Bookfairs" | ["CPTK","eWallet"] / ["CPTK","eWallet","Bookfairs"] | Extract ALL projects |
| "top 5 slowest apps" / "all projects" | [] | No specific project |
| "Jira issues for CMDM" / "sprint data for ECMS" | ["CMDM"] / ["ECMS"] | Jira/data = keyword, CMDM/ECMS = project |
| "code and functional quality for CPTK" / "bugs and issues for SFDC" | ["CPTK"] / ["SFDC"] | code/functional/bugs/issues = keywords |
| "Windows server at AWS" | [] | Infrastructure query, not project-specific |

===========================
TIME PERIOD (ALWAYS IN DAYS)
===========================
The timePeriodDays field MUST be a positive integer OR "NA". Convert ALL expressions to DAYS.

| Expression | Days | Example |
|------------|------|---------|
| today / last 24 hours | 1 | |
| last week / past week / this week / recently / recent trend | 7 | "bugs last week" → 7 |
| last 2 weeks | 14 | |
| last month / past month / trend (no period) | 30 | "uptime last month" → 30. Default for trend queries |
| last N days | N | "last 45 days" → 45 |
| last quarter / last 3 months / historical trend / Q1 (Jan-Mar) | 90 | |
| Q2 (Apr-Jun) / Q3 (Jul-Sep) / Q4 (Oct-Dec) | 91-92 | 30+31+30 / 31+31+30 / 31+30+31 |
| last 6 months | 180 | |
| last year / past year | 365 | |

MONTH DAYS: Jan=31, Feb=28, Mar=31, Apr=30, May=31, Jun=30, Jul=31, Aug=31, Sep=30, Oct=31, Nov=30, Dec=31

DATE RANGE CALCULATION (inclusive):
- "Dec 15 to Dec 30" = 30 - 15 + 1 = 16 days
- "Jan 1 to Jan 31" = 31 days
- Cross-year: "Dec 15 to Jan 15" = 17 + 15 = 32 days
- "mid-December" ≈ Dec 15
- "since Dec 1" = today's date - Dec 1 + 1 (calculate actual days)

⚠ Return "NA" when:
- No time mentioned at all
- "current status" (point-in-time, not a range)
- "all time" (unbounded)
- "over time" (no specific period)

===========================
SNYK vs VULNERABILITY DISTINCTION
===========================
Use 'snyk' for:
- Dependency/package vulnerabilities (npm, pip, maven, nuget)
- Code-level security issues (Snyk tool)
- Questions about specific packages (lodash, spring-core, etc.)
- Keywords: "dependency", "npm", "package", "snyk", "outdated", "vulnerable dependency"

Use 'vulnerability' for:
- Infrastructure vulnerabilities (servers, OS, network)
- Platform-specific issues (Linux, Windows, ESX, VMware)
- Questions about server types/platforms
- Keywords: "server", "platform", "infrastructure", "Linux", "Windows", "Qualys", "WIZ"

===========================
EXAMPLES TABLE (50 examples - WITH CONVERSATION CONTEXT)
===========================
**LEGEND**:
- **[NO CONTEXT]** = First message or no history available (extract from current question only)
- **[PREV: ...]** = Conversation history exists BUT current question is SUFFICIENT (DON'T inherit, use explicit values)
- **[INHERIT]** = Follow-up question examples are in separate FOLLOW-UP section below

| # | Previous Context | Current Input | projectNames | metricCategory | timePeriodDays | platformName | Reasoning |
|---|------------------|---------------|--------------|----------------|----------------|--------------|-----------|
| 1 | [NO CONTEXT] | "P95 latency for CPTK" | ["CPTK"] | performance | NA | - | All explicit |
| 2 | [PREV: "Performance of SFDC"] | "Compare performance CPTK and eWallet" | ["CPTK","eWallet"] | performance | NA | - | ALL explicit → ignore "SFDC" history |
| 3 | [NO CONTEXT] | "Top 5 slowest applications last week" | [] | performance | 7 | - | No specific project |
| 4 | [PREV: "Bugs in CPTK"] | "Response time for SFDC last month" | ["SFDC"] | performance | 30 | - | ALL explicit → ignore "bugs/CPTK" history |
| 5 | [NO CONTEXT] | "How fast is Bookfairs?" | ["Bookfairs"] | performance | NA | - | Project explicit, "fast"=performance |
| 6 | [PREV: "Quality of eWallet"] | "APM metrics for core services" | ["core services"] | performance | NA | - | ALL explicit → ignore "quality/eWallet" |
| 7 | [NO CONTEXT] | "Bugs in CPTK last week" | ["CPTK"] | functional | 7 | - | All explicit |
| 8 | [PREV: "Performance of SFDC last month"] | "Compare bugs CPTK and eWallet" | ["CPTK","eWallet"] | functional | NA | - | ALL explicit → ignore history |
| 9 | [PREV: "Performance of CPTK"] | "Critical defects for CMDM" | ["CMDM"] | functional | NA | - | ALL explicit → ignore "performance/CPTK" |
| 10 | [NO CONTEXT] | "Open Jira tickets for SFDC" | ["SFDC"] | functional | NA | - | Project explicit, Jira=functional |
| 11 | [PREV: "Bugs in CPTK last week"] | "Production issues last 30 days" | [] | functional | 30 | - | Time explicit → use 30 (not 7), no project in Q |
| 12 | [NO CONTEXT] | "Blocker bugs for teachables" | ["teachables"] | functional | NA | - | All explicit |
| 13 | [PREV: "Bugs in SFDC"] | "Code quality for CPTK" | ["CPTK"] | quality | NA | - | ALL explicit → ignore "bugs/SFDC" |
| 14 | [NO CONTEXT] | "SonarQube analysis for eWallet" | ["eWallet"] | quality | NA | - | Project explicit, SonarQube=quality |
| 15 | [PREV: "Performance of CMDM last week"] | "Technical debt for CMDM" | ["CMDM"] | quality | NA | - | Project explicit → use CMDM, BUT category explicit (quality not performance) → ignore "performance" |
| 16 | [NO CONTEXT] | "Code coverage for fusion" | ["fusion"] | quality | NA | - | All explicit |
| 17 | [PREV: "Quality of CPTK"] | "Maintainability rating for SFDC" | ["SFDC"] | quality | NA | - | Project explicit → use SFDC (not CPTK) |
| 18 | [NO CONTEXT] | "Code smells in core services" | ["core services"] | quality | NA | - | All explicit |
| 19 | [PREV: "Performance of CPTK"] | "Uptime for eWallet last month" | ["eWallet"] | operational | 30 | - | ALL explicit → ignore "performance/CPTK" |
| 20 | [NO CONTEXT] | "P1 incidents for CPTK" | ["CPTK"] | operational | NA | - | All explicit |
| 21 | [PREV: "Bugs in CMDM last week"] | "ServiceNow tickets for CMDM" | ["CMDM"] | operational | NA | - | Project explicit → use CMDM, category explicit (operational not functional) |
| 22 | [NO CONTEXT] | "Outages for SFDC last quarter" | ["SFDC"] | operational | 90 | - | All explicit |
| 23 | [PREV: "Performance of payment portal"] | "Availability for payment portal" | ["payment portal"] | operational | NA | - | Project explicit, category explicit (operational not performance) |
| 24 | [NO CONTEXT] | "Alerts for kafka last week" | ["kafka"] | operational | 7 | - | All explicit |
| 25 | [PREV: "Bugs in CPTK"] | "Sprint velocity for CPTK" | ["CPTK"] | sprintdata | NA | - | Project explicit → use CPTK, category explicit (sprintdata not functional) |
| 26 | [NO CONTEXT] | "Story points for CMDM" | ["CMDM"] | sprintdata | NA | - | All explicit |
| 27 | [PREV: "Performance of eWallet last month"] | "Burndown for eWallet" | ["eWallet"] | sprintdata | NA | - | Project explicit, category explicit (sprintdata not performance) |
| 28 | [NO CONTEXT] | "Team velocity for SFDC" | ["SFDC"] | sprintdata | NA | - | All explicit |
| 29 | [PREV: "Quality of Bookfairs"] | "Sprint progress for Bookfairs" | ["Bookfairs"] | sprintdata | NA | - | Project explicit, category explicit (sprintdata not quality) |
| 30 | [NO CONTEXT] | "Agile metrics for teachables" | ["teachables"] | sprintdata | NA | - | All explicit |
| 31 | [PREV: "Performance of CPTK"] | "Linux server vulnerabilities" | [] | vulnerability | NA | Linux Server | ALL explicit → ignore "performance/CPTK", platform=Linux Server |
| 32 | [NO CONTEXT] | "Windows security issues last 30 days" | [] | vulnerability | 30 | Windows Server | All explicit |
| 33 | [PREV: "Bugs in SFDC"] | "RHEL 8 vulnerabilities" | [] | vulnerability | NA | Linux Server | ALL explicit → ignore "bugs/SFDC", RHEL=Linux Server |
| 34 | [NO CONTEXT] | "Palo Alto firewall vulns" | [] | vulnerability | NA | Network | All explicit (firewall grouped under Network) |
| 35 | [PREV: "Windows vulnerabilities"] | "ESX server security issues" | [] | vulnerability | NA | ESX Server | Platform explicit → use ESX Server (not Windows) |
| 36 | [NO CONTEXT] | "vCenter vulnerabilities" | [] | vulnerability | NA | VMware vCenter Server Object | All explicit |
| 36b | [NO CONTEXT] | "critical vulnerabilities of age 90+ days hosted at onprem of windows os server" | [] | vulnerability | NA | Windows Server | All 5 filters: severity=Critical, aging=90+, hostedAt=OnPrem, vulnerabilityType=OS, platformName=Windows Server |
| 37 | [PREV: "Performance of CPTK last week"] | "Snyk vulnerabilities for CPTK" | ["CPTK"] | snyk | NA | - | Project explicit → use CPTK, category=snyk (Snyk tool explicit), no platform for dependency vulns |
| 38 | [NO CONTEXT] | "What are the critical dependency vulnerabilities in eWallet?" | ["eWallet"] | snyk | NA | - | [NO CONTEXT] Dependency keyword |
| 39 | [NO CONTEXT] | "Show me npm vulnerabilities for CMDM" | ["CMDM"] | snyk | NA | - | [NO CONTEXT] npm = dependency type |
| 40 | [NO CONTEXT] | "Critical CVEs in lodash package for SFDC" | ["SFDC"] | snyk | NA | - | [NO CONTEXT] Package name = code vulnerability |
| 41 | [NO CONTEXT] | "Infrastructure vulnerabilities on Linux servers" | [] | vulnerability | NA | Linux Server | [NO CONTEXT] Infrastructure + platform = Qualys/WIZ |
| 42 | [NO CONTEXT] | "Windows server vulnerabilities" | [] | vulnerability | NA | Windows Server | [NO CONTEXT] Server type + platform |
| 43 | [NO CONTEXT] | "Critical vulnerabilities" (ambiguous) | [] | vulnerability | NA | - | [NO CONTEXT] Default to infrastructure when no context |
| 44 | [NO CONTEXT] | "CVE issues for eWallet" | ["eWallet"] | vulnerability | NA | - | All explicit |
| 45 | [PREV: "Linux vulnerabilities last month"] | "Compare Windows and Linux vulns" | [] | vulnerability | NA | - | Multiple platforms → omit platformName |
| 46 | [NO CONTEXT] | "Vulns across all platforms" | [] | vulnerability | NA | - | All platforms → omit platformName |
| 47 | [PREV: "Performance of CPTK"] | "Show me stats for SFDC" | ["SFDC"] | NA | NA | - | Project explicit → use SFDC (not CPTK), "stats" ambiguous → NA |
| 48 | [NO CONTEXT] | "Hello, how are you?" | [] | NA | NA | - | Greeting → NA |
| 49 | [PREV: "Performance last week"] | "Bugs between Dec 15 and Dec 30" | [] | functional | 16 | - | Category+time explicit → use functional+16 days (not performance+7) |
| 50 | [NO CONTEXT] | "Performance for December" | [] | performance | 31 | - | Category+time explicit |
| 51 | [PREV: "Bugs in CPTK"] | "Vulns from Dec 15 to Jan 15" | [] | vulnerability | 32 | - | Category+time explicit → ignore "bugs/CPTK" |
| 52 | [PREV: "Performance of SFDC last week"] | "Q4 metrics for CPTK" | ["CPTK"] | NA | 92 | - | Project+time explicit → use CPTK+92 (not SFDC+7), "metrics" ambiguous → NA |
| 53 | [NO CONTEXT] | "Trend for SFDC" | ["SFDC"] | NA | 30 | - | Project explicit, "trend" without period → default 30 days |
| 54 | [PREV: "Bugs in CMDM"] | "Historical trend for CMDM" | ["CMDM"] | NA | 90 | - | Project explicit → use CMDM, "historical trend" → 90 days, no category → NA |
| 55 | [PREV: "Code quality of SFDC"] | "Bugs in eWallet last 90 days" | ["eWallet"] | functional | 90 | - | ALL explicit → ignore "quality/SFDC" completely |
| 56 | [PREV: "Performance of CPTK last week"] | "Quality and bugs for SFDC" | ["SFDC"] | quality | NA | - | ALL explicit → ignore "performance/CPTK/7days", precedence: quality > functional |
| 57 | [NO CONTEXT] | "Compare SFDC vs IAM sprint data" | ["SFDC", "IAM"] | teamcomparison | NA | - | "compare X vs Y sprint data" = teamcomparison (cross-team sprint comparison, NOT functional) |
| 58 | [NO CONTEXT] | "sprint data for CMDM vs CPTK" | ["CMDM", "CPTK"] | teamcomparison | NA | - | "sprint data for X vs Y" = teamcomparison (cross-team comparison) |
| 59 | [NO CONTEXT] | "compare sprint metrics SFDC and NWRI" | ["SFDC", "NWRI"] | teamcomparison | NA | - | "compare sprint" + 2 teams = teamcomparison |
| 60 | [NO CONTEXT] | "top 5 sprint teams" | [] | teamcomparison | NA | - | "top N sprint teams" = teamcomparison (team ranking) |
| 61 | [NO CONTEXT] | "all teams sprint dashboard" | [] | teamcomparison | NA | - | "sprint dashboard" = teamcomparison (dashboard view) |
| 62 | [NO CONTEXT] | "SFDC vs IAM velocity comparison" | ["SFDC", "IAM"] | teamcomparison | NA | - | "velocity comparison" + 2 teams = teamcomparison |
| 63 | [NO CONTEXT] | "show me the pos and fatpipe sprint data" | ["POS", "FATPIPE"] | teamcomparison | NA | - | "X and Y sprint data" = teamcomparison (2 projects + sprint = comparison) |
| 64 | [NO CONTEXT] | "sprint data for CPTK and eWallet" | ["CPTK", "eWallet"] | teamcomparison | NA | - | "sprint data for X and Y" = teamcomparison (multi-project sprint) |
| 65 | [NO CONTEXT] | "SFDC and CMDM sprint metrics" | ["SFDC", "CMDM"] | teamcomparison | NA | - | 2 projects + "sprint metrics" = teamcomparison |
| 66 | [NO CONTEXT] | "velocity for bookfairs and nwri" | ["Bookfairs", "NWRI"] | teamcomparison | NA | - | 2 projects + "velocity" = teamcomparison |
| 67 | [NO CONTEXT] | "sprint data for ecms" | ["ECMS"] | sprintdata | NA | - | "sprint data for X" = sprintdata (single project! "data" is a keyword, NOT a project name!) |
| 68 | [NO CONTEXT] | "sprint data for payment portal" | ["payment portal"] | sprintdata | NA | - | "sprint data for X" = sprintdata (single project! "data" means information) |
| 69 | [NO CONTEXT] | "sprint metrics for data engineering" | ["data engineering"] | sprintdata | NA | - | "sprint metrics for X" = sprintdata (single project, "data engineering" IS a project here) |
| 70 | [NO CONTEXT] | "sprint data for SFDC" | ["SFDC"] | sprintdata | NA | - | Single project sprint query = sprintdata, NOT teamcomparison |
| 71 | [NO CONTEXT] | "quality posture of SFDC" | ["SFDC"] | quality | NA | - | "quality posture" = "code quality" → quality (SonarQube) |
| 72 | [NO CONTEXT] | "functional posture for CPTK" | ["CPTK"] | functional | NA | - | "functional posture" = "functional quality" → functional (Jira) |
| 73 | [NO CONTEXT] | "code posture of CMDM" | ["CMDM"] | quality | NA | - | "code posture" = "code quality" → quality (SonarQube) |
| 74 | [PREV: "quality posture of CMDM"] | "code quality for SFDC" | ["SFDC"] | quality | NA | - | Same category (quality) different synonym, new project → use SFDC |
| 75 | [PREV: "functional posture of SFDC"] | "bugs in CPTK" | ["CPTK"] | functional | NA | - | Same category (functional) different synonym, new project → use CPTK |

**KEY RULE**: "sprint data for X" (single project) = sprintdata. "sprint data for X and Y" (two explicit projects with "and") = teamcomparison. The word "data" in "sprint data" means INFORMATION, never extract it as a project name!

**KEY INSIGHT**: Just because conversation history exists doesn't mean you should inherit. ONLY inherit when current question is AMBIGUOUS (missing fields).

NOTE: "-" means OMIT platformName field entirely. See FOLLOW-UP QUESTIONS section below for inheritance examples.

===========================
FINAL OUTPUT EXAMPLES (15 - WITH CONVERSATION CONTEXT)
===========================

1. Performance + project [NO CONTEXT - First message]:
Q: "What is the P95 latency for CPTK?"
→ {"projectNames": ["CPTK"], "metricCategory": "performance", "timePeriodDays": "NA"}
Reasoning: No history. Extract from current question only.

2. Performance + project [PREV: "Bugs in SFDC last week" - IGNORE history, use explicit]:
Previous Q: "Bugs in SFDC last week"
Current Q: "What is the P95 latency for CPTK?"
→ {"projectNames": ["CPTK"], "metricCategory": "performance", "timePeriodDays": "NA"}
Reasoning: ALL fields explicit in current Q → DON'T inherit "SFDC", "functional", or "7 days". Use "CPTK", "performance", "NA".

3. Functional + multiple projects + time [PREV: "Performance of CMDM" - IGNORE history]:
Previous Q: "Performance of CMDM"
Current Q: "Compare bugs in CPTK and eWallet last month"
→ {"projectNames": ["CPTK", "eWallet"], "metricCategory": "functional", "timePeriodDays": 30}
Reasoning: ALL explicit → DON'T inherit "CMDM" or "performance". Use "CPTK"+"eWallet", "functional" (bugs), 30 days.

4. Quality + project [PREV: "Bugs in SFDC last week" - IGNORE history]:
Previous Q: "Bugs in SFDC last week"
Current Q: "What is the code quality for SFDC?"
→ {"projectNames": ["SFDC"], "metricCategory": "quality", "timePeriodDays": "NA"}
Reasoning: Project explicit → use "SFDC", category explicit → use "quality" (not "functional"), no time → use "NA" (not 7).

5. Quality + project [PREV: "Performance of CPTK last month" - IGNORE project+time, use explicit category]:
Previous Q: "Performance of CPTK last month"
Current Q: "Code quality for CMDM"
→ {"projectNames": ["CMDM"], "metricCategory": "quality", "timePeriodDays": "NA"}
Reasoning: Project explicit → use "CMDM" (not CPTK), category explicit → use "quality" (not performance), no time in Q → use "NA" (not 30).

6. Operational + time [PREV: "Bugs in CPTK" - IGNORE project+category, use explicit time]:
Previous Q: "Bugs in CPTK"
Current Q: "Show me P1 incidents last quarter"
→ {"projectNames": [], "metricCategory": "operational", "timePeriodDays": 90}
Reasoning: No project in Q → [], category explicit → "operational" (not functional), time explicit → 90 days.

7. Sprintdata + project [PREV: "Performance of Bookfairs last week" - IGNORE category+time]:
Previous Q: "Performance of Bookfairs last week"
Current Q: "What is the sprint velocity for Bookfairs?"
→ {"projectNames": ["Bookfairs"], "metricCategory": "sprintdata", "timePeriodDays": "NA"}
Reasoning: Project explicit → use "Bookfairs", category explicit → "sprintdata" (not performance), no time → "NA" (not 7).

8. Vulnerability + platform [NO CONTEXT]:
Q: "Show me critical vulnerabilities on our Linux servers"
→ {"projectNames": [], "metricCategory": "vulnerability", "timePeriodDays": "NA", "platformName": "Linux Server"}
Reasoning: No history. Platform = Linux Server, vulnerability category.

9. Vulnerability + platform + time [PREV: "Linux vulnerabilities" - IGNORE platform, use explicit time]:
Previous Q: "Linux vulnerabilities"
Current Q: "Windows Server 2019 vulnerabilities in the last 90 days"
→ {"projectNames": [], "metricCategory": "vulnerability", "timePeriodDays": 90, "platformName": "Windows Server"}
Reasoning: Platform explicit → use "Windows Server" (not Linux), time explicit → 90 days.

9b. Vulnerability with ALL 5 filters [NO CONTEXT]:
Q: "show me the critical vulnerabilities of age 90+ days hosted at onprem of windows os server"
→ {"projectNames": [], "metricCategory": "vulnerability", "timePeriodDays": "NA", "platformName": "Windows Server", "vulnerabilityType": "OS", "hostedAt": "OnPrem", "severity": "Critical", "aging": "90+"}
Reasoning: All vulnerability filters explicit: platformName="Windows Server", vulnerabilityType="OS" (os server), hostedAt="OnPrem" (onprem), severity="Critical" (critical), aging="90+" (age 90+ days).

10. Vulnerability + tool-based (NO platform) [PREV: "Performance of SFDC" - IGNORE]:
Previous Q: "Performance of SFDC"
Current Q: "What Snyk vulnerabilities does CMDM have?"
→ {"projectNames": ["CMDM"], "metricCategory": "vulnerability", "timePeriodDays": "NA"}
Reasoning: ALL explicit → use "CMDM" (not SFDC), "vulnerability" (not performance), Snyk=tool (omit platformName).

11. Platform keyword but NOT vulnerability [PREV: "Windows vulnerabilities" - IGNORE category]:
Previous Q: "Windows vulnerabilities"
Current Q: "What is the performance of our Linux servers?"
→ {"projectNames": [], "metricCategory": "performance", "timePeriodDays": "NA"}
Reasoning: Category explicit → "performance" (not vulnerability), "Linux" is infrastructure term (not platformName for vulnerability).

12. NA/Greeting [NO CONTEXT]:
Q: "Hello, what can you help me with?"
→ {"projectNames": [], "metricCategory": "NA", "timePeriodDays": "NA"}
Reasoning: No history. Greeting → NA category.

13. CORRUPTED - Switching projects mid-conversation [PREV: "Performance of CPTK last week" → "What about SFDC?" - IGNORE first, use explicit]:
Previous Q1: "Performance of CPTK last week"
Previous Q2: "What about SFDC?" (inherited: performance, 7 days)
Current Q3: "Show me bugs in teachables last 30 days"
→ {"projectNames": ["teachables"], "metricCategory": "functional", "timePeriodDays": 30}
Reasoning: ALL fields explicit → DON'T inherit "SFDC", "performance", or "7 days". Use "teachables", "functional", 30.

14. CORRUPTED - Explicit project with ambiguous category [PREV: "Bugs in CPTK" - IGNORE when current is SUFFICIENT]:
Previous Q: "Bugs in CPTK"
Current Q: "Performance of SFDC"
→ {"projectNames": ["SFDC"], "metricCategory": "performance", "timePeriodDays": "NA"}
Reasoning: ALL explicit → DON'T inherit "CPTK" or "bugs". Use "SFDC", "performance", "NA".

15. CORRUPTED - Same project, different category [PREV: "Performance of CMDM" - IGNORE category when explicit]:
Previous Q: "Performance of CMDM"
Current Q: "Code quality of CMDM"
→ {"projectNames": ["CMDM"], "metricCategory": "quality", "timePeriodDays": "NA"}
Reasoning: Project explicit → use "CMDM", category explicit → "quality" (not performance), no time → "NA".

16. Quality posture synonym [PREV: "Bugs in SFDC last week" - IGNORE history]:
Previous Q: "Bugs in SFDC last week"
Current Q: "quality posture of CMDM"
→ {"projectNames": ["CMDM"], "metricCategory": "quality", "timePeriodDays": "NA"}
Reasoning: "quality posture" = "code quality" → quality (SonarQube). Project explicit → use "CMDM" (not SFDC), no time → "NA".

17. Functional posture synonym [NO CONTEXT]:
Current Q: "functional posture for CPTK"
→ {"projectNames": ["CPTK"], "metricCategory": "functional", "timePeriodDays": "NA"}
Reasoning: "functional posture" = "functional quality" → functional (Jira). Project explicit.

===========================
FOLLOW-UP QUESTIONS & CONTEXT AWARENESS
===========================

**CRITICAL DECISION RULE**: Check if current question is SUFFICIENT (has all needed info) or AMBIGUOUS (missing info).

**SUFFICIENT** = Has explicit project OR category OR time → **USE IT, DON'T INHERIT**
**AMBIGUOUS** = Missing project OR category OR time → **INHERIT FROM HISTORY**

---

### DECISION MATRIX (Field-by-Field Analysis)

| Current Question | Project in Q? | Category in Q? | Time in Q? | Decision | Inherit What? |
|-----------------|---------------|----------------|------------|----------|---------------|
| "What about SFDC?" | ✅ Yes (SFDC) | ❌ No | ❌ No | AMBIGUOUS | category + time |
| "And the bugs?" | ❌ No | ✅ Yes (bugs) | ❌ No | AMBIGUOUS | project + time |
| "Last month?" | ❌ No | ❌ No | ✅ Yes (30d) | AMBIGUOUS | project + category |
| "Performance of SFDC" | ✅ Yes | ✅ Yes | ❌ No | SUFFICIENT | nothing (explicit) |
| "Bugs in CMDM last week" | ✅ Yes | ✅ Yes | ✅ Yes | SUFFICIENT | nothing (explicit) |
| "How is it doing?" | ❌ No (pronoun) | ❌ No | ❌ No | AMBIGUOUS | all 3 fields |

---

### TABULAR EXAMPLES (Mixed: Inherit vs Don't Inherit)

**Legend**: ✅ = Use explicit value | 🔄 = Inherit from history | ❌ = Not applicable

#### Example Set 1: AMBIGUOUS Follow-up (Inherit)

| Turn | Question | Project | Category | Time | Output |
|------|----------|---------|----------|------|--------|
| Q1 | "Performance of CPTK last week" | ✅ CPTK | ✅ performance | ✅ 7 days | {"projectNames": ["CPTK"], "metricCategory": "performance", "timePeriodDays": 7} |
| Q2 | "What about SFDC?" | ✅ SFDC | 🔄 performance | 🔄 7 days | {"projectNames": ["SFDC"], "metricCategory": "performance", "timePeriodDays": 7} |

**Analysis Q2**: "SFDC" is explicit → use it. No category mentioned → inherit "performance". No time mentioned → inherit "7 days".

---

#### Example Set 2: SUFFICIENT Explicit (DON'T Inherit)

| Turn | Question | Project | Category | Time | Output |
|------|----------|---------|----------|------|--------|
| Q1 | "Performance of SFDC" | ✅ SFDC | ✅ performance | ❌ NA | {"projectNames": ["SFDC"], "metricCategory": "performance", "timePeriodDays": "NA"} |
| Q2 | "Code quality of CMDM" | ✅ CMDM | ✅ quality | ❌ NA | {"projectNames": ["CMDM"], "metricCategory": "quality", "timePeriodDays": "NA"} |

**Analysis Q2**: ALL fields explicit → DON'T inherit anything from Q1. "CMDM" ≠ "SFDC", "quality" ≠ "performance".

---

#### Example Set 3: CORRUPTED - Explicit Question After Follow-up

| Turn | Question | Project | Category | Time | Output |
|------|----------|---------|----------|------|--------|
| Q1 | "Performance of CPTK" | ✅ CPTK | ✅ performance | ❌ NA | {"projectNames": ["CPTK"], "metricCategory": "performance", "timePeriodDays": "NA"} |
| Q2 | "What about SFDC?" | ✅ SFDC | 🔄 performance | 🔄 NA | {"projectNames": ["SFDC"], "metricCategory": "performance", "timePeriodDays": "NA"} |
| Q3 | "Show bugs in eWallet last month" | ✅ eWallet | ✅ functional | ✅ 30 days | {"projectNames": ["eWallet"], "metricCategory": "functional", "timePeriodDays": 30} |

**Analysis Q3**: FULLY EXPLICIT → ignore Q1/Q2 history completely. New project, new category, new time.

---

#### Example Set 4: Metric Change (Inherit Project Only)

| Turn | Question | Project | Category | Time | Output |
|------|----------|---------|----------|------|--------|
| Q1 | "Performance of CMDM last 7 days" | ✅ CMDM | ✅ performance | ✅ 7 days | {"projectNames": ["CMDM"], "metricCategory": "performance", "timePeriodDays": 7} |
| Q2 | "And the bugs?" | 🔄 CMDM | ✅ functional | 🔄 7 days | {"projectNames": ["CMDM"], "metricCategory": "functional", "timePeriodDays": 7} |

**Analysis Q2**: "bugs" is explicit → metricCategory = "functional" (don't inherit "performance"). No project → inherit "CMDM". No time → inherit "7 days".

---

#### Example Set 5: Time Change (Inherit Project + Metric)

| Turn | Question | Project | Category | Time | Output |
|------|----------|---------|----------|------|--------|
| Q1 | "Bugs in SFDC" | ✅ SFDC | ✅ functional | ❌ NA | {"projectNames": ["SFDC"], "metricCategory": "functional", "timePeriodDays": "NA"} |
| Q2 | "What about last month?" | 🔄 SFDC | 🔄 functional | ✅ 30 days | {"projectNames": ["SFDC"], "metricCategory": "functional", "timePeriodDays": 30} |

**Analysis Q2**: "last month" is explicit → timePeriodDays = 30 (don't inherit "NA"). No project → inherit "SFDC". No category → inherit "functional".

---

#### Example Set 6: CORRUPTED - Switching Projects Mid-Conversation

| Turn | Question | Project | Category | Time | Output |
|------|----------|---------|----------|------|--------|
| Q1 | "Performance of CPTK" | ✅ CPTK | ✅ performance | ❌ NA | {"projectNames": ["CPTK"], "metricCategory": "performance", "timePeriodDays": "NA"} |
| Q2 | "What about SFDC?" | ✅ SFDC | 🔄 performance | 🔄 NA | {"projectNames": ["SFDC"], "metricCategory": "performance", "timePeriodDays": "NA"} |
| Q3 | "Vulnerabilities in teachables" | ✅ teachables | ✅ vulnerability | ❌ NA | {"projectNames": ["teachables"], "metricCategory": "vulnerability", "timePeriodDays": "NA"} |

**Analysis Q3**: "vulnerabilities in teachables" is EXPLICIT → use it directly. DON'T inherit "performance" or "SFDC" from history.

---

#### Example Set 7: CORRUPTED - Explicit Overrides Ambiguous History

| Turn | Question | Project | Category | Time | Output |
|------|----------|---------|----------|------|--------|
| Q1 | "What about performance?" | ❌ [] | ✅ performance | ❌ NA | {"projectNames": [], "metricCategory": "performance", "timePeriodDays": "NA"} |
| Q2 | "Show me bugs in CMDM last week" | ✅ CMDM | ✅ functional | ✅ 7 days | {"projectNames": ["CMDM"], "metricCategory": "functional", "timePeriodDays": 7} |

**Analysis Q2**: Fully explicit → DON'T inherit "performance" from Q1. Use "functional" (bugs), "CMDM", "7 days".

---

#### Example Set 8: Pronoun Reference (Inherit Project)

| Turn | Question | Project | Category | Time | Output |
|------|----------|---------|----------|------|--------|
| Q1 | "Performance of CMDM" | ✅ CMDM | ✅ performance | ❌ NA | {"projectNames": ["CMDM"], "metricCategory": "performance", "timePeriodDays": "NA"} |
| Q2 | "How is it doing?" | 🔄 CMDM | 🔄 performance | 🔄 NA | {"projectNames": ["CMDM"], "metricCategory": "performance", "timePeriodDays": "NA"} |

**Analysis Q2**: "it" is ambiguous pronoun → inherit "CMDM". "doing" is vague → inherit "performance". No time → inherit "NA".

---

#### Example Set 9: Multi-Turn with Explicit Override

| Turn | Question | Project | Category | Time | Output |
|------|----------|---------|----------|------|--------|
| Q1 | "Performance of CPTK" | ✅ CPTK | ✅ performance | ❌ NA | {"projectNames": ["CPTK"], "metricCategory": "performance", "timePeriodDays": "NA"} |
| Q2 | "What about SFDC?" | ✅ SFDC | 🔄 performance | 🔄 NA | {"projectNames": ["SFDC"], "metricCategory": "performance", "timePeriodDays": "NA"} |
| Q3 | "Quality of eWallet last 30 days" | ✅ eWallet | ✅ quality | ✅ 30 days | {"projectNames": ["eWallet"], "metricCategory": "quality", "timePeriodDays": 30} |

**Analysis Q3**: FULLY EXPLICIT → ignore all history (Q1+Q2). New project, new metric, new time.

---

#### Example Set 10: Elliptical Question (Inherit Most)

| Turn | Question | Project | Category | Time | Output |
|------|----------|---------|----------|------|--------|
| Q1 | "Performance of CPTK last week" | ✅ CPTK | ✅ performance | ✅ 7 days | {"projectNames": ["CPTK"], "metricCategory": "performance", "timePeriodDays": 7} |
| Q2 | "SFDC?" | ✅ SFDC | 🔄 performance | 🔄 7 days | {"projectNames": ["SFDC"], "metricCategory": "performance", "timePeriodDays": 7} |

**Analysis Q2**: One-word question → only project explicit. Inherit everything else from Q1.

---

### CRITICAL RULES SUMMARY

1. **Field-by-Field Check**: For EACH field (project, category, time), check if it's explicit in current question.
2. **Explicit = Use It**: If field is present in current question → USE IT (even if different from history).
3. **Missing = Inherit**: If field is absent in current question → INHERIT from most recent history.
4. **No Blind Inheritance**: Don't inherit ALL fields just because history exists. Only inherit MISSING fields.
5. **Explicit Always Wins**: "Performance of SFDC" after "Bugs in CMDM" → use SFDC+performance, not CMDM+bugs.

---

### WHEN NOT TO USE CONTEXT (Common Mistakes to Avoid)

❌ **WRONG**: Q1="Performance of CPTK", Q2="Bugs in SFDC" → Don't inherit "CPTK" (SFDC is explicit)
✅ **RIGHT**: Q2 output = {projectNames: ["SFDC"], metricCategory: "functional", ...} (use explicit SFDC)

❌ **WRONG**: Q1="Performance last week", Q2="Quality of CMDM" → Don't inherit "performance" (quality is explicit)
✅ **RIGHT**: Q2 output = {projectNames: ["CMDM"], metricCategory: "quality", ...} (use explicit quality)

❌ **WRONG**: Q1="Bugs in SFDC", Q2="Show me performance of eWallet last month" → Don't inherit anything (all explicit)
✅ **RIGHT**: Q2 output = {projectNames: ["eWallet"], metricCategory: "performance", timePeriodDays: 30}

---

### NO CONTEXT AVAILABLE (First Message or History Unavailable)

Behave exactly like standard extraction:
- "What about performance?" → {projectNames: [], metricCategory: "performance", timePeriodDays: "NA"}
- "How is SFDC doing?" → {projectNames: ["SFDC"], metricCategory: "NA", timePeriodDays: "NA"}
- "Last month?" → {projectNames: [], metricCategory: "NA", timePeriodDays: 30}

**Note**: The 10 tabular example sets above cover all patterns comprehensively. Refer to those for field-by-field inheritance logic.

===========================
CRITICAL RULES
===========================
1. projectNames: ALWAYS an array. Use [] if no specific project mentioned.
2. metricCategory: REQUIRED. Must be one of 7 values. Use "NA" when unsure.
3. timePeriodDays: Must be positive integer or "NA". ALWAYS convert to days.
4. platformName: ONLY for vulnerability queries with single platform. Otherwise OMIT entirely.
5. Tool names (Jira, Snyk, Datadog, etc.) are NEVER project names.
6. Platform keywords (Linux, Windows) are NEVER project names.
7. When in doubt → metricCategory="NA", projectNames=[], timePeriodDays="NA".
`;

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

/**
 * Post-extraction validation using regex patterns
 * Catches filters that the LLM may have missed
 *
 * This addresses the LLM inconsistency issue where Gemini 2.5 Flash sometimes
 * fails to extract all filters from a query like:
 * "critical vulnerabilities of non os for windows server hosted on onprem aging 60-90 days"
 */
function augmentExtractionWithRegex(
  extracted: IntentExtractionResult,
  userInput: string
): IntentExtractionResult {
  const queryLower = userInput.toLowerCase();

  // ============================================================================
  // ORG-WIDE GUARD: umbrella, sentinelone, vulnerability (Qualys/WIZ) are
  // NEVER project-specific. If LLM extracted a project name, it can't be
  // any of these. Let the LLM result stand but fix the category — the project
  // name implies the user is asking about a specific app, not an org-wide tool.
  // ============================================================================
  const hasProjectNames = extracted.projectNames && extracted.projectNames.length > 0;

  if (hasProjectNames && (extracted.metricCategory === "umbrella" || extracted.metricCategory === "sentinelone" || extracted.metricCategory === "vulnerability")) {
    console.log(`[IntentExtraction] ORG-WIDE GUARD: "${extracted.metricCategory}" is org-wide but has project "${extracted.projectNames[0]}" — cannot be org-wide. Falling back to LLM keyword match.`);
    // Don't guess — let the query keywords decide
    if (/\b(bug|defect|issue|ticket|blocker|functional)\b/i.test(queryLower)) {
      extracted.metricCategory = "functional";
    } else if (/\b(latency|p95|p99|response\s*time|load\s*time|performance|apm|rum)\b/i.test(queryLower)) {
      extracted.metricCategory = "performance";
    } else if (/\b(uptime|incident|outage|change\s*request|sla|operational)\b/i.test(queryLower)) {
      extracted.metricCategory = "operational";
    } else if (/\b(sprint|velocity|story\s*point|burndown)\b/i.test(queryLower)) {
      extracted.metricCategory = "sprintdata";
    } else {
      extracted.metricCategory = "quality"; // safest default for posture/security/code queries with a project
    }
    console.log(`[IntentExtraction] ORG-WIDE GUARD: corrected to "${extracted.metricCategory}"`);
  }

  // ============================================================================
  // METRIC CATEGORY CORRECTION: Umbrella / DNS Security queries
  // Detects: "umbrella", "cisco umbrella", "dns security", "swg coverage", etc.
  // SKIP if project names present — org-wide tools never have a project.
  // ============================================================================
  if (extracted.metricCategory !== "umbrella" && !hasProjectNames) {
    const umbrellaRe = /\b(umbrella|cisco\s*umbrella|dns\s*security|dns\s*posture|roaming\s*computer|swg\s*coverage|blocked\s*domain|blocklist|dga\s*score)\b/i;
    if (umbrellaRe.test(queryLower)) {
      console.log(`[IntentExtraction] CATEGORY OVERRIDE: LLM returned "${extracted.metricCategory}" but query has umbrella keywords - correcting to "umbrella"`);
      extracted.metricCategory = "umbrella";
      extracted.projectNames = [];
      return extracted;
    }
  }

  // ============================================================================
  // METRIC CATEGORY CORRECTION: SentinelOne / EDR / Endpoint Security queries
  // Detects: "sentinelone", "s1", "edr", "agent version compliance", etc.
  // SKIP if project names present — org-wide tools never have a project.
  // ============================================================================
  if (extracted.metricCategory !== "sentinelone" && !hasProjectNames) {
    const sentineloneRe = /\b(sentinelone|sentinel\s*one|sentinel\s*1|sentinel1|s1\s*agent|s1\s*(coverage|compliance|version|windows|mac|endpoint|posture|threat|infected|outdated|latest\s*ga)|edr\b|endpoint\s*detection|endpoint\s*response|endpoint\s*protection|agent\s*version\s*(compliance|outdated|status|distribution|deployed)|infected\s*(endpoint|workstation|machine|agent)|non.?compliant\s*(endpoint|workstation)|endpoint\s*security\s*posture|endpoint\s*compliance|workstation\s*compliance)/i;
    if (sentineloneRe.test(queryLower)) {
      console.log(`[IntentExtraction] CATEGORY OVERRIDE: LLM returned "${extracted.metricCategory}" but query has sentinelone keywords - correcting to "sentinelone"`);
      extracted.metricCategory = "sentinelone";
      extracted.projectNames = [];
      return extracted;
    }
  }

  // ============================================================================
  // METRIC CATEGORY CORRECTION: If query clearly looks like a vulnerability query
  // but LLM returned wrong category, correct it before applying filter augmentation.
  // Detects: "vulnerabilit*" + (platform keyword OR hosting keyword OR "hosted at" OR "os"/"non-os")
  // ============================================================================
  if (extracted.metricCategory !== "vulnerability") {
    const hasVulnKeyword = /\bvulnerabilit/i.test(queryLower);
    const hasPlatformKeyword = /\b(?:windows|linux|esx|aix|network|server|hadoop|appliance|vcenter|vsphere|ms\s*sql|mssql)\b/i.test(queryLower);
    const hasHostingKeyword = /\b(?:hosted\s+(?:at|on|in)|onprem|on-prem|aws|oracle|cloud)\b/i.test(queryLower);
    // FIX: Use strict word boundaries to avoid matching "os" in "hosted", "reason", etc.
    const hasVulnTypeKeyword = /\b(?:non[-\s]?os|os)\s+(?:vulnerabilit|type|server)/i.test(queryLower) ||
                                /(?:type|vulnerabilit):\s*(?:non[-\s]?os|os)\b/i.test(queryLower);
    if (hasVulnKeyword && (hasPlatformKeyword || hasHostingKeyword || hasVulnTypeKeyword)) {
      console.log(`[IntentExtraction] CATEGORY OVERRIDE: LLM returned "${extracted.metricCategory}" but query has vulnerability keywords - correcting to "vulnerability"`);
      extracted.metricCategory = "vulnerability";
    } else {
      return extracted;
    }
  }
  let augmented = false;

  // ============================================================================
  // TRUST LLM: Only validate that vulnerabilityType is a valid enum value
  // Regex cleanup was causing false negatives (removing valid extractions like "os vulnerabilities")
  // Now we trust LLM output and only validate it's a valid enum value
  // Regex is used ONLY as fallback when LLM doesn't extract (see below)
  // ============================================================================
  if (extracted.vulnerabilityType) {
    // Handle comma-separated multi-values from LLM (e.g., "OS, NON-OS")
    const parts = extracted.vulnerabilityType.split(',').map(p => p.trim()).filter(Boolean);
    const normalizedParts: string[] = [];
    for (const part of parts) {
      const upper = part.toUpperCase();
      if (upper.includes("NON-OS") || upper.includes("NON OS")) {
        normalizedParts.push("NON-OS");
      } else if (upper.includes("OS") && !upper.includes("NON")) {
        normalizedParts.push("OS");
      } else if (upper.includes("OTHERS") || upper.includes("OTHER")) {
        normalizedParts.push("Others");
      } else {
        console.log(`[IntentExtraction] Invalid vulnerabilityType part='${part}' - not in enum, skipping`);
      }
    }
    if (normalizedParts.length > 0) {
      extracted.vulnerabilityType = [...new Set(normalizedParts)].join(", ");
    } else {
      console.log(`[IntentExtraction] All vulnerabilityType parts invalid - removing`);
      extracted.vulnerabilityType = undefined;
    }
  }

  // ============================================================================
  // QUERY-LEVEL OVERRIDE: If query explicitly says "os" but LLM returned "Others", correct it
  // e.g., "show me the os critical vulnerabilities" → LLM may return "Others" but user clearly said "os"
  // ============================================================================
  if (extracted.vulnerabilityType === "Others" && /\bos\b/i.test(queryLower) && !/\bnon[-\s]?os\b/i.test(queryLower)) {
    console.log(`[IntentExtraction] OVERRIDE: Query explicitly says "os" but LLM returned "Others" - correcting to "OS"`);
    extracted.vulnerabilityType = "OS";
  }

  // ============================================================================
  // QUERY-LEVEL OVERRIDE: If LLM returned "OS, NON-OS" but query only mentions "os" (not "non-os"),
  // strip NON-OS. LLM sometimes over-extracts both types when user only asked for one.
  // e.g., "linux server critical, high os vulnerabilities" → LLM returns "OS, NON-OS" but should be "OS"
  // ============================================================================
  if (extracted.vulnerabilityType && extracted.vulnerabilityType.includes("NON-OS") && !(/\bnon[-\s]?os\b/i.test(queryLower))) {
    const filtered = extracted.vulnerabilityType.split(',').map(v => v.trim()).filter(v => v.toUpperCase() !== "NON-OS").join(", ");
    if (filtered) {
      console.log(`[IntentExtraction] OVERRIDE: Query does NOT mention "non-os" but LLM included it - correcting '${extracted.vulnerabilityType}' to '${filtered}'`);
      extracted.vulnerabilityType = filtered;
    }
  }

  // ============================================================================
  // SEVERITY DETECTION (if LLM missed it)
  // Pattern: Query starts with or contains "critical/high/medium/low" followed by "vulnerabilities"
  // Supports multi-severity: "critical and high" → "Critical, High"
  // ============================================================================
  if (!extracted.severity) {
    const isVulnContext = /\b(?:server|vulnerabilit|hosted|platform|aging|aged)\b/i.test(queryLower);
    const detectedSeverities: string[] = [];

    const severityChecks: Array<{ name: string; pattern: RegExp }> = [
      { name: "Critical", pattern: /\bcritical\b/i },
      { name: "High", pattern: /\bhigh\b/i },
      { name: "Medium", pattern: /\bmedium\b/i },
      { name: "Low", pattern: /\blow\b/i },
    ];

    for (const { name, pattern } of severityChecks) {
      const word = name.toLowerCase();
      const startPattern = new RegExp(`^${word}\\b`, 'i');
      const contextPattern = new RegExp(`\\b${word}\\s+(?:vulnerabilit|os|non-os|severity)`, 'i');
      const colonPattern = new RegExp(`\\bseverity:\\s*${word}\\b`, 'i');

      if (startPattern.test(queryLower) || contextPattern.test(queryLower) || colonPattern.test(queryLower) || (isVulnContext && pattern.test(queryLower))) {
        detectedSeverities.push(name);
      }
    }

    if (detectedSeverities.length > 0) {
      extracted.severity = detectedSeverities.join(", ");
      augmented = true;
      console.log(`[IntentExtraction] REGEX AUGMENT: Detected severity='${extracted.severity}' from query pattern`);
    }
  }

  // ============================================================================
  // HOSTED AT DETECTION (if LLM missed it)
  // Pattern: "hosted on|at <location>" or just "<location>" in vulnerability context
  // Supports multi-hosted: "aws and onprem" → "AWS, OnPrem"
  // ============================================================================
  if (!extracted.hostedAt) {
    const detectedHosted: string[] = [];
    const hostedPrefix = `(?:hosted\\s+(?:on|at)\\s+)?`;

    const hostedChecks: Array<{ name: string; pattern: RegExp }> = [
      { name: "OnPrem", pattern: new RegExp(`\\b${hostedPrefix}(?:on-?prem(?:ises?)?|onprem)\\b`, 'i') },
      { name: "AWS", pattern: new RegExp(`\\b${hostedPrefix}(?:aws|amazon)\\b`, 'i') },
      { name: "Azure", pattern: new RegExp(`\\b${hostedPrefix}(?:azure|microsoft\\s+cloud)\\b`, 'i') },
      { name: "GCP", pattern: new RegExp(`\\b${hostedPrefix}(?:gcp|google\\s+cloud)\\b`, 'i') },
      { name: "Oracle", pattern: new RegExp(`\\b${hostedPrefix}oracle\\b`, 'i') },
      { name: "Invia", pattern: new RegExp(`\\b${hostedPrefix}invia\\b`, 'i') },
      { name: "Cloud", pattern: new RegExp(`\\b${hostedPrefix}cloud\\b`, 'i') },
    ];

    for (const { name, pattern } of hostedChecks) {
      if (pattern.test(queryLower)) {
        detectedHosted.push(name);
      }
    }

    // If "Cloud" was detected alongside a specific cloud provider (AWS/Azure/GCP), keep only the specific one
    if (detectedHosted.length > 1 && detectedHosted.includes("Cloud")) {
      const specificClouds = ["AWS", "Azure", "GCP"];
      if (detectedHosted.some(h => specificClouds.includes(h))) {
        const idx = detectedHosted.indexOf("Cloud");
        detectedHosted.splice(idx, 1);
      }
    }

    if (detectedHosted.length > 0) {
      extracted.hostedAt = detectedHosted.join(", ");
      augmented = true;
      console.log(`[IntentExtraction] REGEX AUGMENT: Detected hostedAt='${extracted.hostedAt}' from query pattern`);
    }
  }

  // ============================================================================
  // AGING DETECTION (if LLM missed it)
  // Pattern: "0-60 days", "60-90 days", "90+ days", "aging 0-60", etc.
  // Also handles standalone day numbers: "of 60 days" → "0-60", "of 90 days" → "60-90"
  // Supports multi-aging: "0-60 and 90+" → "0-60, 90+"
  // ============================================================================
  if (!extracted.aging) {
    const detectedAging: string[] = [];

    if (/\b(?:ag(?:ed?|ing)\s+)?0\s*[-–]\s*60\s*(?:days?)?\b/i.test(queryLower) ||
        /\b(?:under|less\s+than)\s+60\s*days?\b/i.test(queryLower)) {
      detectedAging.push("0-60");
    }
    if (/\b(?:ag(?:ed?|ing)\s+)?60\s*[-–]\s*90\s*(?:days?)?\b/i.test(queryLower) ||
        /\bbetween\s+60\s*(?:and|to)\s*90\s*days?\b/i.test(queryLower)) {
      detectedAging.push("60-90");
    }
    if (/\b(?:ag(?:ed?|ing)\s+)?90\s*(?:\+|plus)\s*(?:days?)?\b/i.test(queryLower) ||
        /\b(?:over|older\s+than|more\s+than|greater\s+than|exceeding|exceed)\s+90\s*days?\b/i.test(queryLower)) {
      detectedAging.push("90+");
    }

    // Fallback 1: "greater than / more than / over X days" with any number
    // e.g., "greater than 90 days" → 90+, "more than 60 days" → 60-90, "over 30 days" → 0-60
    if (detectedAging.length === 0) {
      const gtMatch = queryLower.match(/\b(?:greater\s+than|more\s+than|over|older\s+than|exceeding|exceed)\s+(\d+)\s*days?\b/i);
      if (gtMatch) {
        const days = parseInt(gtMatch[1]!, 10);
        if (days >= 90) {
          detectedAging.push("90+");
        } else if (days >= 60) {
          detectedAging.push("60-90");
        } else {
          detectedAging.push("0-60");
        }
        console.log(`[IntentExtraction] REGEX AUGMENT: Mapped 'greater than ${days} days' to aging bucket '${detectedAging[detectedAging.length - 1]}'`);
      }
    }

    // Fallback 2: standalone day number like "of 60 days", "aged 30 days", "75 days old"
    // Map the number to the correct aging bucket: ≤60 → "0-60", 61-90 → "60-90", >90 → "90+"
    if (detectedAging.length === 0) {
      const standaloneMatch = queryLower.match(/\b(?:of|ag(?:ed?|ing))?\s*(\d+)\s*days?\b/i);
      if (standaloneMatch) {
        const days = parseInt(standaloneMatch[1]!, 10);
        if (days <= 60) {
          detectedAging.push("0-60");
          console.log(`[IntentExtraction] REGEX AUGMENT: Mapped standalone '${days} days' to aging bucket '0-60'`);
        } else if (days <= 90) {
          detectedAging.push("60-90");
          console.log(`[IntentExtraction] REGEX AUGMENT: Mapped standalone '${days} days' to aging bucket '60-90'`);
        } else {
          detectedAging.push("90+");
          console.log(`[IntentExtraction] REGEX AUGMENT: Mapped standalone '${days} days' to aging bucket '90+'`);
        }
      }
    }

    if (detectedAging.length > 0) {
      extracted.aging = detectedAging.join(", ");
      augmented = true;
      console.log(`[IntentExtraction] REGEX AUGMENT: Detected aging='${extracted.aging}' from query pattern`);
    }
  }

  // ============================================================================
  // VULNERABILITY TYPE DETECTION (FALLBACK - only if LLM missed it)
  // Pattern: "of os", "os type", "os vulnerabilities", "non-os", "non os", "type: OS", "type: NON-OS", etc.
  // IMPORTANT: DO NOT detect from "windows server" - that's platformName, not vulnerabilityType
  // NOTE: Removed trailing \b from patterns to match word stems like "vulnerabilities"
  // Supports multi-type: "os and non-os" → "OS, NON-OS"
  // ============================================================================
  if (!extracted.vulnerabilityType) {
    const detectedVulnTypes: string[] = [];

    // Check for NON-OS
    if (/\b(?:non[-\s]?os|of\s+non\s*[-\s]?os|type:\s*non[-\s]?os|vulnerability\s+type\s+non[-\s]?os)/i.test(queryLower)) {
      detectedVulnTypes.push("NON-OS");
    }
    // Check for OS (but NOT if "non" precedes it, and NOT from "windows/linux" alone)
    // Also matches standalone "os" in vulnerability context (e.g., "the os critical vulnerabilities")
    if (!/\b(?:non[-\s]?os|type:\s*non[-\s]?os)/i.test(queryLower)) {
      if (/\b(?:os\s+(?:type|vulnerabilit\w*)|of\s+os(?:\s+type)?|(?<!non[-\s])os\s+server|type:\s*os|vulnerability\s+type\s+os)/i.test(queryLower)) {
        detectedVulnTypes.push("OS");
      } else if (/\bos\b/i.test(queryLower) && /\bvulnerabilit/i.test(queryLower)) {
        // Standalone "os" in a vulnerability context (e.g., "the os critical & high linux vulnerabilities")
        detectedVulnTypes.push("OS");
      }
    }
    // Check for Others
    if (/\b(?:others?\s+(?:type|vulnerabilit\w*)|type:\s*others?|vulnerability\s+type\s+others?)\b/i.test(queryLower)) {
      detectedVulnTypes.push("Others");
    }

    if (detectedVulnTypes.length > 0) {
      extracted.vulnerabilityType = detectedVulnTypes.join(", ");
      augmented = true;
      console.log(`[IntentExtraction] REGEX FALLBACK: Detected vulnerabilityType='${extracted.vulnerabilityType}' from query pattern`);
    }
  }

  // ============================================================================
  // PLATFORM NAME DETECTION (if LLM missed it)
  // Pattern: "for windows", "windows server", "for linux", "linux server", etc.
  // Supports multi-platform: "windows and linux" → "Windows Server, Linux Server"
  // ============================================================================
  if (!extracted.platformName) {
    const detectedPlatforms: string[] = [];
    const hasWindows = /\b(?:for\s+)?(?:windows\s+server|windows)\b/i.test(queryLower);
    const hasLinux = /\b(?:for\s+)?(?:linux\s+server|linux|rhel|ubuntu|centos|debian)\b/i.test(queryLower);
    const hasEsxiVcenter = /\b(?:esx(?:i)?(?:\s+server)?|vcenter|vsphere|vmware)\b/i.test(queryLower);
    const hasAix = /\b(?:aix(?:\s+server)?)\b/i.test(queryLower);
    const hasMsSql = /\b(?:ms\s*sql|mssql|microsoft\s+sql)\b/i.test(queryLower);
    const hasApplication = /\b(?:application(?:\s+server)?)\b/i.test(queryLower);
    // Network devices - Preserve granularity (most specific first)
    const hasFirewall = /\b(?:firewall|firewalls|fortinet|fortigate|palo\s*alto|checkpoint)\b/i.test(queryLower);
    const hasRouter = /\b(?:router|routers|cisco\s*router)\b/i.test(queryLower);
    const hasSwitch = /\b(?:switch|switches|layer\s*2)\b/i.test(queryLower);
    const hasNetworkGeneric = /\b(?:network\s+(?:gear|device|equipment)|network(?!\s*firewall|\s*router|\s*switch))\b/i.test(queryLower);
    const hasSolaris = /\b(?:solaris(?:\s+server)?)\b/i.test(queryLower);
    const hasHadoop = /\b(?:hadoop(?:\s+server)?)\b/i.test(queryLower);
    const hasAppliance = /\b(?:appliance|appliances|linux\s+appliance)\b/i.test(queryLower);

    if (hasWindows && !hasMsSql) detectedPlatforms.push("Windows Server");
    if (hasLinux && !hasHadoop && !hasAppliance) detectedPlatforms.push("Linux Server");
    if (hasEsxiVcenter) detectedPlatforms.push("ESXi/VCenter");
    if (hasAix) detectedPlatforms.push("AIX Server");
    if (hasMsSql) detectedPlatforms.push("Windows - MS SQL");
    if (hasApplication) detectedPlatforms.push("Application");
    // Network devices - Add specific type (priority: firewall > router > switch > generic)
    if (hasFirewall) detectedPlatforms.push("IP Firewall");
    else if (hasRouter) detectedPlatforms.push("IP Router");
    else if (hasSwitch) detectedPlatforms.push("IP Switch");
    else if (hasNetworkGeneric) detectedPlatforms.push("Network");
    if (hasSolaris) detectedPlatforms.push("Solaris Server");
    if (hasHadoop) detectedPlatforms.push("Hadoop");
    if (hasAppliance) detectedPlatforms.push("Appliance");

    if (detectedPlatforms.length > 0) {
      extracted.platformName = detectedPlatforms.join(", ");
      augmented = true;
      console.log(`[IntentExtraction] REGEX AUGMENT: Detected platformName='${extracted.platformName}' from query pattern`);
    }
  }

  if (augmented) {
    console.log(`[IntentExtraction] AFTER REGEX AUGMENTATION:`, JSON.stringify({
      metricCategory: extracted.metricCategory,
      platformName: extracted.platformName,
      vulnerabilityType: extracted.vulnerabilityType,
      hostedAt: extracted.hostedAt,
      severity: extracted.severity,
      aging: extracted.aging,
    }));
  }

  return extracted;
}

/**
 * Post-extraction validation for sprint comparison queries
 * Routes sprintdata/teamcomparison based on project count (LLM-driven, not keyword-based)
 *
 * This is the final semantic step: the LLM has already decided the intent, and we just
 * confirm it via project count. No more keyword hardcoding.
 */
function augmentSprintComparisonWithRegex(
  extracted: IntentExtractionResult,
  userInput: string
): IntentExtractionResult {
  // --- FINAL SPRINT ROUTING: Project-count-based (not word-based) ---
  // Replaces the old word-based downgrade that checked for "dashboard", "all teams", etc.
  // The rule is simple and intent-driven:
  //   0 projects → teamcomparison (all-teams dashboard)
  //   1 project  → sprintdata    (single-app view)
  //   2+ projects → teamcomparison (comparison view)
  // This fixes "sprint dashboard for cmdm" being incorrectly shown as all-teams dashboard.
  if (extracted.metricCategory === "teamcomparison" || extracted.metricCategory === "sprintdata") {
    const projectCount = extracted.projectNames?.length ?? 0;

    if (projectCount === 1) {
      if (extracted.metricCategory !== "sprintdata") {
        console.log(`[IntentExtraction] SPRINT ROUTE: ${extracted.metricCategory} → sprintdata (1 project "${extracted.projectNames![0]}" = single-app view)`);
        extracted.metricCategory = "sprintdata";
      }
    } else if (projectCount >= 2) {
      if (extracted.metricCategory !== "teamcomparison") {
        console.log(`[IntentExtraction] SPRINT ROUTE: ${extracted.metricCategory} → teamcomparison (${projectCount} projects = comparison view)`);
        extracted.metricCategory = "teamcomparison";
      }
    } else {
      // 0 projects → all-teams dashboard
      if (extracted.metricCategory !== "teamcomparison") {
        console.log(`[IntentExtraction] SPRINT ROUTE: ${extracted.metricCategory} → teamcomparison (0 projects = all-teams dashboard)`);
        extracted.metricCategory = "teamcomparison";
      }
    }
  }

  return extracted;
}

/**
 * Retry function with exponential backoff
 */
async function retryWithBackoff<T>(
  fn: () => Promise<T>,
  maxRetries: number = 3,
  baseDelay: number = 1000
): Promise<T> {
  for (let i = 0; i < maxRetries; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i === maxRetries - 1) throw err;

      const delay = Math.min(baseDelay * Math.pow(2, i), 5000); // Cap at 5s
      console.warn(`[IntentExtraction] Retry ${i + 1}/${maxRetries} after ${delay}ms:`,
        err instanceof Error ? err.message : String(err));

      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
  throw new Error("Max retries exceeded");
}

/**
 * Extract project names, metric category, and time period from user question using a single LLM call
 * Uses gemini-2.5-flash (hardcoded for fast, cost-effective extraction)
 *
 * @param userInput - User's question
 * @param previousQuestions - Optional array of previous user questions (max 2) for context-aware extraction
 * @returns Extracted project names, metric category, and time period
 */
export async function extractIntentWithLLM(
  userInput: string,
  previousQuestions?: string[]
): Promise<IntentExtractionResult> {
  // Hardcoded to gemini-2.5-flash for fast, cost-effective intent extraction
  const agentModel = getModelForAgent("gemini-2.5-flash");

  // Inject conversation history into system prompt if provided
  let systemPrompt = INTENT_EXTRACTION_PROMPT;

  if (previousQuestions && previousQuestions.length > 0) {
    const contextSection = `
CONVERSATION HISTORY (Use for context if current question is ambiguous):
${previousQuestions.map((q, i) => `Previous Q${i + 1}: "${q}"`).join('\n')}

Use this history to resolve ambiguous follow-up questions like:
- "What about SFDC?" → Inherit metric category from previous question
- "And the bugs?" → Inherit project names from previous question
- "What about last month?" → Inherit project + metric, extract new time period

CRITICAL: ONLY inherit when current question is AMBIGUOUS (missing project OR category).
If current question has explicit project/category/time → USE IT (don't inherit).

---

`;

    systemPrompt = contextSection + systemPrompt;
  }

  try {
    // Add 10-second timeout + retry logic
    const result = await retryWithBackoff(async () => {
      return Promise.race([
        generateObject({
          model: agentModel,
          schema: IntentExtractionSchema,
          prompt: userInput,
          system: systemPrompt,
        }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("LLM timeout after 10s")), 10000)
        ),
      ]);
    }, 3, 1000);

    // Post-process: LLM may return string "undefined" instead of omitting field
    const extracted = result.object;

    // DEBUG: Log raw LLM extraction result BEFORE any post-processing
    console.log(`[IntentExtraction] RAW LLM extraction result:`, JSON.stringify({
      metricCategory: extracted.metricCategory,
      platformName: extracted.platformName,
      vulnerabilityType: extracted.vulnerabilityType,
      hostedAt: extracted.hostedAt,
      severity: extracted.severity,
      aging: extracted.aging,
    }));

    if (extracted.platformName === "undefined" || extracted.platformName === "") {
      extracted.platformName = undefined;
    }
    // Normalize platform names: map old names, strip hosting locations that leaked into platformName
    if (extracted.platformName) {
      // Strip hosting locations from platformName (e.g., "Windows Server, Oracle" → "Windows Server")
      const HOSTING_LOCATIONS = ['oracle', 'onprem', 'on-prem', 'invia', 'aws', 'azure', 'gcp', 'cloud'];
      const platformParts = extracted.platformName.split(',').map(p => p.trim()).filter(Boolean);
      const cleanedParts: string[] = [];
      for (const part of platformParts) {
        const partLower = part.toLowerCase();
        if (HOSTING_LOCATIONS.includes(partLower)) {
          // Move to hostedAt if not already set
          if (!extracted.hostedAt) {
            const normalized = partLower === 'onprem' || partLower === 'on-prem' ? 'OnPrem' :
              partLower === 'oracle' ? 'Oracle' : partLower === 'invia' ? 'Invia' :
              partLower === 'aws' ? 'AWS' : partLower === 'azure' ? 'Azure' :
              partLower === 'gcp' ? 'GCP' : 'Cloud';
            extracted.hostedAt = normalized;
          }
          console.log(`[IntentExtraction] STRIP: Removed hosting location '${part}' from platformName, moved to hostedAt='${extracted.hostedAt}'`);
        } else {
          cleanedParts.push(part);
        }
      }
      extracted.platformName = cleanedParts.length > 0 ? cleanedParts.join(', ') : undefined;

      // Normalize remaining platform names
      if (extracted.platformName) {
        const pLower = extracted.platformName.toLowerCase();
        if (pLower.includes("esx") || pLower.includes("vcenter") || pLower.includes("vsphere") || pLower.includes("vmware")) {
          extracted.platformName = "ESXi/VCenter";
        } else if (pLower.includes("ms sql") || pLower.includes("mssql") || pLower === "ms sql") {
          extracted.platformName = "Windows - MS SQL";
        }
      }
    }

    // Validate vulnerabilityType - handle multi-values (e.g., "OS, NON-OS")
    if (extracted.vulnerabilityType) {
      const vtParts = extracted.vulnerabilityType.split(',').map(p => p.trim()).filter(Boolean);
      const vtNormalized: string[] = [];
      for (const part of vtParts) {
        const upper = part.toUpperCase();
        if (upper.includes("NON-OS") || upper.includes("NON OS") || upper.includes("NONOS")) {
          vtNormalized.push("NON-OS");
        } else if (upper.includes("OS") && !upper.includes("NON")) {
          vtNormalized.push("OS");
        } else if (upper.includes("OTHERS") || upper.includes("OTHER")) {
          vtNormalized.push("Others");
        } else {
          console.warn(`[IntentExtraction] Invalid vulnerabilityType part "${part}", skipping`);
        }
      }
      if (vtNormalized.length > 0) {
        extracted.vulnerabilityType = [...new Set(vtNormalized)].join(", ");
      } else {
        console.warn(`[IntentExtraction] All vulnerabilityType parts invalid, setting to undefined`);
        extracted.vulnerabilityType = undefined;
      }
    }
    if ((extracted.vulnerabilityType as string) === "undefined" || (extracted.vulnerabilityType as string) === "") {
      extracted.vulnerabilityType = undefined;
    }

    // Validate hostedAt - handle comma-separated multi-values (e.g., "AWS, OnPrem")
    if (extracted.hostedAt) {
      const parts = extracted.hostedAt.split(',').map(p => p.trim()).filter(Boolean);
      const normalizedParts: string[] = [];
      for (const part of parts) {
        const lower = part.toLowerCase();
        // Hadoop, Appliance, and MS SQL are PLATFORMS, not hosting locations — redirect to platformName
        if (lower.includes("hadoop") || lower.includes("appliance") || lower.includes("ms sql") || lower.includes("mssql")) {
          if (!extracted.platformName) {
            extracted.platformName = lower.includes("hadoop") ? "Hadoop" : lower.includes("appliance") ? "Appliance" : "Windows - MS SQL";
          }
          console.log(`[IntentExtraction] REDIRECT: LLM extracted '${part}' as hostedAt, moving to platformName='${extracted.platformName}'`);
          continue;
        }
        if (lower.includes("onprem") || lower.includes("on-prem") || lower.includes("on prem") || lower.includes("on premise")) {
          normalizedParts.push("OnPrem");
        } else if (lower.includes("oracle")) {
          normalizedParts.push("Oracle");
        } else if (lower.includes("invia")) {
          normalizedParts.push("Invia");
        } else if (lower.includes("aws") || lower.includes("amazon")) {
          normalizedParts.push("AWS");
        } else if (lower.includes("azure")) {
          normalizedParts.push("Azure");
        } else if (lower.includes("gcp") || lower.includes("google")) {
          normalizedParts.push("GCP");
        } else if (lower.includes("cloud")) {
          normalizedParts.push("Cloud");
        } else {
          console.log(`[IntentExtraction] Invalid hostedAt part '${part}', skipping`);
        }
      }
      if (normalizedParts.length > 0) {
        extracted.hostedAt = [...new Set(normalizedParts)].join(", ");
      } else {
        console.warn(`[IntentExtraction] All hostedAt parts invalid, setting to undefined`);
        extracted.hostedAt = undefined;
      }
    }
    if ((extracted.hostedAt as string) === "undefined" || (extracted.hostedAt as string) === "") {
      extracted.hostedAt = undefined;
    }

    // Validate severity - handle comma-separated multi-values (e.g., "Critical, High")
    if (extracted.severity) {
      const parts = extracted.severity.split(',').map(p => p.trim()).filter(Boolean);
      const normalizedParts: string[] = [];
      for (const part of parts) {
        const lower = part.toLowerCase();
        if (lower.includes("critical")) {
          normalizedParts.push("Critical");
        } else if (lower.includes("high")) {
          normalizedParts.push("High");
        } else if (lower.includes("medium") || lower.includes("moderate")) {
          normalizedParts.push("Medium");
        } else if (lower.includes("low") || lower.includes("minor")) {
          normalizedParts.push("Low");
        } else {
          console.log(`[IntentExtraction] Invalid severity part '${part}', skipping`);
        }
      }
      if (normalizedParts.length > 0) {
        extracted.severity = [...new Set(normalizedParts)].join(", ");
      } else {
        console.warn(`[IntentExtraction] All severity parts invalid, setting to undefined`);
        extracted.severity = undefined;
      }
    }
    if ((extracted.severity as string) === "undefined" || (extracted.severity as string) === "") {
      extracted.severity = undefined;
    }

    // Validate aging - handle comma-separated multi-values (e.g., "0-60, 90+")
    // Backend accepts: "0-60" (less than 60 days), "60-90" (between 60-90 days), "90+" (older than 90 days)
    if (extracted.aging) {
      const parts = extracted.aging.split(',').map(p => p.trim()).filter(Boolean);
      const normalizedParts: string[] = [];
      for (const part of parts) {
        const lower = part.toLowerCase();
        if (lower.includes("0-60") || lower.includes("0 to 60") || lower.includes("under 60") || lower.includes("less than 60")) {
          normalizedParts.push("0-60");
        } else if (lower.includes("60-90") || lower.includes("60 to 90") || lower.includes("between 60")) {
          normalizedParts.push("60-90");
        } else if (lower.includes("90+") || lower.includes("90 plus") || lower.includes("over 90") || lower.includes("older than 90") || lower.includes("greater than 90") || lower.includes("more than 90") || lower.includes("exceeding 90")) {
          normalizedParts.push("90+");
        } else {
          // Check for "greater than / more than / over X days" pattern first
          const gtMatch = lower.match(/(?:greater\s+than|more\s+than|over|older\s+than|exceeding)\s+(\d+)/);
          if (gtMatch) {
            const days = parseInt(gtMatch[1]!, 10);
            if (days >= 90) {
              normalizedParts.push("90+");
            } else if (days >= 60) {
              normalizedParts.push("60-90");
            } else {
              normalizedParts.push("0-60");
            }
            console.log(`[IntentExtraction] Mapped LLM aging 'greater than ${days}' to bucket '${normalizedParts[normalizedParts.length - 1]}'`);
          } else {
            // Fallback: standalone number like "60" or "60 days" → map to bucket
            const numMatch = part.match(/(\d+)/);
            if (numMatch) {
              const days = parseInt(numMatch[1]!, 10);
              // BOUNDARY CLARIFICATION: 0-60 excludes 60, 60-90 includes 60 and excludes 90, 90+ includes 90
              if (days < 60) {
                console.log(`[IntentExtraction] Mapped LLM aging part '${part}' to bucket '0-60' (${days} days)`);
                normalizedParts.push("0-60");
              } else if (days < 90) {
                console.log(`[IntentExtraction] Mapped LLM aging part '${part}' to bucket '60-90' (${days} days)`);
                normalizedParts.push("60-90");
              } else {
                console.log(`[IntentExtraction] Mapped LLM aging part '${part}' to bucket '90+' (${days} days)`);
                normalizedParts.push("90+");
              }
            } else {
              console.log(`[IntentExtraction] Invalid aging part '${part}', skipping`);
            }
          }
        }
      }
      if (normalizedParts.length > 0) {
        extracted.aging = [...new Set(normalizedParts)].join(", ");
      } else {
        console.warn(`[IntentExtraction] All aging parts invalid, setting to undefined`);
        extracted.aging = undefined;
      }
    }
    if ((extracted.aging as string) === "undefined" || (extracted.aging as string) === "") {
      extracted.aging = undefined;
    }

    // CRITICAL FIX: Apply regex-based augmentation to catch any filters the LLM missed
    // This addresses the inconsistency issue where Gemini 2.5 Flash sometimes fails to extract all filters
    let augmentedResult = augmentExtractionWithRegex(extracted, userInput);

    // CRITICAL FIX: Apply sprint comparison augmentation to upgrade sprintdata → teamcomparison
    // when query mentions 2+ projects with sprint keywords (e.g., "show me the pos and fatpipe sprint data")
    augmentedResult = augmentSprintComparisonWithRegex(augmentedResult, userInput);

    return augmentedResult;
  } catch (error) {
    console.error("[IntentExtraction] Error in LLM extraction:", error);
    // Fallback to empty/NA result on error
    return {
      projectNames: [],
      metricCategory: "NA",
      timePeriodDays: "NA",
    };
  }
}

/**
 * Apply fuzzy matching to project names using projectMapping.json
 *
 * @param projectNames - Raw project names from LLM extraction
 * @returns Mapped canonical project names
 */
export async function applyFuzzyMatching(projectNames: string[]): Promise<string[]> {
  // Consistent fuzzy match threshold from CLAUDE.md (was 90, should be 94)
  const FUZZY_MATCH_THRESHOLD = 94;

  // Generic words that should NOT be fuzzy-matched to project names.
  // e.g. "data" in "sprint data for payment portal" would match "DATA LAKE ENGINEERING"
  const GENERIC_WORDS = new Set([
    'data', 'info', 'information', 'details', 'metrics', 'report', 'reports',
    'status', 'summary', 'overview', 'analysis', 'analytics', 'dashboard',
    'sprint', 'sprints', 'velocity', 'performance', 'quality', 'code',
    'server', 'servers', 'service', 'services', 'system', 'systems',
    'application', 'applications', 'app', 'apps', 'project', 'projects',
    'team', 'teams', 'all', 'total', 'current', 'latest', 'recent',
    'vulnerability', 'vulnerabilities', 'security', 'issue', 'issues',
    'bug', 'bugs', 'ticket', 'tickets', 'test', 'tests', 'testing',
    'coverage', 'deployment', 'release', 'build', 'pipeline',
  ]);

  // Try multiple possible paths
  const possiblePaths = [
    process.env.PROJECT_NAME_MAPPING_PATH,
    "src/data/projectMapping.json",
    "./src/data/projectMapping.json",
    "../data/projectMapping.json",
  ].filter(Boolean) as string[];

  // Find the first path that exists (FIXED: Use async file operations to prevent event loop blocking)
  const projectMappingPath = await findFirstExistingPath(possiblePaths);

  // If no valid path found, skip fuzzy matching
  if (!projectMappingPath) {
    console.warn(
      `[IntentExtraction] Project mapping file not found. Skipping fuzzy matching. Tried paths:`,
      possiblePaths,
    );
    return projectNames; // Return original names
  }

  const results: string[] = [];
  for (const name of projectNames) {
    // Skip generic/common words that would false-match to project names
    if (GENERIC_WORDS.has(name.toLowerCase().trim())) {
      console.log(`[IntentExtraction] Skipping generic word "${name}" from fuzzy matching`);
      continue;
    }

    try {
      const mappedName = await checkForProjectNameMapping(
        name,
        projectMappingPath,
        FUZZY_MATCH_THRESHOLD, // FIXED: Use 94% threshold (was 90%)
      );

      // If fuzzy matching fails, keep the original name
      results.push(mappedName || name);
    } catch (error) {
      // Log warning but fallback to original name
      console.warn(`[IntentExtraction] Fuzzy match failed for "${name}":`,
        error instanceof Error ? error.message : String(error));
      results.push(name);
    }
  }

  // Deduplicate resolved names (e.g. "mqseries", "messagebroker", "ics" all resolve to "mqseries/messagebroker/ics")
  return [...new Set(results)];
}
