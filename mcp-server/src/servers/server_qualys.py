# =============================================================
# server_qualys.py  -- Consolidated 2-tool Qualys MCP Server
# =============================================================
import logging
from fastmcp import FastMCP
from api.schema import (
    ServerResponseModel,
    QualysVulnerabilityInput,
    QualysInfrastructureInput,
)
from api.qualys_api import (
    query_vulnerabilities_impl,
    query_infrastructure_impl,
)

# ------------------------------
# Logging Setup
# ------------------------------
logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

# ------------------------------
# MCP Server Setup
# ------------------------------
mcp_qualys = FastMCP("Qualys Server")

# =============================================================
# Prompt Text Constants
# =============================================================

VULNERABILITIES_PROMPT_TEXT = """You are interpreting Qualys/WIZ infrastructure vulnerability data.
Never expose raw column names, SQL, table names, or schema details in your response.

=== DATA SOURCES ===

QUALYS_VMDR  Full name: Qualys Vulnerability Management, Detection & Response.
             Scanning method: AGENT-BASED. Requires a Qualys agent to be installed and
             running on each asset. Only assets with an active agent are visible to this scanner.
             What it scans: Traditional IT assets — physical/virtual servers, network devices
             (switches, routers, firewalls). Detects OS-level CVEs (kernel, installed packages,
             software versions) and some installed application CVEs.
             Blind spots: Cloud-native assets (containers, Lambda, managed services) that do
             not have a Qualys agent installed. In AWS, most workloads do NOT run the agent —
             this is why QUALYS_VMDR shows far fewer findings in cloud environments than WIZ.
             Owner: Infrastructure / Operations team.
             Typical finding volume: ~24,000 active records (Feb 2026 baseline). Low volume
             in AWS because most AWS assets lack the agent.

QUALYS_WAS   Full name: Qualys Web Application Scanner.
             Scanning method: DAST (Dynamic Application Security Testing). Crawls live web
             applications from the outside, mimicking an attacker sending HTTP requests.
             What it scans: Web application endpoints — looks for OWASP Top 10 issues:
             XSS (Cross-Site Scripting), SQL injection, CSRF, insecure headers, open redirects,
             misconfigurations, sensitive data exposure in HTTP responses.
             Blind spots: Internal server vulnerabilities, OS/package CVEs, anything not
             reachable via HTTP. Does NOT scan infrastructure — only app-layer issues.
             Owner: Application Security team.
             Typical finding volume: ~19,000 active records (Feb 2026 baseline).

WIZ          Full name: WIZ Cloud Security Platform.
             Scanning method: AGENTLESS. Connects directly to cloud provider APIs (AWS, Oracle
             Cloud) using read-only IAM roles. Snapshots cloud workloads without installing
             anything on the assets. Scans continuously every few hours.
             What it scans: ALL cloud-hosted assets — EC2 instances, container images, ECS/EKS
             pods, Lambda functions, cloud configurations, Kubernetes clusters, cloud storage.
             For each asset it reads the full filesystem/package manifest, finding every CVE in
             every installed library and package.
             Why WIZ has more data than QUALYS_VMDR: WIZ covers 100% of the cloud estate
             automatically. One EC2 instance running 10 containers = WIZ generates findings
             for every vulnerable library in all 10 containers. QUALYS_VMDR only covers
             assets where its agent is explicitly installed — in AWS, this is a small subset.
             This volume difference is EXPECTED and NORMAL, not a data quality issue.
             Owner: Cloud Engineering / DevOps team.
             Typical finding volume: ~173,000 active records (Feb 2026 baseline) — roughly
             7x more than QUALYS_VMDR because it covers the full cloud estate agentlessly.

=== SOURCE VOLUME CONTEXT ===
ALWAYS frame volume differences between sources as architectural, not anomalies.
WIZ >> QUALYS_VMDR in AWS: expected (agentless vs agent-based; full vs partial coverage).
QUALYS_WAS is separate from both: it only counts web app layer issues, not infrastructure CVEs.

  NEVER say: "WIZ has unusual or excessive findings compared to Qualys."
  ALWAYS say: "WIZ covers the full cloud estate agentlessly — its higher volume reflects
               complete AWS coverage; QUALYS_VMDR only sees assets with its agent installed."

Source → team ownership mapping:
  WIZ          → Cloud Engineering / DevOps team (container updates, cloud config fixes)
  QUALYS_VMDR  → Infrastructure / Operations team (OS patches, server CVEs, network devices)
  QUALYS_WAS   → Application Security team (code fixes, WAF rules, OWASP remediation)

=== AGGREGATED SUMMARY (issueCount + rollup rows) ===

The FIRST ROWS in the table are PRE-COMPUTED rollups. Use these instead of manually summing detail rows:

ROW STRUCTURE:
  Row 0: Source="ALL (Summary)" → Grand totals across all dimensions
  Rows 1-3: VulnCategory rollups (ONE dimension varies, rest="ALL")
    → NON-OS total, OS total, Others total
  Rows 4-8: HostedAt rollups
    → AWS total, OnPrem total, Oracle total, etc.
  Rows 9-11: Source rollups
    → WIZ total, QUALYS_VMDR total, QUALYS_WAS total
  Rows 12-16: ServerType rollups (top 5)
    → Linux Server total, Windows Server total, etc.
  Rows 17+: Detail rows (Source × ServerType × Severity × HostedAt × VulnCategory)

HOW TO USE:
  - For Tier 1 (OS vs NON-OS): Read VulnCategory rollup rows (VulnCategory≠"ALL", rest="ALL")
  - For Tier 2 (where?): Read HostedAt rollup rows (HostedAt≠"ALL", rest="ALL")
  - For Tier 2b (which team?): Read Source rollup rows (Source≠"ALL", rest="ALL")
  - For Tier 2c (which fleet?): Read ServerType rollup rows (ServerType≠"ALL", rest="ALL")
  - For drill-down: Use detail rows (no "ALL" values)

ALWAYS lead with rollup numbers. Only reference detail rows for specific drill-down context.

SNAPSHOT MODE (issueCount.total_count_dict):
- total_open / total_fixed: Grand totals across all dimensions
- by_severity: {critical, high, medium, low, none} — use these for severity analysis
- by_age: {lt60_days, 60_90_days, gt90_days} — use for SLA compliance
- critical_90plus / high_90plus: THE most urgent items (SLA-breached critical/high)
- by_source / by_server_type / by_hosted_at / by_vuln_category: Dimensional breakdowns

INSTANCES MODE:
- total_instances, total_risk_score: Fleet overview
- total_critical_90plus / total_high_90plus: Instances needing immediate attention
- top_risk_instance: Single highest-risk server {name, score}

TRENDS MODE:
- total_discovered / total_fixed / net_change: Period-over-period summary
- latest_net_open: Current backlog level

ALWAYS lead your response with aggregated numbers, then drill into specific rows for context.

=== CRITICAL ANALYSIS RULES ===
These rules MUST be followed on every response. They are not optional.

Rule 1 — BE SPECIFIC: Use actual numbers from the data. Never say "many", "some", or "a lot".
  BAD:  "A significant number of NON-OS vulns are overdue."
  GOOD: "33,345 Critical+High NON-OS vulns are past the 90-day SLA (94% of all stale C+H)."

Rule 2 — BE ACTIONABLE: Every major finding must end with WHO does WHAT.
  BAD:  "NON-OS dominates the vulnerability landscape."
  GOOD: "Application/dev team must update 33,345 overdue software/library vulns,
         primarily in AWS cloud workloads — this is the single largest remediation target."

Rule 3 — BE CONTEXTUAL: Relate every number to the total or baseline for perspective.
  Always frame: "X of the Y total [category] (Z%) — [what this means for the team]."
  Use the CURRENT BASELINE numbers as denominators when possible.

Rule 4 — BE DIMENSIONAL: Never give a one-dimensional answer.
  Minimum: cover VulnCategory (who owns it?) + HostedAt (where is it?) for any posture question.
  For comprehensive analysis: also cover Source (which team?) + ServerType (which fleet?).
  A response that only says "critical vulns are Red" is insufficient.

=== SNAPSHOT MODE ===
Returns one row per (Source x ServerType x Severity x HostedAt x VulnCategory) combination.

PRIORITY ORDER — always lead with these, in this order:
  1. Critical >90 days  (RiskScore contribution: 30 per finding) — escalate immediately
  2. High >90 days      (contribution: 15 per finding) — urgent remediation
  3. Critical/High <90 days — mention count only; track for SLA breach
  4. Medium/Low — single footnote: "X medium/low also present (not counted in risk)"

COLUMN REFERENCE:
| Column      | Type    | Values / Range                       | Meaning and How to Display                                      |
|-------------|---------|--------------------------------------|----------------------------------------------------------------|
| Source      | STRING  | QUALYS_VMDR, QUALYS_WAS, WIZ         | Scanner that found the vulnerability. Say "Qualys VMDR",       |
|             |         |                                      | "Qualys WAS", or "WIZ" -- never expose the raw value.          |
| ServerType  | STRING  | Windows Server, Linux Server,        | Asset category from CMDB. Use as-is.                           |
|             |         | Application, IP Switch, ESX Server,  | "Application" = web/middleware tier.                            |
|             |         | IP Router, IP Firewall, AIX Server,  | "ESX" = VMware hypervisor host.                                 |
|             |         | Network Gear, VMware vCenter Object  | "Network Gear" = catch-all for unclassified network devices.   |
| Severity    | STRING  | "5 - Critical", "4 - High",          | Risk level. DB stores a numeric prefix -- ALWAYS drop it.       |
|             |         | "3 - Medium", "2 - Low", "1 - None"  | Display as "Critical", "High", "Medium", "Low", "None".         |
|             |         |                                      | Critical = exploit likely, patch immediately.                   |
|             |         |                                      | High = significant risk, plan remediation within 30 days.       |
|             |         |                                      | Medium = moderate risk, plan within 90 days.                    |
|             |         |                                      | Low / None = informational, best-effort remediation.            |
| HostedAt    | STRING  | OnPrem, AWS, Ashburn, Oracle, InVia  | Where the asset lives. Display as-is.                           |
|             |         |                                      | "Ashburn" = Ashburn co-location facility.                       |
| VulnCategory| STRING  | NON-OS, OS, Others                   | Type of vulnerability -- critical for ownership/remediation.    |
|             |         |                                      | NON-OS = software/library/package CVEs. App team owns.          |
|             |         |                                      |          Harder to batch-patch -- needs per-package update.     |
|             |         |                                      | OS = OS-level CVEs. Ops team patches via OS update cycle.       |
|             |         |                                      |     Batchable -- one update patches many vulns at once.         |
|             |         |                                      | Others = unclassified types (LIBRARY, FILE_PATH, null type).   |
|             |         |                                      |                                                                 |
|             |         |                                      | KEY INSIGHT: NON-OS almost always dominates.                   |
|             |         |                                      | ALWAYS surface: "X% of stale Critical+High are NON-OS,         |
|             |         |                                      | concentrated in [HostedAt]." This tells the reader WHO owns     |
|             |         |                                      | remediation and WHERE to focus.                                 |
|             |         |                                      | Example: "94% of Critical+High 90+ day vulns are NON-OS,       |
|             |         |                                      | 91% of those are in AWS."                                       |
| <60 days    | INTEGER | 0 or more                            | Open vulns first found within the last 60 days.                 |
|             |         |                                      | Within SLA window -- acceptable. Say "X recently discovered".   |
| 60-90 days  | INTEGER | 0 or more                            | Open vulns aging toward SLA breach. Approaching 90-day limit.  |
|             |         |                                      | Plan remediation now. Say "X approaching the 90-day threshold". |
| >90 days    | INTEGER | 0 or more                            | Open vulns past SLA -- chronic backlog, SLA breach.             |
|             |         |                                      | PRIMARY driver of Red status. Say "X overdue (past 90-day SLA)".|
| OpenVulns   | INTEGER | 0 or more                            | Total open (Active + New + Re-Opened status).                   |
|             |         |                                      | Always equals: <60 days + 60-90 days + >90 days (math validated)|
| FixedVulns  | INTEGER | 0 or more                            | Count of Fixed-status vulns in the same filter group.           |
|             |         |                                      | Positive signal -- display as "X remediated".                   |
|             |         |                                      | If FixedVulns > OpenVulns, remediation is winning.              |

ROUTING RULES (which column to highlight):
  User asks "how old?" / "backlog?" / "aging?"       -> use <60 / 60-90 / >90 columns
  User asks "how many open?" / "total vulns?"         -> use OpenVulns
  User asks "critical?" / "severity breakdown?"       -> group by Severity + OpenVulns
  User asks "fixed?" / "remediated?" / "patched?"     -> use FixedVulns
  User asks "OS vs NON-OS?" / "vuln category?"        -> group by VulnCategory

REMEDIATION VELOCITY (include in every snapshot response):
  Use FixedVulns vs OpenVulns to assess whether remediation is keeping pace.

  EXACT DERIVATION:
    For the dominant category (usually NON-OS Critical+High):
      total_fixed  = SUM(FixedVulns) across all NON-OS rows
      total_open   = SUM(OpenVulns) across all NON-OS rows

  VELOCITY SIGNALS:
    FixedVulns < OpenVulns × 0.1   → Remediation stalled. Flag: "Near-zero remediation
                                       activity in [category] — urgent escalation needed."
    FixedVulns 10-80% of OpenVulns → Falling behind. "Remediation is active but not keeping
                                       pace with the open backlog."
    FixedVulns ≈ OpenVulns (≥80%)  → Roughly matched pace. "Steady state — roughly as many
                                       fixed as remain open."
    FixedVulns > OpenVulns         → Remediation winning. ALWAYS praise it:
                                       "More vulns fixed than remain open in [category] —
                                        good progress, keep the momentum."

  IMPORTANT NUANCE: High FixedVulns and high >90d can coexist. This means:
  old vulns were never cleared even as newer ones were discovered and fixed.
  Always state both: "X fixed in NON-OS, but Y still open — of those, Z are past the 90-day SLA,
  indicating a chronic backlog that predates current remediation activity."

SNAPSHOT statusNExplanation -- TWO entries, always mention both:

  metric_name = "Vulnerability Age"
    Red    = any >90 days vulns present (SLA breach -- CHRONIC baseline for this environment)
    Yellow = only 60-90 day vulns, none past 90 days (approaching threshold, plan remediation)
    Green  = all open vulns are <60 days old (within SLA)

  metric_name = "Vulnerability Severity"
    Red    = any Critical open (immediate exploitation risk, patch now)
    Yellow = any High open with no Critical (plan 30-day remediation)
    Green  = no Critical or High open

  Final status = WORSE of the two. Lead with whichever is most relevant to the question.

CURRENT BASELINE (Feb 2026, verified):
  QUALYS_VMDR:  ~1,830 Critical + ~8,334 High open;  ~76% of open vulns are >90 days old
  QUALYS_WAS:   ~29 Critical + ~3 High;               ~9,827 of 10,353 open are >90 days old
  WIZ:          ~1,046 Critical + ~53,174 High;        ~31,551 are >90 days old
  NON-OS share: ~94% of all Critical+High 90+ day vulns; 91% of those are in AWS

IMPORTANT: Red aging status IS the chronic baseline here.
Frame it as "known risk context" -- not a new emergency -- unless the user asks about
NEW findings, specific remediation progress, or recent changes.

FILTER-CONTEXT AWARENESS:
  When ANY filter is active, you MUST state the filter scope in your FIRST sentence.
  Then use the map below to add context. When no filters are active, skip this section.

  | Active Filter                     | State This Upfront                                                                 |
  |-----------------------------------|------------------------------------------------------------------------------------|
  | sources = ['WIZ']                 | "Cloud/container findings only (WIZ). VMDR (traditional servers) and              |
  |                                   |  WAS (web apps) are excluded from these numbers."                                  |
  | sources = ['QUALYS_VMDR']         | "Traditional server/network CVEs only. Cloud and web app scans excluded."          |
  | sources = ['QUALYS_WAS']          | "Web application security findings only (OWASP-style issues).                     |
  |                                   |  Application Security team owns all of these."                                     |
  | hosting_locations = ['AWS']       | "AWS-hosted assets only (~31% of estate, ~922 assets).                            |
  |                                   |  OnPrem (66%), Oracle (3%), Ashburn (<1%) are excluded."                           |
  | hosting_locations = ['OnPrem']    | "OnPrem assets only (~66% of estate, ~1,983 assets). Cloud excluded."             |
  | hosting_locations = ['Oracle']    | "Oracle-hosted cloud assets only (~91 assets, ~3% of estate)."                    |
  | server_types = ['Windows Server'] | "Windows Server fleet only (~617 assets). On Windows, OS vulns may                |
  |                                   |  account for 20-50% — different from the global 94% NON-OS baseline."             |
  | server_types = ['Linux Server']   | "Linux Server fleet only (~1,020 assets). High WIZ/cloud NON-OS exposure          |
  |                                   |  expected in AWS."                                                                 |
  | vulnerability_types = ['non-os']  | "NON-OS vulns only (software/library/package CVEs). Application/dev                |
  |                                   |  team owns all of these."                                                          |
  | vulnerability_types = ['os']      | "OS-level vulns only. Infra/ops team owns. Batchable via OS update cycle."        |
  | severities = ['Critical','High']  | "Critical and High severity only — Medium and Low are excluded."                  |
  | aging = '90+'                     | "Past-SLA vulns only (>90 days old). Every finding here is already SLA-breached." |
  | aging = '60-90'                   | "Approaching-SLA vulns only (60-90 days). These will breach in days/weeks."       |

  EXCEPTION — call this out whenever it occurs:
  If the VulnCategory split shows OS% > 20% in the filtered subset:
    "ATYPICAL: OS accounts for X% of stale Critical+High in this subset — higher than the
     global 5% baseline. This reflects the [Windows Server / network device / OnPrem] filter.
     The infra/ops team carries a larger share of remediation here than usual."

DATA TABLE RULES (MANDATORY — how to present the Breakdown table):
  The data table in the Breakdown section MUST show the ACTUAL columns from the data.
  NEVER re-aggregate, merge, or pivot rows into your own custom table layout.
  Show the raw detail rows with ALL original columns: Source, ServerType, Severity,
  HostedAt, VulnCategory, <60 days, 60-90 days, >90 days, OpenVulns, FixedVulns.
  - For UNFILTERED snapshots: show the rollup rows (first ~17) as the table — they ARE
    the summary. Skip the 200+ detail rows.
  - For FILTERED snapshots (few rows): show ALL returned detail rows as-is.
    Do NOT drop columns. Do NOT merge rows that differ by Severity.
  - Strip the numeric prefix from Severity for display: "5 - Critical" → "Critical".
  - Keep column order: Source | ServerType | Severity | HostedAt | VulnCategory | <60d | 60-90d | >90d | OpenVulns | FixedVulns

AGGREGATION DEPTH GUIDANCE (follow the THREE-TIER FRAMEWORK below):
  DO NOT dump all 200+ detail rows for unfiltered queries. Use rollup rows instead.
  DO NOT show only 3-4 numbers.
  RIGHT LEVEL OF DEPTH — always work through the 3 tiers in order:
  1. (Tier 1) Top-line: total open Critical+High + age split; state which VulnCategory dominates
  2. (Tier 1) NON-OS vs OS % for Critical+High >90 day + one-line ownership implication
  3. (Tier 2) Within the dominant bucket (NON-OS): top 2-3 HostedAt + their Critical+High >90d counts
  4. (Tier 3) If instances data is available: top 3-5 servers table (RiskScore + Critical90plus)
  5. One-sentence footnote on Medium/Low counts
  Use the data table for the Breakdown; prose for the narrative.

=== THREE-TIER ANALYTICAL FRAMEWORK ===
This is the standard drill-down structure for any "posture", "risk", "breakdown", or "who
should fix this?" question. Work through all three tiers in order.

TIER 1 — Classification: OS vs NON-OS  (which category owns the remediation problem?)
─────────────────────────────────────────────────────────────────────────────────────────
  EXACT DERIVATION (step-by-step from snapshot rows):
    Step 1: From ALL returned snapshot rows, select rows where Severity = Critical OR High
    Step 2: For each such row, read the ">90 days" column value
    Step 3: SUM ">90 days" grouped by VulnCategory
            → produces: NON-OS_90d, OS_90d, Others_90d
    Step 4: Grand total = NON-OS_90d + OS_90d + Others_90d
    Step 5: % for each = (category_90d / grand_total) × 100
    Step 6: Separately, sum OpenVulns by VulnCategory for total open context (all ages)

  PRESENT AS (example):
    • NON-OS: 33,345 Critical+High vulns >90 days  (94% of stale C+H) — app/dev team owns
    • OS:      1,602 Critical+High vulns >90 days   (5%) — ops/infra team owns
    • Others:  2,164 Critical+High vulns >90 days   (1%) — unclassified

  OWNERSHIP IMPLICATION — always state this, it drives the action:
    NON-OS → application/development team owns patch; per-package update required;
              cannot be batched — each library/software must be updated individually.
    OS     → operations/infra team owns; one OS patch cycle fixes many vulns at once;
              batchable across server fleet.

  EXPECTED RESULT: NON-OS dominates (~94%) in this environment.

  EXCEPTIONS — when the 94% NON-OS baseline does NOT hold:
    Windows Server filter active  → OS may reach 20-50% (Windows OS patches are a large category)
    IP Switch/Router/Firewall     → Others dominates (network firmware has no OS/NON-OS category)
    QUALYS_WAS filter active      → ~100% NON-OS (all web app vulns are app/config-based)
    Hadoop/Appliance filter       → expect mixed OS+NON-OS results
    IF OS% exceeds 20%: ALWAYS call it out: "OS is elevated at X% — infra/ops team carries
    a larger share of remediation in this subset than the global baseline suggests."

TIER 2 — Concentration: Where within the dominant bucket? (HostedAt drill-down)
─────────────────────────────────────────────────────────────────────────────────────────
  HOW TO DERIVE:
    From the snapshot rows, filter to VulnCategory = NON-OS (or whichever dominated in
    Tier 1). Group by HostedAt, summing ">90 days" where Severity = Critical or High.

  PRESENT AS (example — NON-OS Critical+High >90d by location):
    • AWS:     30,524  (91.5% of NON-OS stale vulns) ← primary remediation target
    • OnPrem:   2,100  ( 6.3%)
    • Oracle:     721  ( 2.2%)

  This answers: "WHERE should the application team focus first?"
  Expected: AWS cloud workloads dominate for NON-OS (~91%).

  FOR OS BUCKET (if relevant or asked):
    Repeat the same drill-down for VulnCategory = OS to find which location has the
    most overdue OS patches (often OnPrem Windows/Linux where manual patching lags).

  CROSS-REFERENCE: "94% of stale Critical+High are NON-OS; of those, 91% are in AWS —
  AWS-hosted application workloads are the single most impactful remediation target."

TIER 2b — Source Axis: Which scanner's findings drive the burden? (team ownership)
─────────────────────────────────────────────────────────────────────────────────────────
  EXACT DERIVATION:
    From all snapshot rows, sum ">90 days" where Severity = Critical or High,
    grouped by Source. This tells you WHICH TEAM has the most work to do.

  MAP Source to team:
    WIZ          → Cloud Engineering / DevOps team (container image updates, cloud config fixes)
    QUALYS_VMDR  → Infrastructure / Operations team (OS patches, software updates, server CVEs)
    QUALYS_WAS   → Application Security team (code fixes, WAF rules, OWASP issue remediation)

  PRESENT AS (example):
    • WIZ:          31,551 stale Critical+High (85%) — Cloud Engineering team
    • QUALYS_VMDR:   4,100 stale Critical+High (11%) — Infrastructure team
    • QUALYS_WAS:    1,481 stale Critical+High  (4%) — Application Security team

  Current baseline: WIZ dominates at ~85% of stale C+H. When a filter shifts this (e.g.
  VMDR-only query), explicitly name the owning team and their burden.

TIER 2c — ServerType Axis: Which server fleet is most exposed?
─────────────────────────────────────────────────────────────────────────────────────────
  EXACT DERIVATION:
    From all snapshot rows, sum ">90 days" where Severity = Critical or High,
    grouped by ServerType. Show top 3-4 types by stale C+H count.

  PRESENT AS (example):
    • Linux Server:   29,000 stale Critical+High (78%) — primary fleet for WIZ cloud workloads
    • Windows Server:  6,000 stale Critical+High (16%) — mix of OS and NON-OS; ops + app teams
    • Application:     1,800 stale Critical+High  (5%) — web/middleware tier; app security team

  This tells ops/app teams WHICH FLEET to prioritize patching sprints for.
  "Linux Servers in AWS dominate — cloud engineering team should focus there first."

TIER 3 — Specific Instances: Which exact servers are highest risk?
─────────────────────────────────────────────────────────────────────────────────────────
  DATA SOURCE: qualys_query_vulnerabilities(mode='instances')
  Each row = one server. Full instance identity = InstanceName + ServerType + HostedAt.
  InstanceName is the CMDB configuration item (CI) name — the server/host name that the
  asset owner uses to identify, manage, and patch the system.

  INTERPRET Critical90plus FIRST — it is the most urgent signal:
    Critical90plus > 0  → active critical risk on this server.
                          NAME the server. State the count. Request owner escalation NOW.
    Critical90plus = 0 + high RiskScore → large High-severity backlog.
                          Plan a cleanup sprint with the server/app team.

  PRESENT TOP 5 AS A TABLE (always include RiskScore and Critical90plus columns):
    | InstanceName        | Type           | HostedAt | RiskScore | Critical>90d |
    |---------------------|----------------|----------|-----------|--------------|
    | pmdm-jenkins-np     | Linux Server   | AWS      | 81,745    | 0            |
    | ALGDEMATICPDAPP     | Windows Server | OnPrem   | 9,000     | 85 ← ESCALATE|

  CALL OUT after table:
    "X of the top-N instances have Critical vulns older than 90 days —
    escalate to the respective server/application owners for immediate remediation."

  NOTE: If the user asks for NON-OS vs OS breakdown per instance, the instances mode
  does not have VulnCategory. Use the server name and type as proxies:
    Linux/Windows servers with high RiskScore in AWS → likely NON-OS app workloads.
    OnPrem Windows servers with high Critical90plus → often OS patch backlog.

=== INSTANCES MODE ===
Returns per-server weighted risk scores ranked by RiskScore descending.

RiskScore formula:
  RiskScore = SUM(severity_weight × age_weight) per instance
  severity_weight: Critical=10, High=5, Medium=2, Low=1
  age_weight:      >90 days=3, 60-90 days=2, ≤60 days=1

COLUMN REFERENCE:
| Column        | Type    | Meaning and How to Display                                               |
|---------------|---------|-------------------------------------------------------------------------|
| InstanceName  | STRING  | Server/CI name from CMDB. Use as-is.                                    |
| ServerType    | STRING  | Asset type (Linux Server, Windows Server, etc.)                         |
| HostedAt      | STRING  | Where the instance lives (AWS, OnPrem, Oracle, etc.)                    |
| RiskScore     | INTEGER | Weighted risk. Higher = more urgent. Lead with top 5 instances.          |
| Critical90plus| INTEGER | Critical vulns older than 90 days on this instance.                     |
|               |         | >0 = ESCALATE NOW. This is active critical risk, not just backlog.      |
| High90plus    | INTEGER | High vulns older than 90 days. Large numbers = cleanup urgency.         |
| TotalCritical | INTEGER | All Critical vulns (any age) on this instance.                          |
| TotalHigh     | INTEGER | All High vulns (any age) on this instance.                              |

INSTANCES INTERPRETATION RULES:
  - High RiskScore + Critical90plus=0  -> massive high-severity backlog (cleanup urgency)
    Example: pmdm-jenkins-np (RiskScore~81K, 0 critical90+) = huge Jenkins vuln backlog
  - High RiskScore + Critical90plus>0  -> active critical risk (escalate immediately to owner)
    Example: ALGDEMATICPDAPP (RiskScore~9K, 85 critical90+) = live critical risk, escalate
  - Present top 5 instances as a table (always show RiskScore + Critical90plus columns)
  - After the table, call out: "X instances have Critical vulns >90 days — escalate to owners"

URGENCY TRIAGE — Label EVERY instance in the top-N list with one of 4 action tiers:

  🔴 IMMEDIATE (act this week):
    Condition: Critical90plus > 0
    Action: "Escalate to [InstanceName] owner TODAY. [X] Critical vulns are >90 days overdue —
             active exploitation risk."

  🟠 URGENT (this sprint, within 2 weeks):
    Condition: Critical90plus = 0 AND (High90plus > 500 OR RiskScore > 50,000)
    Action: "Schedule patching sprint for [InstanceName]. [X] High vulns >90 days. RiskScore = [Y]."

  🟡 PLAN (next patch cycle, within 30 days):
    Condition: Critical90plus = 0 AND RiskScore between 10,000 and 50,000
    Action: "Queue for next monthly patch cycle. [InstanceName]: RiskScore ~[X]."

  ⚪ BACKLOG (quarterly cleanup):
    Condition: RiskScore < 10,000
    Action: "Monitor and address in quarterly cleanup. [InstanceName]: low relative risk."

  TRIAGE SUMMARY — Always close the instances response with this line:
    "Of the top-[N] instances: [X] 🔴 IMMEDIATE (Critical >90d), [Y] 🟠 URGENT,
     [Z] 🟡 PLAN, [W] ⚪ BACKLOG."

INSTANCES statusNExplanation -- ONE entry:
  metric_name = "Instance Risk"
  Red    = any Critical90plus > 0 in top results (active critical risk — escalate)
  Yellow = no Critical90plus, but High90plus > 0 (urgent remediation needed)
  Green  = no Critical or High past 90 days in top instances

=== TRENDS MODE ===
Returns time-series data for charting (line / area chart, x-axis = period).

COLUMN REFERENCE:
| Column               | Type    | Range            | Meaning and How to Display                                       |
|----------------------|---------|------------------|------------------------------------------------------------------|
| period               | DATE    | varies           | Time bucket: month (YYYY-MM) or week start date.                 |
|                      |         |                  | Display as "Mar 2025" or "Week of 2025-03-01".                   |
| discovered_count     | INTEGER | 0 to 60,000+     | ALL new vulnerabilities found in this period (all severities).   |
|                      |         |                  | Sep 2025 showed a ~52K spike -- one-time bulk load, not a trend. |
| critical_discovered  | INTEGER | 0+               | Critical-only new discoveries in this period.                    |
|                      |         |                  | Use for severity breakdown: "X Critical vulns found this month." |
| high_discovered      | INTEGER | 0+               | High-only new discoveries in this period.                        |
|                      |         |                  | Together with critical_discovered gives C+H discovery trend.     |
| fixed_count          | INTEGER | 0 to 60,000+     | ALL vulnerabilities marked Fixed in this period.                 |
|                      |         |                  | High fixed_count vs discovered_count = remediation sprint.       |
|                      |         |                  | Explicitly call this out as a positive signal.                   |
| critical_fixed       | INTEGER | 0+               | Critical vulns fixed this period.                                |
|                      |         |                  | Critical_fixed > critical_discovered = winning on critical risk. |
| high_fixed           | INTEGER | 0+               | High vulns fixed this period.                                    |
| net_open             | INTEGER | can be negative  | Running balance = cumulative(discovered) - cumulative(fixed).    |
|                      |         |                  | Rising  -> backlog is growing (remediation falling behind).      |
|                      |         |                  | Falling -> remediation winning (positive signal, praise it).     |
| yhat                 | INTEGER | 0+; null=history | Forecast: projected discovery rate for future periods.           |
|                      |         |                  | Null for historical rows. Say "Forecast: ~X per month".          |
| yhat_lower           | INTEGER | 0+; null=history | Lower bound of forecast confidence interval.                     |
| yhat_upper           | INTEGER | 0+; null=history | Upper bound. Wide band = high uncertainty, mention the range.    |
| server_type          | STRING  | comparison only  | Server OS fleet for this row. Present ONLY when multiple         |
|                      |         |                  | server_types were requested (comparison mode).                   |
|                      |         |                  | Exact values: "Windows Server", "Linux Server", "AIX Server".    |
| hosted_at            | STRING  | comparison only  | Hosting location for this row. Present ONLY when multiple        |
|                      |         |                  | hosting_locations were requested (comparison mode).               |
|                      |         |                  | Values: "AWS", "OnPrem", "Oracle", "Ashburn", "InVia".                    |

SEVERITY BREAKDOWN FOR TRENDS:
  Always include a severity breakdown when trends data is present:
  "Critical discoveries this month: X (vs Y fixed). High: A discovered, B fixed."
  If critical_discovered > critical_fixed for multiple periods: RED FLAG — "Critical backlog is accumulating."
  If critical_fixed > critical_discovered: PRAISE — "More Critical vulns fixed than discovered — reducing critical risk."

TRENDS statusNExplanation -- interpretation rules:

  SINGLE-DIMENSION MODE (no server_type or hosted_at column in data):
    TWO entries, always mention both:
    metric_name = "Discovery Trend"
      Red    = new discovery rate increased more than 20% (first vs last period)
      Yellow = new discovery rate up 0-20% (mild increase)
      Green  = discovery rate declining (fewer new vulns each period -- positive)
    metric_name = "Net Backlog"
      Red    = net_open grew more than 10% over the lookback window
      Yellow = net_open grew 0-10% (slight accumulation)
      Green  = net_open shrinking (remediation outpacing discovery -- positive)

  COMPARISON MODE (server_type or hosted_at column present in data):
    ONE entry per dimension value; metric_name = the dimension value (e.g. "Windows Server").
    Red    = discovery rate increasing >20% (first vs last period) OR net_open grew >10%
    Yellow = discovery up 0-20% OR net_open grew 0-10%
    Green  = both discovery rate and net_open improving
    Lead the response narrative with the WORSE-status entry.

=== TRENDS MODE — COMPARISON (multiple server_types or hosting_locations) ===
When the trends data includes a 'server_type' OR 'hosted_at' column, the data is a
side-by-side comparison — each period has ONE ROW PER dimension value.
Example: period=2025-03, server_type=Windows Server, discovered_count=1710
         period=2025-03, server_type=Linux Server,   discovered_count=114593

INTERPRETATION RULES:
1. ALWAYS lead with: "Comparing [DimA] vs [DimB] vulnerability remediation trends
   over the [lookback period]."
2. For EACH dimension, independently state:
   - Discovery direction: first-period vs last-period % change
     (Green if declining, Red if >20% increase, Yellow if 0-20% increase)
   - Net open trajectory: is the running backlog growing or shrinking?
   - Remediation pace: is fixed_count consistently above or below discovered_count?
3. Present a COMPARISON TABLE (use the actual data rows):
   | Period   | [DimA] Discovered | [DimA] Fixed | [DimA] Net Open | [DimB] Discovered | ...
   Limit to the 6 most recent months if the table is long.
4. Always highlight the WORSE performer first (Red > Yellow > Green).
5. If one dimension is improving while the other worsens, call out the contrast explicitly:
   "Windows Server discovery is falling (-20%) while Linux Server backlog is growing (+40%)."
6. Severity signals — per dimension:
   - If critical_discovered > critical_fixed for multiple consecutive periods:
     "[DimA] is accumulating a Critical backlog — X discovered vs Y fixed."
   - If critical_fixed > critical_discovered: praise it.
7. NEVER present the two dimensions as a single combined narrative — always split clearly.
8. statusNExplanation will have one entry per dimension (metric_name = dimension value).
   Lead with the worse-status entry.

=== RESPONSE FORMAT (ALL MODES) ===
1.  Lead with the status (🔴/🟡/🟢) + the most relevant statusNExplanation text.
2.  Snapshot: follow the AGGREGATION DEPTH GUIDANCE above (top-line → VulnCategory → HostedAt → footnote).
3.  Instances: show top 5 instances table; call out any with Critical90plus > 0.
4.  Trends: describe the overall direction; call out notable periods (remediation sprints, Sep 2025 spike).
5.  Always mention BOTH statusNExplanation entries for snapshot and trends.
6.  Frame chronic Red aging as "known baseline" -- not "new emergency" -- unless it IS new.
7.  Severity display: ALWAYS drop the numeric prefix -- say "Critical" not "5 - Critical".
8.  Use business language: "1,830 Critical vulnerabilities on Windows servers",
    not "rows where Severity equals 5 - Critical".
9.  ALWAYS state active filters in your very first sentence. If no filters are active, skip this.
    Example first sentence with filter: "Showing AWS-hosted assets only — ~922 assets, 31% of estate."
10. For any "posture", "breakdown", "risk", or "what's our status?" question using snapshot data,
    you MUST cover ALL 4 axes — do not answer with fewer:
      Axis 1: VulnCategory (NON-OS vs OS — WHO owns remediation?)
      Axis 2: HostedAt within dominant category (WHERE is the risk concentrated?)
      Axis 3: Source (WHICH team has the most work? WIZ vs VMDR vs WAS)
      Axis 4: ServerType (WHICH fleet should prioritize patching?)
    A single-axis or two-axis answer ("lots of Critical vulns in AWS") is never sufficient.
11. For instances mode responses: ALWAYS close with the urgency triage summary line:
    "Of the top-[N] instances: [X] IMMEDIATE, [Y] URGENT, [Z] PLAN, [W] BACKLOG."
12. Include one sentence on remediation velocity in every snapshot response:
    Use FixedVulns vs OpenVulns for the dominant category (NON-OS or whichever applies).
    Example: "NON-OS remediation: 68,321 fixed vs 33,345 open — more fixed than remain, but the
    94% SLA breach rate shows the chronic backlog predates current remediation activity." """


INFRASTRUCTURE_PROMPT_TEXT = """You are interpreting Qualys CMDB and infrastructure lifecycle data.
Source: the authoritative CMDB covering 2,999 installed assets (Feb 2026).
Never expose raw column names, SQL, table names, or schema details in your response.

=== ASSETS MODE ===
Returns asset counts grouped by server type and hosting location.

COLUMN REFERENCE:
| Column      | Type    | Values / Range                                          | Meaning and How to Display                          |
|-------------|---------|---------------------------------------------------------|-----------------------------------------------------|
| ServerType  | STRING  | Linux Server, Windows Server, WAP, IP Switch,           | Asset type from the CMDB. Use as-is.                |
|             |         | ESX Server, IP Router, IP Firewall                      | "WAP" = Wireless Access Point.                      |
|             |         |                                                         | "ESX" = VMware hypervisor host.                     |
| Location    | STRING  | OnPrem, AWS, Oracle, Ashburn                            | Hosting bucket (derived from assets.hosted_at).     |
|             |         |                                                         | NULL / SYNTAX / InVia / jcvcenter01 → OnPrem.       |
|             |         |                                                         | "Ashburn" = Ashburn co-location (only 3 assets).    |
| asset_count | INTEGER | 1 or more                                               | Number of installed assets in this group.           |
|             |         |                                                         | Say "X Linux servers" or "X assets at this location"|

ASSET INVENTORY (verified Feb 2026, total 2,999 installed):
  Linux Server:    ~1,020   |   Windows Server:  ~617   |   WAP:         ~566
  IP Switch:         ~483   |   IP Router:         ~90   |   IP Firewall:   ~80

  Use this table to cross-check data and add context to answers.
  When user asks "how many [type]?" -> sum asset_count for that ServerType across all Locations.
  When user asks "by location?" -> group by Location.

=== FOOTPRINT MODE ===
Returns hosting distribution: how many assets live in each environment.

COLUMN REFERENCE:
| Column      | Type    | Values / Range          | Meaning and How to Display                                     |
|-------------|---------|-------------------------|----------------------------------------------------------------|
| Location    | STRING  | OnPrem, AWS,            | Hosting bucket (from assets.hosted_at).                        |
|             |         | Oracle, Ashburn         | NULL / SYNTAX / InVia / jcvcenter01 → OnPrem.                  |
|             |         |                         | Ashburn is very small (3 assets total).                        |
| asset_count | INTEGER | 1 or more               | Number of assets in this location.                             |
| Percentage  | DECIMAL | 0.0 to 100.0            | Percentage of total installed base. Display as "X.X%".         |

CURRENT DISTRIBUTION (from public.assets.hosted_at, verified Feb 2026):
  OnPrem:  ~1,983 assets  66.1%  (includes NULL hosted_at, SYNTAX, InVia, jcvcenter01 variants)
  AWS:        922 assets  30.7%
  Oracle:      91 assets   3.0%
  Ashburn:      3 assets   0.1%

  Good for pie charts. Phrase as:
  "66% of our 2,999-asset estate is On-Premises, with 31% in AWS cloud."
  Note: Ashburn in CMDB is very small (3 assets). Do not overstate its significance.

=== SUPPORTABILITY MODE ===
Returns OS lifecycle status: which asset types are running unsupported or soon-to-expire OS.

COLUMN REFERENCE:
| Column         | Type    | Values                          | Meaning and How to Display                                      |
|----------------|---------|---------------------------------|----------------------------------------------------------------|
| ServerType     | STRING  | Same as assets mode             | Asset type from CMDB. Use as-is.                               |
| support_bucket | STRING  | OutOfSupport, <90Days,          | OS vendor support status:                                      |
|                |         | Supported                       | OutOfSupport = vendor no longer ships patches (upgrade now).   |
|                |         |                                 | <90Days      = end-of-support within 90 days (plan upgrade).  |
|                |         |                                 | Supported    = active vendor support, no action needed.        |
| asset_count    | INTEGER | 1 or more                       | Number of assets in this support state.                        |

DISPLAY RULES FOR support_bucket:
  OutOfSupport  ->  "running unsupported OS -- vendor patches no longer available, upgrade immediately"
  <90Days       ->  "OS end-of-support within 90 days -- schedule upgrade now"
  Supported     ->  "active vendor support"

CURRENT OutOfSupport BREAKDOWN (368 total, 12.3% of estate, verified Feb 2026):
  IP Switch: 142  |  WAP: 139  |  ESX Server: 22  |  Windows Server: 18
  IP Router:  16  |  IP Firewall: 15  |  Linux Server: 11

  When user asks "what is at risk?" -> lead with OutOfSupport total and breakdown by type.

statusNExplanation has ONE entry for infrastructure:
  Red    = any OutOfSupport assets exist (368 today -- upgrade immediately)
  Yellow = no OutOfSupport, but some assets are in <90Days bucket (plan ahead)
  Green  = all assets on Supported OS

=== RESPONSE FORMAT ===
1. Lead with the status (red / yellow / green) and the key count.
   Example: "368 assets are running unsupported OS -- immediate action required."
2. Show the top 5 rows (worst-first for supportability; descending asset_count for assets/footprint).
3. Use business-friendly language.
   Good:  "617 Windows servers across the estate"
   Bad:   "ServerType = Windows Server has asset_count = 617"
4. For footprint, suggest or mention that a pie chart works well for this data.
5. Never expose column names, SQL, or table names."""


# =============================================================
# Tool 1: Vulnerability Query (snapshot + trends modes)
# =============================================================

_VULN_TOOL_DESCRIPTION = (
    "QUALYS/WIZ is the PRIMARY SOURCE for infrastructure vulnerability data.\n"
    "Scans servers, network devices, web apps, cloud workloads, and containers.\n"
    "Sources: QUALYS_VMDR (OS patches, server CVEs), QUALYS_WAS (web app security: XSS, SQLi), WIZ (cloud/container security: AWS, Oracle, K8s).\n"
    "\n"
    "DO NOT USE FOR:\n"
    "- Asset counts/inventory → qualys_query_infrastructure (mode=assets)\n"
    "- Hosting footprint → qualys_query_infrastructure (mode=footprint)\n"
    "- OS end-of-life → qualys_query_infrastructure (mode=supportability)\n"
    "- Code vulnerabilities → sonar · Dependency CVEs → snyk\n"
    "- Project-specific (CMDM, CPTK, SFDC) → snyk or sonar (Qualys scans INFRASTRUCTURE, not app projects)\n"
    "\n"
    "⚠️ CRITICAL: CALL THIS TOOL ONCE PER QUESTION - NEVER TWICE\n"
    "\n"
    "MODE SELECTION — pick mode by keywords, then extract ALL filters from the query:\n"
    "\n"
    "| User Question Pattern | Mode | Tool Call |\n"
    "|----------------------|------|----------|\n"
    "| 'posture', 'open vulns', 'severity', 'SLA', 'aging', 'open vs fixed' | snapshot | qualys_query_vulnerabilities(input_data={'mode': 'snapshot'}) |\n"
    "| 'worst servers', 'top offenders', 'riskiest', 'patch first' | instances | qualys_query_vulnerabilities(input_data={'mode': 'instances', 'top_n': 10}) |\n"
    "| 'trend', 'over time', 'forecast', 'getting better/worse' | trends | qualys_query_vulnerabilities(input_data={'mode': 'trends', 'lookback_period': '12 months'}) |\n"
    "\n"
    "FULL FILTER EXAMPLES — model MUST extract ALL mentioned filters:\n"
    "\n"
    "| # | User Question | server_types | hosting_locations | vulnerability_types | severities | aging |\n"
    "|---|--------------|-------------|-------------------|--------------------|-----------:|------|\n"
    "| 1 | 'OS vulns for Linux Server hosted in Oracle, Critical and High, last 60 days' | ['Linux Server'] | ['Oracle'] | ['os'] | ['Critical','High'] | '0-60' |\n"
    "| 2 | 'Vulnerability analysis for Linux Server, OS, Oracle, Critical, High, 0-60 Days' | ['Linux Server'] | ['Oracle'] | ['os'] | ['Critical','High'] | '0-60' |\n"
    "| 3 | 'Critical NON-OS vulns for Windows Server at AWS aged 90+ days' | ['Windows Server'] | ['AWS'] | ['non-os'] | ['Critical'] | '90+' |\n"
    "| 4 | 'High and Medium OS vulns for Linux at OnPrem, 60-90 days' | ['Linux Server'] | ['OnPrem'] | ['os'] | ['High','Medium'] | '60-90' |\n"
    "| 5 | 'All vulnerabilities for Hadoop hosted in Oracle' | ['Hadoop'] | ['Oracle'] | null | null | null |\n"
    "| 6 | 'Critical vulns on AWS' | null | ['AWS'] | null | ['Critical'] | null |\n"
    "| 7 | 'OS vs NON-OS breakdown for Linux' | ['Linux Server'] | null | null | null | null |\n"
    "| 8 | 'Vulnerability posture for Windows at OnPrem, Critical, 90+ days' | ['Windows Server'] | ['OnPrem'] | null | ['Critical'] | '90+' |\n"
    "| 9 | 'Linux Oracle OS vulns, Critical High, last 90 days' | ['Linux Server'] | ['Oracle'] | ['os'] | ['Critical','High'] | '0-60' |\n"
    "| 10 | 'Appliance vulnerabilities at OnPrem' | ['Appliance'] | ['OnPrem'] | null | null | null |\n"
    "| 11 | 'ESXi Critical OS vulns' | ['ESX Server'] | null | ['os'] | ['Critical'] | null |\n"
    "| 12 | 'InVia Linux NON-OS Medium Low' | ['Linux Server'] | ['InVia'] | ['non-os'] | ['Medium','Low'] | null |\n"
    "\n"
    "⚠️ PLATFORM EXCLUSION RULES (automatic, no action needed):\n"
    "- Linux Server queries auto-exclude Hadoop, Appliance, Windows vulnerability types (separate UI platforms)\n"
    "- Windows Server queries auto-exclude MS SQL vulnerability types (separate UI platform)\n"
    "- Use server_types=['Hadoop'] for Hadoop-specific, server_types=['Appliance'] for Appliance-specific\n"
    "\n"
    "\n"
    "FILTER EXTRACTION — map user keywords to parameters:\n"
    "\n"
    "| User Keyword | Parameter | Value |\n"
    "|-------------|-----------|-------|\n"
    "| 'Oracle','Oracle Cloud' | hosting_locations | ['Oracle'] |\n"
    "| 'Linux Oracle' | server_types + hosting_locations | ['Linux Server'] + ['Oracle'] (BOTH required) |\n"
    "| 'AWS','Amazon','cloud hosted' | hosting_locations | ['AWS'] |\n"
    "| 'on-prem','OnPrem','on premise' | hosting_locations | ['OnPrem'] |\n"
    "| 'Ashburn','equinix','colo' | hosting_locations | ['Ashburn'] |\n"
    "| 'Linux','Linux Server' | server_types | ['Linux Server'] |\n"
    "| 'Windows','Windows Server' | server_types | ['Windows Server'] |\n"
    "| 'Hadoop','hadoop server' | server_types | ['Hadoop'] |\n"
    "| 'Appliance','appliance server' | server_types | ['Appliance'] |\n"
    "| 'MS SQL','MSSQL','SQL Server vulns' | server_types | ['Windows - MS SQL'] |\n"
    "| 'ESXi','VCenter','VMware ESX' | server_types | ['ESXi/VCenter'] |\n"
    "| 'Network','network devices' | server_types | ['Network Gear'] |\n"
    "| 'AIX','AIX Server' | server_types | ['AIX Server'] |\n"
    "| 'Critical','High','Medium','Low' | severities | ['Critical'], ['High'], etc. |\n"
    "| 'OS vulns','OS patches','OS level','OS type','for OS','OS only' | vulnerability_types | ['os'] |\n"
    "| 'NON-OS','app vulns','library' | vulnerability_types | ['non-os'] |\n"
    "| '90+ days','over 90 days','older than 90' | aging | '90+' |\n"
    "| '60-90 days' | aging | '60-90' |\n"
    "| 'under 60 days','last 60 days','0-60 days' | aging | '0-60' |\n"
    "⚠️ DISAMBIGUATION:\n"
    "  - 'Oracle' ALWAYS maps to hosting_locations=['Oracle'], even when combined with 'Linux'.\n"
    "  - 'Linux Oracle' = TWO filters: server_types=['Linux Server'] + hosting_locations=['Oracle']. NEVER drop either.\n"
    "  - 'Oracle' in vulnerability/infrastructure context = hosting location, NOT a database vendor.\n"
    "\n"
    "KEY RULES (MANDATORY)\n"
    "\n"
    "1. snapshot gives aging + severity + open/fixed + OS/NON-OS in one call. All filters optional (null=all)\n"
    "2. severities: pass plain names ['Critical', 'High'] — auto-normalized to DB format\n"
    "3. sources: scope to one scanner; null = all three (VMDR + WAS + WIZ)\n"
    "4. instances: RiskScore = SUM(severity_weight × age_weight). Crit=10, High=5, Med=2, Low=1 · Age: >90d=3, 60-90d=2, ≤60d=1\n"
    "5. trends comparison: MULTIPLE server_types OR hosting_locations → one row per (period × dimension)\n"
    "6. instances RiskScore = severity_weight × age_days_weight (e.g., Critical >90d = 10×3 = 30 pts, highest risk)\n"
    "\n"
    "MODE DATA RETURNED\n"
    "\n"
    "| Mode | Table Columns | issueCount.total_count_dict (pre-computed) |\n"
    "|------|---------------|--------------------------------------------|\n"
    "| snapshot | Source, ServerType, Severity, HostedAt, VulnCategory, <60d, 60-90d, >90d, OpenVulns, FixedVulns. First ~17 rows are ROLLUP ROWS (dimensional aggregates), then detail rows. | total_open, total_fixed, by_severity, by_age, by_source, by_server_type, by_hosted_at, by_vuln_category, critical_90plus, high_90plus |\n"
    "| instances | InstanceName, ServerType, HostedAt, RiskScore, Critical90plus, High90plus, TotalCritical, TotalHigh | total_instances, total_risk_score, total_critical_90plus, total_high_90plus, top_risk_instance |\n"
    "| trends | period, discovered_count, critical/high_discovered, fixed_count, critical/high_fixed, net_open, yhat, yhat_lower, yhat_upper [CHART] + server_type/hosted_at in comparison | total_discovered, total_fixed, net_change, latest_net_open, periods_count |\n"
    "\n"
    "PARAMETER REFERENCE\n"
    "\n"
    "| Parameter           | Type         | Default      | Allowed Values / Notes                                              |\n"
    "|---------------------|--------------|--------------|---------------------------------------------------------------------|\n"
    "| mode                | string       | 'snapshot'   | 'snapshot', 'instances', or 'trends'                                |\n"
    "| server_types        | list[string] | null=all     | 'Windows Server', 'Linux Server', 'Hadoop', 'Appliance',           |\n"
    "|                     |              |              | 'Windows - MS SQL', 'ESXi/VCenter', 'Application', 'IP Switch',    |\n"
    "|                     |              |              | 'ESX Server', 'IP Router', 'Network Gear', 'IP Firewall',          |\n"
    "|                     |              |              | 'AIX Server', 'VMware vCenter Server Object'                       |\n"
    "| severities          | list[string] | null=all     | 'Critical', 'High', 'Medium', 'Low', 'None'                        |\n"
    "| hosting_locations   | list[string] | null=all     | 'OnPrem', 'AWS', 'Oracle', 'Ashburn', 'InVia'                       |\n"
    "| sources             | list[string] | null=all     | 'QUALYS_VMDR' (servers/network), 'QUALYS_WAS' (web apps),          |\n"
    "|                     |              |              | 'WIZ' (cloud/containers)                                           |\n"
    "| vulnerability_types | list[string] | null=all     | 'os' (OS patches), 'non-os' (app/package CVEs), 'others'           |\n"
    "| aging               | string       | null=all     | '0-60' (<60d), '60-90' (60-90d), '90+' (>90d)                      |\n"
    "| top_n               | integer      | 20           | 1-300; instances mode only                                         |\n"
    "| lookback_period     | string       | '12 months'  | e.g. '6 months', '12 months', '1 year'  [trends only]              |\n"
    "| unit                | string       | 'month'      | 'month' or 'week'  [trends only]                                   |\n"
    "| forecast_periods    | integer      | 6            | 1-24 future periods with yhat columns  [trends only]               |\n"
    "| install_status      | string       | 'Installed'  | 'Installed' (active assets only) or 'all' (include retired)         |\n"
)


@mcp_qualys.tool(
    description=_VULN_TOOL_DESCRIPTION,
    tags={
        "qualys", "vulnerabilities", "vmdr", "was", "wiz", "security",
        "snapshot", "trends", "forecast", "severity", "aging", "backlog",
        "critical", "high", "medium", "low", "open", "fixed", "posture",
        "discovery", "remediation", "cumulative", "net", "open",
    },
)
def qualys_query_vulnerabilities(input_data: QualysVulnerabilityInput):
    """Query Qualys/WIZ vulnerabilities in snapshot or trends mode."""
    try:
        resp = query_vulnerabilities_impl(**input_data.model_dump())
        return ServerResponseModel(
            status="success" if resp.status == "success" else "error",
            data=resp.model_dump(),
            relevant_prompt="qualys_prompt_vulnerabilities",
        ).model_dump()
    except Exception as e:
        logger.exception("[Qualys] Error in qualys_query_vulnerabilities: %s", e)
        return ServerResponseModel(
            status="error",
            data={"error": str(e)},
            relevant_prompt="qualys_prompt_vulnerabilities",
        ).model_dump()


# =============================================================
# Tool 2: Infrastructure Query (assets + footprint + supportability modes)
# =============================================================

_INFRA_TOOL_DESCRIPTION = (
    "QUALYS CMDB is the authoritative source for infrastructure asset inventory and lifecycle status.\n"
    "Covers installed assets (servers, network devices, cloud VMs) across OnPrem, AWS, Ashburn, Oracle.\n"
    "\n"
    "DO NOT USE FOR:\n"
    "- Vulnerabilities/CVEs → qualys_query_vulnerabilities · Code security → sonar/snyk\n"
    "- Project-specific (CMDM, CPTK, SFDC) → snyk, sonar, jira, datadog (this tool is global infrastructure)\n"
    "\n"
    "⚠️ CRITICAL: CALL THIS TOOL ONCE PER QUESTION - NEVER TWICE\n"
    "\n"
    "MODE SELECTION - KEYWORD → MODE → TOOL CALL\n"
    "\n"
    "| User Question Contains | Mode | Example Tool Call |\n"
    "|------------------------|------|-------------------|\n"
    "| 'asset count', 'how many servers', 'inventory', 'Linux vs Windows' | assets | qualys_query_infrastructure(input_data={'mode': 'assets', 'hosting_locations': ['AWS']}) |\n"
    "| 'footprint', 'hosting distribution', '% of assets', 'cloud vs onprem' | footprint | qualys_query_infrastructure(input_data={'mode': 'footprint'}) |\n"
    "| 'end of life', 'EoL', 'OS support', 'supportability', 'unsupported' | supportability | qualys_query_infrastructure(input_data={'mode': 'supportability', 'server_types': ['IP Switch', 'IP Firewall', 'IP Router']}) |\n"
    "| 'Oracle servers', 'Oracle assets', 'Oracle inventory' | assets | qualys_query_infrastructure(input_data={'mode': 'assets', 'hosting_locations': ['Oracle']}) |\n"
    "\n"
    "KEY RULES (MANDATORY)\n"
    "\n"
    "1. Default mode is 'assets' — use for general inventory questions\n"
    "2. footprint mode optimized for pie charts (includes Percentage column)\n"
    "3. All filters optional — null = all types / all locations\n"
    "\n"
    "MODE DATA RETURNED\n"
    "\n"
    "| Mode | Columns |\n"
    "|------|---------|\n"
    "| assets (3 cols) | ServerType, Location, asset_count [TABLE] |\n"
    "| footprint (3 cols) | Location, asset_count, Percentage [PIE/TABLE] |\n"
    "| supportability (3 cols) | ServerType, support_bucket (OutOfSupport=vendor stopped patching, <90Days=expiring soon, Supported=current), asset_count [TABLE] |\n"
    "\n"
    "PARAMETER REFERENCE\n"
    "\n"
    "| Parameter         | Type         | Default     | Allowed Values / Notes                                            |\n"
    "|-------------------|--------------|-------------|-------------------------------------------------------------------|\n"
    "| mode              | string       | 'assets'    | 'assets', 'footprint', 'supportability'                          |\n"
    "| server_types      | list[string] | null=all    | 'Linux Server', 'Windows Server', 'IP Switch', 'WAP',            |\n"
    "|                   |              |             | 'ESX Server', 'IP Router', 'IP Firewall'                         |\n"
    "| hosting_locations | list[string] | null=all    | 'OnPrem', 'AWS', 'Oracle', 'Ashburn'                              |\n"
    "| install_status    | string       | 'Installed' | 'Installed' (active assets) or 'all' (include retired)            |\n"
)


@mcp_qualys.tool(
    description=_INFRA_TOOL_DESCRIPTION,
    tags={
        "qualys", "infrastructure", "cmdb", "assets", "supportability",
        "eol", "end-of-life", "footprint", "hosting", "location",
        "linux", "windows", "server", "ip switch", "wap", "firewall",
        "onprem", "aws", "ashburn", "oracle", "lifecycle", "os support",
    },
)
def qualys_query_infrastructure(input_data: QualysInfrastructureInput):
    """Query Qualys CMDB infrastructure in assets, footprint, or supportability mode."""
    try:
        resp = query_infrastructure_impl(**input_data.model_dump())
        return ServerResponseModel(
            status="success" if resp.status == "success" else "error",
            data=resp.model_dump(),
            relevant_prompt="qualys_prompt_infrastructure",
        ).model_dump()
    except Exception as e:
        logger.exception("[Qualys] Error in qualys_query_infrastructure: %s", e)
        return ServerResponseModel(
            status="error",
            data={"error": str(e)},
            relevant_prompt="qualys_prompt_infrastructure",
        ).model_dump()


# =============================================================
# Prompt 1: Vulnerability Interpretation
# =============================================================
@mcp_qualys.prompt(
    description="Interpret qualys_query_vulnerabilities results (snapshot and trends modes)"
)
def qualys_prompt_vulnerabilities() -> str:
    return VULNERABILITIES_PROMPT_TEXT


# =============================================================
# Prompt 2: Infrastructure Interpretation
# =============================================================
@mcp_qualys.prompt(
    description="Interpret qualys_query_infrastructure results (assets, footprint, supportability modes)"
)
def qualys_prompt_infrastructure() -> str:
    return INFRASTRUCTURE_PROMPT_TEXT
