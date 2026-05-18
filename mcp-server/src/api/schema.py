from typing import Dict, List, Literal, Optional, Any
from traitlets import default
from typing_extensions import Self
from typing import Annotated
from pydantic import BaseModel, Field, HttpUrl, field_validator, model_validator, AfterValidator, ConfigDict
import time
from datetime import datetime, timezone, timedelta

ERROR_MSG_FOR_NO_VALID_PROJECTS = "No valid project found, Please check your project Name or ID"

def is_epoch_in_ms(timestamp: int) -> bool:
    """
    Determine if an epoch timestamp is in milliseconds or seconds.
    
    Args:
        timestamp: The epoch timestamp to check
        
    Returns:
        bool: True if timestamp is likely in milliseconds, False if in seconds
        
    Note:
        Uses heuristic based on current time comparison
        Threshold set to year 3000 (32503680000 seconds since epoch)
    """
    # Threshold for distinguishing ms vs s (Jan 1, 3000 in epoch seconds)
    ms_threshold = 32503680000  
    return timestamp > ms_threshold

class ProjectNameMapping (BaseModel):
    projectNames: str | List | None
    jiraJQL: Optional[str] = Field(default=None)
    synonyms: Optional[List[str]] = Field(default=None, description="List of synonyms/aliases for this project")
    matchedProjectName: Optional[str] = Field(default=None, description="The canonical project name that was matched")
    serviceNotConfigured: bool = Field(default=False, description="True if project exists but service is not configured (null in mapping)")
    projectNotFound: bool = Field(default=False, description="True if project was not found in project mapping (fuzzy match failed)")

class IssuesCountNGroup (BaseModel):
    total_count_dict: Dict[str, Any] = Field(
        default=None,
        description=(
            "Aggregated summary counts. For Qualys snapshot: total_open, total_fixed, "
            "by_severity {critical/high/medium/low/none}, by_age {lt60_days/60_90_days/gt90_days}, "
            "by_source, by_server_type, by_hosted_at, by_vuln_category, critical_90plus, high_90plus, "
            "primary_status. For instances: total_instances, total_risk_score, total_critical_90plus, "
            "total_high_90plus, top_risk_instance. For trends: total_discovered, total_fixed, "
            "net_change, latest_net_open, periods_count. For other tools: severity/priority as key and count as value."
        )
    )
    project_level_counts: Dict[str, Any] | None = Field(default=None, description="Dictionary with project IDs as key and their issue count as value")

class StatusNExplanation (BaseModel):
    status: Literal['Red', 'Yellow', 'Green', 'Unknown']
    explanation: str
    grade: Optional[Literal['A', 'B', 'C', 'D', 'E']] = Field(default=None, description="Grade of the status")
    metric_name: Optional[str] = Field(default=None)

class APIResponseModel(BaseModel):
    status: Literal['success', 'error']
    projectName_fromUser: str = Field(description="Project name or ID as provided by the user")
    projectsData: Optional[Dict] = Field(default=None, description="Project dictionaries with projectID as key and project details as value")
    totalProjectCount: int = Field(default=0, description="Total number of valid projects found")
    issueCount: Optional[IssuesCountNGroup] = Field(default=None, description="Dictionary with projectID as key and issues count as value")
    failedProjects: Optional[List[str]] = Field(default=None, description="List of project IDs that failed to retrieve data")
    errorMsg: Optional[str] = Field(default=None, description="Error message if any")
    statusNExplanation: Optional[List[StatusNExplanation]] = Field(default=None, description="Status and Explanation of the status")

class QualysResponseModel(APIResponseModel):
    projectsData: Optional[Dict[str, Any]] = Field(
        default=None,
        description="Qualys vulnerability records formatted for frontend table"
    )
    statusNExplanation: Optional[List[StatusNExplanation]] = Field(
        default=None,
        description="Age-based vulnerability status (Red/Yellow/Green) with explanation"
    )


class PromptResponseInput(BaseModel):
    enterprise_name: str = Field(default="Demo",description="Name of the enterprise or organization")
    llm_model_name: str = Field(default="gpt-4.1", description="Name of the LLM model to be used, e.g., gpt-3.5-turbo, gpt-4, etc.")

class ServerResponseModel (BaseModel):
    status: Literal['success', 'error']
    data: APIResponseModel | Any
    required_schema: Optional[Dict] = Field(default=None, description="Schema of the expected input model for the tool")
    relevant_prompt: Optional[str] = Field(default=None, description="Relevant prompt for the tool")

class DataDogLoadTimeInput(BaseModel):
    projectID: Optional[str] = Field(default=None)
    aggregationType: Literal["pc95", "pc75", "avg", "min", "max"] = Field(default='pc95', description="Aggregation type for load time, allowed values are 'pc95', 'pc75', 'avg', 'min', 'max'. The default value should be pc95 unless specified otherwise by the user")
    fromEpochTime: Optional[int] = Field(default=None, description="Start Time in epoch format, in ms")
    toEpochTime: Optional[int] = Field(default=None, description="End Time in epoch format in ms, should be grater than 'fromEpochTime'")

    model_config = ConfigDict(extra='ignore') # or 'ignore', 'allow', 'forbid

    @model_validator(mode='after')
    def check_epochtimes(self) -> Self:

        days_to_subtract = 90
        
        if self.toEpochTime is None:
            self.toEpochTime = int(time.time() * 1000)

        if self.fromEpochTime is None:
            self.fromEpochTime = self.toEpochTime - (days_to_subtract * 24 * 60 * 60 * 1000)  # 24 hours in mseconds
        
        return self

    @field_validator('fromEpochTime', mode="after")
    @classmethod
    def validate_fromEpoch(cls, v: int) -> str:

        if v:
            if is_epoch_in_ms(v):
                return v
            else:
                raise ValueError(f"fromEpochTime argument should be in miliseconds, current value provided : {v}")
            
        return v
        
    @field_validator('toEpochTime', mode="after")
    @classmethod
    def validate_toEpoch(cls, v: int) -> str:

        if v:
            if is_epoch_in_ms(v):
                return v
            else:
                raise ValueError(f"toEpochTime argument should be in miliseconds, current value provided : {v}")
            
        return v


class NaturalLanguageDatadogQueryInput(BaseModel):
    """
    Input schema for natural language Datadog queries with intelligent SQL generation.

    This schema accepts user questions in natural language (e.g., "What is the performance of CPTK?")
    and converts them to SQL queries against the application_performance_metrics table.

    Features:
    - 107-query TF-IDF cache with 70%+ hit rate (0ms LLM cost on cache hits)
    - Runtime RUM/APM ID validation (filters stale identifiers)
    - Dynamic project mapping resolution (fuzzy matching at 90% threshold)
    - 3-layer SQL validation (injection protection, result limiting, timeout)
    - Hybrid scoring: TF-IDF (70%) + keyword overlap (30%)
    """
    query: str = Field(
        description=(
            "Pass the user's complete query verbatim. DO NOT rephrase, shorten, or strip any words. "
            "The SQL Agent uses the full original question (including any project names mentioned) for accurate SQL generation."
        )
    )

    project_id: Optional[str] = Field(
        default=None,
        description=(
            "Project name or identifier mentioned by the user. "
            "Extract ANY project name from the user query and pass it here. "
            "Server will perform fuzzy matching to resolve it to canonical project identifiers. "
            "\n"
            "FORMAT RULES: "
            "• For SINGLE project: Just pass the name (e.g., 'CPTK', 'eWallet', 'Bookfairs', 'CMDM') "
            "• For MULTIPLE projects: ALWAYS use semicolon (;) to separate project names "
            "  Format: 'project1; project2; project3' "
            "\n"
            "Examples: "
            "  - User query: 'What is CPTK performance?' -> project_id='CPTK' "
            "  - User query: 'Compare eWallet vs Bookfairs latency' -> project_id='eWallet; Bookfair' "
            "  - User query: 'Snyk and Bookfair runtime' -> project_id='Snyk; Bookfair' "
            "  - User query: 'CPTK vs eWallet performance' -> project_id='CPTK; eWallet' "
            "  - User query: 'Compare CPTK, eWallet, CMDM' -> project_id='CPTK; eWallet; CMDM' "
            "  - User query: 'Show all apps' -> project_id=None "
            "\n"
            "IMPORTANT: ALWAYS use semicolon (;) separator for multiple projects! "
            "DO NOT leave this empty if user mentions a specific application name. "
            "ALWAYS extract and pass the project name(s) for better accuracy and performance."
        )
    )

    fromEpochTime: Optional[int] = Field(
        default=None,
        description="Start Time in epoch format, in ms. If not provided, defaults to 90 days ago."
    )
    toEpochTime: Optional[int] = Field(
        default=None,
        description="End Time in epoch format in ms, should be greater than 'fromEpochTime'. "
                    "If not provided, defaults to current time."
    )

    model_config = ConfigDict(extra='ignore')

    @model_validator(mode='after')
    def check_epochtimes(self) -> Self:
        """
        Set default time range to last 90 days if not provided.
        Matches DataDogLoadTimeInput behavior for consistency.
        """
        days_to_subtract = 90

        if self.toEpochTime is None:
            self.toEpochTime = int(time.time() * 1000)

        if self.fromEpochTime is None:
            self.fromEpochTime = self.toEpochTime - (days_to_subtract * 24 * 60 * 60 * 1000)

        return self

    @field_validator('fromEpochTime', mode="after")
    @classmethod
    def validate_fromEpoch(cls, v: int) -> str:
        """Validate that fromEpochTime is in milliseconds (not seconds)"""
        if v:
            if is_epoch_in_ms(v):
                return v
            else:
                raise ValueError(f"fromEpochTime argument should be in milliseconds, current value provided: {v}")

        return v

    @field_validator('toEpochTime', mode="after")
    @classmethod
    def validate_toEpoch(cls, v: int) -> str:
        """Validate that toEpochTime is in milliseconds (not seconds)"""
        if v:
            if is_epoch_in_ms(v):
                return v
            else:
                raise ValueError(f"toEpochTime argument should be in milliseconds, current value provided: {v}")

        return v


# ------------------------------
# Snyk - Natural Language Query Input (SQL Agent)
# ------------------------------
class NaturalLanguageSnykQueryInput(BaseModel):
    """
    Input schema for natural language Snyk queries with intelligent SQL generation.

    This schema accepts user questions in natural language (e.g., "How many critical vulnerabilities does CPTK have?")
    and converts them to SQL queries against the code_vulnerabilities table.

    Features:
    - 105-query TF-IDF cache with 70%+ hit rate (0ms LLM cost on cache hits)
    - Dynamic project mapping resolution (fuzzy matching at 90% threshold)
    - 3-layer SQL validation (injection protection, result limiting, timeout)
    - Hybrid scoring: TF-IDF (70%) + keyword overlap (30%)
    - Supports 103 unique vulnerability columns from Snyk data
    """
    query: str = Field(
        description=(
            "Pass the user's complete query verbatim. DO NOT rephrase, shorten, or strip any words. "
            "The SQL Agent uses the full original question (including any project names mentioned) for accurate SQL generation."
        )
    )

    project_id: Optional[str] = Field(
        default=None,
        description=(
            "Project name or identifier mentioned by the user. "
            "Extract ANY project name from the user query and pass it here. "
            "Server will perform fuzzy matching to resolve it to canonical project identifiers. "
            "\n\n"
            "KNOWN PROJECT NAMES (probable values): "
            "'Payment Portal', 'Fatpipe', 'IAM Services', 'MyDemo', 'Core Services', "
            "'State Program', 'AEM Corp', 'Enterprise', 'NWRI', 'Bookfairs US', 'Bookfairs CA', "
            "'Teachables', 'ASO', 'Stored Value', 'Classroom Magazines', 'Reading Clubs Online US', "
            "'Reading Clubs Online CA', 'CMDM', 'SFDC', 'CPTK', 'Message Bridge', 'Data Engineering', "
            "'ERP', 'Fusion', 'WMI', 'ECMS', 'PMDM', 'Royalties', and more. "
            "\n\n"
            "FORMAT RULES: "
            "• For SINGLE project: Just pass the name (e.g., 'CPTK', 'Payment Portal', 'Bookfairs US', 'CMDM') "
            "• For MULTIPLE projects: ALWAYS use semicolon (;) to separate project names "
            "  Format: 'project1; project2; project3' "
            "\n\n"
            "Examples: "
            "  - User query: 'How many CPTK vulnerabilities?' -> project_id='CPTK' "
            "  - User query: 'Compare Payment Portal vs Bookfairs security' -> project_id='Payment Portal; Bookfairs US' "
            "  - User query: 'Core Services issues' -> project_id='Core Services' "
            "  - User query: 'CPTK vs CMDM vulnerabilities' -> project_id='CPTK; CMDM' "
            "  - User query: 'Compare CPTK, Payment Portal, CMDM' -> project_id='CPTK; Payment Portal; CMDM' "
            "  - User query: 'Show all projects' -> project_id=None "
            "\n\n"
            "IMPORTANT: ALWAYS use semicolon (;) separator for multiple projects! "
            "DO NOT leave this empty if user mentions a specific application name. "
            "ALWAYS extract and pass the project name(s) for better accuracy and performance."
        )
    )

    model_config = ConfigDict(extra='ignore')


# ------------------------------
# SonarQube - Natural Language Query Input (SQL Agent)
# ------------------------------
class SonarNaturalLanguageInput(BaseModel):
    """
    Input schema for natural language SonarQube queries with intelligent SQL generation.

    This schema accepts user questions in natural language (e.g., "What is the code quality of CPTK?")
    and converts them to SQL queries against the code_quality_metrics table.

    Features:
    - 50-query TF-IDF cache with 70%+ hit rate (0ms LLM cost on cache hits)
    - Mode-based query routing (issues, vulnerabilities, ratings, default)
    - Dynamic project mapping resolution (fuzzy matching at 94% threshold)
    - Smart router for static vs LLM path decision (~300ms static vs 30-90s LLM)
    - Thresholds matching client cardRatingConfig.ts
    - Supports 14 metric types from SonarQube
    """
    query: str = Field(
        ...,
        description=(
            "Pass the user's complete query verbatim. DO NOT rephrase, shorten, or strip any words. "
            "The SQL Agent uses the full original question (including project names) for accurate SQL generation."
        )
    )

    project_id: Optional[str] = Field(
        default=None,
        description=(
            "Project name or identifier mentioned by the user.\n"
            "Extract ANY project name from the user query and pass it here.\n"
            "Server will perform fuzzy matching to resolve it to canonical project identifiers.\n"
            "\n"
            "KNOWN PROJECT NAMES:\n"
            "'CPTK', 'CMDM', 'SFDC', 'Payment Portal', 'Bookfairs US', 'Bookfairs CA',\n"
            "'AEM Corp', 'Core Services', 'NWRI', 'Teachables', 'Amazon MQ'\n"
            "\n"
            "FORMAT RULES:\n"
            "- For SINGLE project: Just pass the name (e.g., 'CPTK')\n"
            "- For MULTIPLE projects: Use semicolon separator (e.g., 'CPTK; CMDM; SFDC')\n"
            "\n"
            "Examples:\n"
            "  - 'Code quality for CPTK?' -> project_id='CPTK'\n"
            "  - 'Compare CPTK vs CMDM' -> project_id='CPTK; CMDM'\n"
            "  - 'Show all projects' -> project_id=None\n"
        )
    )

    mode: Literal["issues", "vulnerabilities", "ratings", "default"] = Field(
        "default",
        description=(
            "⚠️ CRITICAL: CALL TOOL ONCE PER QUESTION - NEVER TWICE\n"
            "\n"
            "MODE SELECTION - KEYWORD → MODE → TOOL CALL\n"
            "════════════════════════════════════════════════════════════════════════════\n"
            "| User Question Contains                 | Mode            | Example Tool Call                                    |\n"
            "|----------------------------------------|-----------------|------------------------------------------------------|\n"
            "| 'code quality', 'all metrics', 'compare'| default         | query_sonarqube_natural_language(query='code quality |\n"
            "|                                        |                 |     for CPTK', mode='default', project_id='CPTK')    |\n"
            "|----------------------------------------|-----------------|------------------------------------------------------|\n"
            "| 'bugs', 'code smells', 'technical debt'| issues          | query_sonarqube_natural_language(query='bugs in CPTK',|\n"
            "|                                        |                 |     mode='issues', project_id='CPTK')                |\n"
            "|----------------------------------------|-----------------|------------------------------------------------------|\n"
            "| 'rating', 'coverage', 'duplication'    | ratings         | query_sonarqube_natural_language(query='coverage for |\n"
            "|                                        |                 |     CPTK', mode='ratings', project_id='CPTK')        |\n"
            "|----------------------------------------|-----------------|------------------------------------------------------|\n"
            "| 'vulnerabilities', 'critical issues'   | vulnerabilities | query_sonarqube_natural_language(query='critical     |\n"
            "|                                        |                 |     issues in CPTK', mode='vulnerabilities',         |\n"
            "|                                        |                 |     project_id='CPTK')                               |\n"
            "════════════════════════════════════════════════════════════════════════════\n"
            "\n"
            "MULTIPLE PROJECTS: query_sonarqube_natural_language(query='compare CPTK vs CMDM', mode='default', project_id='CPTK; CMDM')\n"
            "\n"
            "MODE DATA RETURNED:\n"
            "  default (14 cols): ALL metrics - bugs, smells, 3 ratings, coverage, severity counts\n"
            "  issues (7 cols): bugs, code_smells, ncloc, sqale_index\n"
            "  ratings (10 cols): 3 ratings, coverage, duplication\n"
            "  vulnerabilities (12 cols): severity counts (critical/high/medium/low)\n"
            "\n"
            "⚠️ 'code quality' → ALWAYS mode='default' (returns everything)\n"
            "⚠️ NEVER call twice (issues + ratings) - ONE call with correct mode\n"
        )
    )

    model_config = ConfigDict(extra='ignore')


class NaturalLanguageJiraQueryInput(BaseModel):
    """
    Input schema for natural language Jira bug/defect queries with intelligent SQL generation.

    This schema accepts user questions in natural language (e.g., "How many critical bugs in CPTK?")
    and converts them to SQL queries against the functional_quality_metrics table.

    The SQL Agent provides 10-40x faster responses than Jira REST API by querying
    pre-aggregated bug data in PostgreSQL with automatic API fallback for stale data.

    Attributes:
        query: Natural language question about bugs, defects, or functional quality
        project_id: Optional project identifier (supports multiple formats)

    Examples:
        Single project: NaturalLanguageJiraQueryInput(query="How many critical bugs in CPTK?", project_id="CPTK")
        Multi-project: NaturalLanguageJiraQueryInput(query="Bug summary", project_id="CDI; SFDC; BF")
        Comparison: NaturalLanguageJiraQueryInput(query="Compare CDI vs SFDC bugs", project_id=None)
        Aggregate: NaturalLanguageJiraQueryInput(query="Top 10 projects with most bugs", project_id=None)
    """
    query: str = Field(
        description=(
            "Natural language question about Jira bugs, defects, or functional quality.\n\n"
            "Examples:\n"
            "  - 'How many bugs in CDI?'\n"
            "  - 'Critical defects in SFDC'\n"
            "  - 'Compare CDI vs SFDC bugs'\n"
            "  - 'Top 10 projects with most bugs'\n"
            "  - 'Bugs created in last 7 days for CPTK'"
        )
    )
    project_id: Optional[str] = Field(
        default=None,
        description=(
            "Project identifier (OPTIONAL but RECOMMENDED for clarity).\n"
            "\n"
            "⚠️ WHEN TO PROVIDE (Recommended - 95% of queries):\n"
            "  ✅ Single project: project_id='CPTK'\n"
            "     Query: 'How many bugs in CPTK?' → project_id='CPTK'\n"
            "  ✅ Multiple projects: project_id='CPTK; CMDM; SFDC' (semicolon separator)\n"
            "     Query: 'Compare CPTK and SFDC bugs' → project_id='CPTK; SFDC'\n"
            "  ✅ Explicit context: Always safer than relying on auto-extraction\n"
            "     Query: 'Critical bugs' → project_id='CMDM' (explicit is clearer)\n"
            "\n"
            "⚠️ WHEN TO OMIT (Only for special queries - 5% of cases):\n"
            "  ❌ Portfolio queries: 'Top 10 projects with most bugs' → project_id=None\n"
            "     (Returns ranking across ALL projects)\n"
            "  ❌ Org-wide aggregates: 'Total bugs across organization' → project_id=None\n"
            "     (Returns single ORG_SUMMARY row with totals)\n"
            "  ❌ Auto-extraction: 'Compare CDI vs SFDC' → project_id=None\n"
            "     (System extracts 'CDI' and 'SFDC' from query text)\n"
            "     NOTE: Explicit is safer - auto-extraction may fail for complex queries\n"
            "\n"
            "SUPPORTED FORMATS (Fuzzy matching at 94% threshold):\n"
            "  • Exact project key: 'CDI', 'SFDC', 'BF', 'CPTK'\n"
            "  • Project name: 'CMDM' → resolves to 'CDI', 'Core Services' → resolves to project key\n"
            "  • Numeric ID: '10065' → auto-resolves to 'SFDC', '10051' → 'CDI'\n"
            "  • Multiple: 'CPTK; eWallet; SFDC' (semicolon separator, max 10 projects)\n"
            "  • Wildcard: 'ALL' or '*' (queries all 12 active projects)\n"
            "  • Synonyms: 'Customer MDM' → 'CMDM' → 'CDI' (synonym resolution)\n"
            "\n"
            "⚠️ BEST PRACTICE: ALWAYS provide explicit project_id unless query is clearly\n"
            "   portfolio-level ('top projects', 'org-wide', 'all applications').\n"
            "   Explicit project_id prevents ambiguity and improves query performance."
        )
    )

    mode: Literal["jira", "sprint"] = Field(
        "jira",
        description=(
            "Query mode selection (2 modes — ALWAYS pick one explicitly).\n"
            "\n"
            "MODE SELECTION — KEYWORD → MODE → TOOL CALL\n"
            "═══════════════════════════════════════════════════════════════════════════\n"
            "| User Question Contains                              | Mode   | Example                                              |\n"
            "|------------------------------------------------------|--------|------------------------------------------------------|\n"
            "| 'bugs', 'defects', 'critical', 'blocker', 'priority'| jira   | jira_query_natural_language(query='What are the      |\n"
            "| 'functional quality', 'qa vs prod', 'environment'   |        |   critical bugs in SFDC?', mode='jira',              |\n"
            "| 'production bugs', 'bug trend', 'open defects'      |        |   project_id='SFDC')                                 |\n"
            "|------------------------------------------------------|--------|------------------------------------------------------|\n"
            "| 'sprint', 'velocity', 'story points', 'sprint health| sprint | jira_query_natural_language(query='How is the sprint |\n"
            "| 'team performance', 'agile', 'scrum', 'iteration'   |        |   health for CMDM?', mode='sprint',                  |\n"
            "| 'completed work', 'category breakdown'              |        |   project_id='CMDM')                                 |\n"
            "═══════════════════════════════════════════════════════════════════════════\n"
            "\n"
            "MULTIPLE PROJECTS: jira_query_natural_language(query='Compare CPTK vs SFDC bug counts', mode='jira', project_id='CPTK; SFDC')\n"
            "\n"
            "MODE DATA RETURNED:\n"
            "  jira (14 cols): total_bugs, blocker, critical, major, high, medium, low,\n"
            "                  prod_bugs, qa_bugs, uat_bugs, avg_age_days, oldest_bug_days, status\n"
            "  sprint (10 cols): jira_team_name, sprint_name, final_commitment, completed_work,\n"
            "                    completed_pct, velocity_change_pct, category_code, total_stories,\n"
            "                    total_points, resolved_points\n"
            "\n"
            "⚠️ 'functional quality' or general bug questions → ALWAYS mode='jira'\n"
            "⚠️ 'sprint health' or agile/velocity questions → ALWAYS mode='sprint'\n"
            "⚠️ NEVER call twice — ONE call with correct mode\n"
        )
    )

    model_config = ConfigDict(extra='ignore')


class OpenWeatherDataInput(BaseModel):
    city_name: str = Field(description="Name of the city the weather needs to be ")
    country_name: str

    model_config = ConfigDict(extra='ignore') # or 'ignore', 'allow', 'forbid

class SonarDataRatingInput (BaseModel):
    projectID: str = Field(description="Project ID or Multiple project IDs separated by a comma without any white space such as project1,project2,project3")
    metricKeys: Optional[str] = Field(default=None, description="Metric keys to fetch the ratings for. Allowed values are a combination of reliability_rating,security_rating,code_smells,coverage,duplicated_lines_density,sqale_rating,maintainability_rating,ncloc,bugs,sqale_index,duplicated_lines,duplicated_blocks. If not provided, defaults to all metrics.")

    model_config = ConfigDict(extra='ignore') # or 'ignore', 'allow', 'forbid

    @model_validator(mode='after')
    def check_metric_input(self) -> Self:

        # Extended metric set to include bugs, technical debt (sqale_index), duplicated_lines, duplicated_blocks
        allowed_values_metric = {'reliability_rating', 'security_rating', 'code_smells', 'coverage', 'duplicated_lines_density', 'sqale_rating', 'ncloc', 'bugs', 'sqale_index', 'duplicated_lines', 'duplicated_blocks'}

        if not self.metricKeys:
            self.metricKeys = ','.join(sorted(allowed_values_metric))

        if 'maintainability_rating' in self.metricKeys.split(','):
            self.metricKeys = self.metricKeys.replace('maintainability_rating', 'sqale_rating')

        if 'ncloc' not in self.metricKeys.split(','):
            self.metricKeys += ',ncloc'

        return self

class SonarDataInput (BaseModel):
    projectID: str = Field(description="Project ID or Multiple project IDs separated by a comma without any white space such as project1,project2,project3")
    issueType: Optional[str] = Field(default=None, description="Allowed values are a combination of 'bug'")
    severities: Optional[str] = Field(default=None, description="Allowed values are a combination of 'info', 'minor', 'major', 'critical', 'blocker'")
    statuses: Optional[str] = Field(default=None, description="Allowed values are a combination of 'open', 'reopened', 'resolved', 'closed'")
    createdAfter: Optional[str] = Field(default=None, description="Created after date e.g. 2023-10-01, date format YYYY-MM-DD")
    createdBefore: Optional[str] = Field(default=None, description="Created after before e.g. 2023-10-01, date format YYYY-MM-DD")

    model_config = ConfigDict(extra='ignore') # or 'ignore', 'allow', 'forbid

    @model_validator(mode='after')
    def check_issue_n_severity(self) -> Self:

        days_to_subtract = 1460
        
        allowed_values_issue = {'bug'}
        allowed_values_severity = {'info', 'minor', 'major', 'critical', 'blocker'}
        allowed_values_status = {'open', 'reopened', 'resolved', 'closed'}

        if not self.issueType:
            self.issueType = ','.join(sorted(allowed_values_issue))

        if not self.severities:
            self.severities = ','.join(sorted(allowed_values_severity))

        if not self.statuses:
            self.statuses = 'open,reopened' #','.join(sorted(allowed_values_status))

        if not self.createdBefore:
            self.createdBefore = datetime.now(timezone.utc).strftime("%Y-%m-%d")

        if not self.createdAfter:
            # Parse the string to datetime object
            dt = datetime.strptime(self.createdBefore, "%Y-%m-%d")
            
            # Subtract days
            new_dt = dt - timedelta(days=days_to_subtract)
            self.createdAfter = new_dt.strftime("%Y-%m-%d")

        
        return self
    
    @field_validator('statuses', mode='after')
    @classmethod
    def validate_statuses(cls, v: str) -> str:
        allowed_values = {'open', 'reopened', 'resolved', 'closed'}

        if v:
            # Split input by commas, strip whitespace, and filter empty strings
            input_values = {x.strip() for x in v.split(',') if x.strip()}
            
            if not input_values:
                raise ValueError(f"At least one statuses type must be provided, expected values as {allowed_values}")
                
            # Check if all provided values are allowed
            if not input_values.issubset(allowed_values):
                raise ValueError(
                    f"Invalid statuses value(s): {', '.join(input_values - allowed_values)}. "
                    f"Allowed values are: {', '.join(allowed_values)}"
                )
        return v
    
    @field_validator('issueType', mode='after')
    @classmethod
    def validate_issue_type(cls, v: str) -> str:
        allowed_values = {'bug', 'code_smell'}

        if v:
            # Split input by commas, strip whitespace, and filter empty strings
            input_values = {x.strip() for x in v.split(',') if x.strip()}
            
            if not input_values:
                raise ValueError(f"At least one issue type must be provided, expected values as {allowed_values}")
                
            # Check if all provided values are allowed
            if not input_values.issubset(allowed_values):
                raise ValueError(
                    f"Invalid issueType value(s): {', '.join(input_values - allowed_values)}. "
                    f"Allowed values are: {', '.join(allowed_values)}"
                )
        return v
    
    @field_validator('severities', mode='after')
    @classmethod
    def validate_severities_type(cls, v: str) -> str:
        allowed_values = {'info', 'minor', 'major', 'critical', 'blocker'}
        # Split input by commas, strip whitespace, and filter empty strings

        if v:
            input_values = {x.strip() for x in v.split(',') if x.strip()}
            
            if not input_values:
                raise ValueError(f"At least one severity type must be provided, expected values as {allowed_values}")
                
            # Check if all provided values are allowed
            if not input_values.issubset(allowed_values):
                raise ValueError(
                    f"Invalid severities value(s): {', '.join(input_values - allowed_values)}. "
                    f"Allowed values are: {', '.join(allowed_values)}"
                )
        return v
    
class SonarVulnerabilityDataInput (BaseModel):
    projectID: str = Field(description="Project ID or Multiple project IDs separated by a comma without any white space such as project1,project2,project3")
    issueType: Optional[str] = Field(default=None, description="Allowed value is 'vulnerability'")
    severities: Optional[str] = Field(default=None, description="Allowed values are a combination of 'info', 'minor', 'major', 'critical', 'blocker'")
    statuses: Optional[str] = Field(default=None, description="Allowed values are a combination of 'open', 'reopened', 'resolved', 'closed'")
    createdAfter: Optional[str] = Field(default=None, description="Created after date e.g. 2023-10-01, date format YYYY-MM-DD")
    createdBefore: Optional[str] = Field(default=None, description="Created after before e.g. 2023-10-01, date format YYYY-MM-DD")

    model_config = ConfigDict(extra='ignore') # or 'ignore', 'allow', 'forbid

    @model_validator(mode='after')
    def check_issue_n_severity(self) -> Self:

        days_to_subtract = 1460
        
        allowed_values_issue = {'vulnerability'}
        allowed_values_severity = {'info', 'minor', 'major', 'critical', 'blocker'}
        allowed_values_status = {'open', 'reopened', 'resolved', 'closed'}

        if not self.issueType:
            self.issueType = ','.join(sorted(allowed_values_issue))

        if not self.severities:
            self.severities = ','.join(sorted(allowed_values_severity))

        if not self.statuses:
            self.statuses = 'open,reopened' #','.join(sorted(allowed_values_status))

        if not self.createdBefore:
            self.createdBefore = datetime.now(timezone.utc).strftime("%Y-%m-%d")

        if not self.createdAfter:
            # Parse the string to datetime object
            dt = datetime.strptime(self.createdBefore, "%Y-%m-%d")
            
            # Subtract days
            new_dt = dt - timedelta(days=days_to_subtract)
            self.createdAfter = new_dt.strftime("%Y-%m-%d")

        
        return self
    
    @field_validator('statuses', mode='after')
    @classmethod
    def validate_statuses(cls, v: str) -> str:
        allowed_values = {'open', 'reopened', 'resolved', 'closed'}

        if v:
            # Split input by commas, strip whitespace, and filter empty strings
            input_values = {x.strip() for x in v.split(',') if x.strip()}
            
            if not input_values:
                raise ValueError(f"At least one statuses type must be provided, expected values as {allowed_values}")
                
            # Check if all provided values are allowed
            if not input_values.issubset(allowed_values):
                raise ValueError(
                    f"Invalid statuses value(s): {', '.join(input_values - allowed_values)}. "
                    f"Allowed values are: {', '.join(allowed_values)}"
                )
        return v
    
    @field_validator('issueType', mode='after')
    @classmethod
    def validate_issue_type(cls, v: str) -> str:
        allowed_values = {'vulnerability'}

        if v:
            # Split input by commas, strip whitespace, and filter empty strings
            input_values = {x.strip() for x in v.split(',') if x.strip()}
            
            if not input_values:
                raise ValueError(f"At least one issue type must be provided, expected values as {allowed_values}")
                
            # Check if all provided values are allowed
            if not input_values.issubset(allowed_values):
                raise ValueError(
                    f"Invalid issueType value(s): {', '.join(input_values - allowed_values)}. "
                    f"Allowed values are: {', '.join(allowed_values)}"
                )
        return v
    
    @field_validator('severities', mode='after')
    @classmethod
    def validate_severities_type(cls, v: str) -> str:
        allowed_values = {'info', 'minor', 'major', 'critical', 'blocker'}
        # Split input by commas, strip whitespace, and filter empty strings

        if v:
            input_values = {x.strip() for x in v.split(',') if x.strip()}
            
            if not input_values:
                raise ValueError(f"At least one severity type must be provided, expected values as {allowed_values}")
                
            # Check if all provided values are allowed
            if not input_values.issubset(allowed_values):
                raise ValueError(
                    f"Invalid severities value(s): {', '.join(input_values - allowed_values)}. "
                    f"Allowed values are: {', '.join(allowed_values)}"
                )
        return v

class JiraDataInput (BaseModel):
    projectID: str = Field(description="Project ID for which to get the bugs")
    fromEpochTime: Optional[int] = Field(default=None, description="Start Time in epoch format, in ms")
    appEnvironemnt: Optional[str] = Field(default='QA,Prod', description="Applicable environment. If questions asks for 'QA' then select 'QA' only. If question specifically asks for 'Prod' or 'Defect Leakage' then select 'Prod' only.")

    model_config = ConfigDict(extra='ignore') # or 'ignore', 'allow', 'forbid

    @model_validator(mode='after')
    def check_epochtimes(self) -> Self:

        days_to_subtract = 900

        if self.fromEpochTime is None:
            self.fromEpochTime = int(time.time() * 1000) - (days_to_subtract * 24 * 60 * 60 * 1000)  # 24 hours in mseconds
        
        return self

    @field_validator('fromEpochTime', mode="after")
    @classmethod
    def validate_fromEpoch(cls, v: int) -> str:

        if v:
            if is_epoch_in_ms(v):
                return v
            else:
                raise ValueError(f"fromEpochTime argument should be in miliseconds, current value provided : {v}")
            
        return v
    
class SnykDataInput (BaseModel):
    projectID: str = Field(description="Project ID for which to get the bugs")
    created_after: Optional[str] = Field(default=None, description="Created after date e.g. 2025-01-01T00:00:00Z, date format YYYY-MM-DDT00:00:00Z")
    created_before: Optional[str] = Field(default=None, description="Created before date e.g. 2025-08-01T00:00:00Z, date format YYYY-MM-DDT00:00:00Z")

    model_config = ConfigDict(extra='ignore') # or 'ignore', 'allow', 'forbid

    @model_validator(mode='after')
    def check_model(self) -> Self:

        days_to_subtract = 1461

        if not self.created_before:
            self.created_before = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

        if not self.created_after:
            # Parse the string to datetime object
            dt = datetime.strptime(self.created_before, "%Y-%m-%dT%H:%M:%SZ")

            # Subtract days
            new_dt = dt - timedelta(days=days_to_subtract)
            self.created_after = new_dt.strftime("%Y-%m-%dT%H:%M:%SZ")

        return self
    

class ServiceNowDataInput (BaseModel):
    projectID: str = Field(description="Project Name or ID for which to get the incident summary. Accepts one project name or ID at a time.")
    created_after: Optional[str] = Field(default=None, description="Created after date e.g. 2025-01-01, date format YYYY-MM-DD")
    created_before: Optional[str] = Field(default=None, description="Created before date e.g. 2025-08-01, date format YYYY-MM-DD")

    model_config = ConfigDict(extra='ignore') # or 'ignore', 'allow', 'forbid

    @model_validator(mode='after')
    def check_model(self) -> Self:

        days_to_subtract = 90

        if not self.created_before:
            self.created_before = datetime.now(timezone.utc).strftime("%Y-%m-%d")

        if not self.created_after:
            # Parse the string to datetime object
            dt = datetime.strptime(self.created_before, "%Y-%m-%d")

            # Subtract days
            new_dt = dt - timedelta(days=days_to_subtract)
            self.created_after = new_dt.strftime("%Y-%m-%d")

        return self


# ------------------------------
# Vulnerabilities - Get Records
# ------------------------------
class VulnerabilitiesByFilterSchema(BaseModel):
    ServerType: str = Field(description="Type of server, e.g., Linux Server, Windows Server, AIX Server")
    Severity: str = Field(description="Vulnerability severity, e.g., 1 - None, 5 - Critical")
    HostingLocation: Optional[str] = Field(description="Hosting location or datacenter where the asset is located")
    VulnerabilityStatus: str = Field(description="Current status of vulnerabilities, e.g., Active or Fixed")
    less_than_60_days: int = Field(alias="<60 days", description="Count of vulnerabilities discovered within 60 days")
    between_60_90_days: int = Field(alias="60-90 days", description="Count of vulnerabilities discovered between 60 and 90 days")
    greater_than_90_days: int = Field(alias=">90 days", description="Count of vulnerabilities discovered more than 90 days ago")

# ------------------------------
# Vulnerabilities - Group
# ------------------------------
class GroupedVulnerabilitiesSchema(BaseModel):
    group_key: str = Field(description="Column used for grouping, e.g., server_type, severity, asset_owner, hosting_location")
    age_group: str = Field(description="Bucket of vulnerability age (<60 days, 60-90 days, >90 days)")
    vuln_count: int = Field(description="Count of vulnerabilities in this group")

# ------------------------------
# Vulnerabilities - Trends
# ------------------------------
class VulnerabilityTrendsSchema(BaseModel):
    server_type: str = Field(description="Server type")
    severity: str = Field(description="Severity level")
    period: str = Field(description="Time period bucket (week/month)")
    discovered_count: int = Field(description="Number of vulnerabilities discovered (status=Active)")

# ------------------------------
# Vulnerabilities - Fix Rate
# ------------------------------
class VulnerabilityFixRateSchema(BaseModel):
    server_type: str
    severity: str
    period: str
    fixed_count: int = Field(description="Number of vulnerabilities fixed in the period")
    discovered_count: int = Field(description="Number of vulnerabilities discovered in the period")

# ------------------------------
# CMDB - Assets
# ------------------------------
class CmdbAssetsSchema(BaseModel):
    asset_type: str
    location: str
    asset_owner: str
    asset_count: int

# ------------------------------
# CMDB - Weighted Footprint
# ------------------------------
class CmdbWeightedFootprintSchema(BaseModel):
    AssetType: str
    HostingLocation: str
    WeightedShare: float = Field(description="Percentage share of assets in this location/type")

# ------------------------------
# Supportability Distribution
# ------------------------------
class SupportabilityDistributionSchema(BaseModel):
    ServerType: str
    HostingLocation: str
    support_bucket: str = Field(description="Support bucket: OutOfSupport, <90Days, Supported")
    asset_count: int

# ------------------------------
# Cumulative Open Vulnerabilities
# ------------------------------
class CumulativeOpenVulnsSchema(BaseModel):
    period: str
    cumulative_open: int = Field(description="Cumulative number of open vulnerabilities over time")

# ------------------------------
# Vulnerability Summary
# ------------------------------
class VulnerabilitySummarySchema(BaseModel):
    ServerType: str
    Severity: str
    OpenVulns: int
    FixedVulns: int
    TotalAssets: int

# ------------------------------
# Forecast Data
# ------------------------------
class VulnerabilityForecastSchema(BaseModel):
    period: str
    discovered_count: Optional[int] = Field(default=None)
    yhat: Optional[float] = Field(default=None, description="Forecasted vulnerability count")
    yhat_lower: Optional[float] = Field(default=None, description="Lower confidence bound")
    yhat_upper: Optional[float] = Field(default=None, description="Upper confidence bound")

# ------------------------------
# Statuspage - Outage Summary
# ------------------------------
class StatuspageDataInput(BaseModel):
    lookback_days: int = Field(
        default=60,
        description="Number of days to look back for incidents and maintenance windows"
    )
    asset_filter: Optional[str] = Field(
        default=None,
        description="Optional asset/component name to filter incidents (e.g., NWRI, CMDM, etc.)"
    )

    model_config = ConfigDict(extra='ignore')  # Allow flexibility for extra fields

    @model_validator(mode='after')
    def check_model(self) -> Self:
        """Ensure lookback days is positive."""
        if self.lookback_days <= 0:
            self.lookback_days = 60
        return self
# ------------------------------
# Site24x7 - E2E Monitoring Input
# ------------------------------
# ------------------------------
# Site24x7 - E2E Monitoring Input
# ------------------------------
class Site24x7DataInput(BaseModel):
    project_name: Optional[str] = Field(
        None,
        alias="projectName",
        description="Application name or key whose end-to-end monitoring KPI needs to be evaluated from Site24x7 (e.g., sfdc, cmdm, bookfairs)"
    )
    period: Optional[str] = Field(
        "Last_24_Hours",
        description="Time window for Site24x7 performance data (e.g., 'Last_24_Hours', 'Today', 'Last_Week')"
    )

    model_config = ConfigDict(extra='ignore', populate_by_name=True)

# ------------------------------
# Opsgenie - Alerts MTTA / MTTR Input
# ------------------------------
class OpsgenieDataInput(BaseModel):
    project_name: Optional[str] = Field(
        None,
        alias="projectName",
        description="Project or application name for which Opsgenie MTTA/MTTR metrics need to be computed. "
                    "Example: 'bookfairs-us', 'cmdm', 'aso_tcb'. Leave blank for overall summary."
    )
    period: Optional[str] = Field(
        default="1m",
        description="Time window for Opsgenie metrics calculation. Allowed values: '1m' for last 30 days, '2m' for last 60 days."
    )

    model_config = ConfigDict(extra='ignore', populate_by_name=True)

    @field_validator('period', mode='after')
    @classmethod
    def validate_period(cls, v: str) -> str:
        allowed_values = {'1m', '2m'}
        if v and v.lower() not in allowed_values:
            raise ValueError(f"Invalid period '{v}'. Allowed values are: {', '.join(allowed_values)}")
        return v


# ------------------------------
# Cisco Umbrella - DNS Security Inputs
# ------------------------------
class UmbrellaSecuritySummaryInput(BaseModel):
    lookback_days: int = Field(
        default=7,
        description="Lookback window (data from latest daily sync, refreshed every 24h)."
    )

    model_config = ConfigDict(extra='ignore')

    @field_validator('lookback_days', mode='after')
    @classmethod
    def validate_lookback(cls, v: int) -> int:
        if v < 1 or v > 90:
            raise ValueError(f"lookback_days must be between 1 and 90, got {v}")
        return v


class UmbrellaDeploymentCoverageInput(BaseModel):
    include_device_details: bool = Field(
        default=False,
        description="If True, include individual device details (per-OS 2000 devices). Response always includes complete per-OS version compliance aggregations."
    )

    model_config = ConfigDict(extra='ignore')


class UmbrellaTopThreatsInput(BaseModel):
    lookback_days: int = Field(
        default=7,
        description="Lookback window (data from latest daily sync, refreshed every 24h)."
    )
    limit: int = Field(
        default=10,
        description="Maximum number of top items to return (1-50)."
    )

    model_config = ConfigDict(extra='ignore')

    @field_validator('lookback_days', mode='after')
    @classmethod
    def validate_lookback(cls, v: int) -> int:
        if v < 1 or v > 90:
            raise ValueError(f"lookback_days must be between 1 and 90, got {v}")
        return v

    @field_validator('limit', mode='after')
    @classmethod
    def validate_limit(cls, v: int) -> int:
        if v < 1 or v > 50:
            raise ValueError(f"limit must be between 1 and 50, got {v}")
        return v


# UmbrellaDomainInvestigationInput removed — Tool 4 (domain investigation) deleted in DB migration.
# Real-time domain lookup cannot be DB-backed. Use dedicated threat intel tools.


# ------------------------------
# SentinelOne - Endpoint Security Posture Input
# ------------------------------
class SentinelOneSecurityPostureInput(BaseModel):
    """Input for SentinelOne endpoint security posture tool."""
    lookback_days: int = Field(
        default=7,
        description="Lookback window for sync data. Default 7 days. Data from latest daily sync."
    )

    model_config = ConfigDict(extra='ignore')

    @field_validator('lookback_days', mode='after')
    @classmethod
    def validate_lookback(cls, v: int) -> int:
        if v < 1 or v > 90:
            raise ValueError(f"lookback_days must be between 1 and 90, got {v}")
        return v


# ------------------------------
# Silverfort - 3 Tool Input Schemas
# ------------------------------
class SilverfortProtectionSummaryInput(BaseModel):
    """Input for Silverfort protection summary tool (coverage, risk, per-domain)."""
    lookback_days: int = Field(
        default=7,
        description="Lookback window for sync data. Default 7 days. Data from latest daily sync."
    )
    model_config = ConfigDict(extra='ignore')

    @field_validator('lookback_days', mode='after')
    @classmethod
    def validate_lookback(cls, v: int) -> int:
        if v < 1 or v > 90:
            raise ValueError(f"lookback_days must be between 1 and 90, got {v}")
        return v


class SilverfortIncidentAnalysisInput(BaseModel):
    """Input for Silverfort incident analysis tool (attack types, entities)."""
    lookback_days: int = Field(
        default=7,
        description="Lookback window for incident data. Default 7 days."
    )
    model_config = ConfigDict(extra='ignore')

    @field_validator('lookback_days', mode='after')
    @classmethod
    def validate_lookback(cls, v: int) -> int:
        if v < 1 or v > 90:
            raise ValueError(f"lookback_days must be between 1 and 90, got {v}")
        return v


class SilverfortPolicyStatusInput(BaseModel):
    """Input for Silverfort policy status tool (policies, SA classification)."""
    lookback_days: int = Field(
        default=7,
        description="Lookback window for policy data. Default 7 days."
    )
    model_config = ConfigDict(extra='ignore')

    @field_validator('lookback_days', mode='after')
    @classmethod
    def validate_lookback(cls, v: int) -> int:
        if v < 1 or v > 90:
            raise ValueError(f"lookback_days must be between 1 and 90, got {v}")
        return v


# Backward compat alias
SilverfortSecurityPostureInput = SilverfortProtectionSummaryInput


# ------------------------------
# Qualys - Vulnerability Query Input (Multi-mode)
# ------------------------------
class QualysVulnerabilityInput(BaseModel):
    """
    Input schema for Qualys/WIZ vulnerability queries (snapshot + trends modes).

    Replaces 6 old tools: qualys_get_vulnerabilities, qualys_group_vulnerabilities,
    qualys_get_vulnerability_trends, qualys_get_cumulative_open_vulnerabilities,
    qualys_get_vulnerability_summary, qualys_get_forecast_data

    Data sources: QUALYS_VMDR (server/network), QUALYS_WAS (web app), WIZ (cloud/containers)
    Table: public.vulnerability_findings (1.7M rows)
    """
    mode: Literal["snapshot", "trends", "instances"] = Field(
        "snapshot",
        description=(
            "⚠️ CRITICAL: CALL TOOL ONCE PER QUESTION — NEVER TWICE\n"
            "\n"
            "MODE SELECTION — KEYWORD → MODE → TOOL CALL\n"
            "═══════════════════════════════════════════════════════════════════════════════\n"
            "| User Question Contains                                               | Mode      |\n"
            "|----------------------------------------------------------------------|----------|\n"
            "| 'vulnerability posture', 'how old', 'age', 'backlog', 'open vulns'  | snapshot  |\n"
            "| 'severity', 'critical', 'high', 'open vs fixed', 'remediation'      | snapshot  |\n"
            "| 'NON-OS vs OS', 'vuln category', 'os breakdown'                     | snapshot  |\n"
            "| 'worst servers', 'top offenders', 'riskiest', 'risk score'          | instances |\n"
            "| 'which server', 'patch first', 'most vulnerable instance'           | instances |\n"
            "| 'trend', 'over time', 'discovered', 'patched', 'forecast', 'predict'| trends    |\n"
            "| 'cumulative', 'net open', 'growth over time', 'accumulation'        | trends    |\n"
            "═══════════════════════════════════════════════════════════════════════════════\n"
            "\n"
            "MODE DATA RETURNED:\n"
            "  snapshot  (10 cols): Source, ServerType, Severity, HostedAt, VulnCategory,\n"
            "                       <60 days, 60-90 days, >90 days, OpenVulns, FixedVulns  [TABLE]\n"
            "  instances  (8 cols): InstanceName, ServerType, HostedAt, RiskScore,\n"
            "                       Critical90plus, High90plus, TotalCritical, TotalHigh    [TABLE]\n"
            "  trends     (7 cols): period, discovered_count, fixed_count, net_open,        [LINE CHART]\n"
            "                       yhat, yhat_lower, yhat_upper (yhat cols null for historical rows)\n"
            "\n"
            "⚠️ DEFAULT = 'snapshot' — use for any current-state vulnerability question\n"
            "⚠️ CALL ONCE — snapshot gives BOTH aging info AND severity/open/fixed counts\n"
            "⚠️ instances mode: RiskScore = SUM(severity_weight × age_weight);\n"
            "   Critical=10, High=5, Med=2, Low=1 × >90d=3, 60-90d=2, ≤60d=1\n"
        )
    )
    server_types: Optional[List[str]] = Field(
        None,
        description=(
            "Filter by server/platform type. Allowed values: "
            "'Windows Server', 'Linux Server', 'Hadoop', 'Appliance', 'Windows - MS SQL', "
            "'ESXi/VCenter', 'Application', 'IP Switch', 'ESX Server', "
            "'IP Router', 'Network Gear', 'IP Firewall', 'AIX Server', 'VMware vCenter Server Object'. "
            "Hadoop/Appliance/MS SQL are virtual platforms (filtered via vulnerability_type, not server_type). "
            "Pass as list: ['Linux Server']. Null = all types."
        )
    )
    severities: Optional[List[str]] = Field(
        None,
        description=(
            "Filter by severity. Allowed values: 'Critical', 'High', 'Medium', 'Low', 'None'. "
            "Auto-normalized to DB format (e.g., 'Critical' → '5 - Critical'). "
            "Pass as list: ['Critical', 'High']. Null = all severities."
        )
    )
    hosting_locations: Optional[List[str]] = Field(
        None,
        description=(
            "Filter by hosting location. Allowed values: 'OnPrem', 'AWS', 'Oracle', 'Ashburn', 'InVia'. "
            "Pass as list: ['AWS', 'OnPrem']. Null = all locations."
        )
    )
    sources: Optional[List[str]] = Field(
        None,
        description=(
            "Filter by scanner source. Allowed values: 'QUALYS_VMDR', 'QUALYS_WAS', 'WIZ'. "
            "QUALYS_VMDR = server/network scanner. QUALYS_WAS = web app scanner. WIZ = cloud containers. "
            "Pass as list: ['WIZ', 'QUALYS_VMDR']. Null = all three sources."
        )
    )
    vulnerability_types: Optional[List[str]] = Field(
        None,
        description=(
            "Filter by vulnerability type. Allowed values: 'os' (OS patches), "
            "'non-os' (application/package vulnerabilities), 'others'. "
            "Pass as list: ['os']. Null = all types."
        )
    )
    aging: Optional[str] = Field(
        None,
        description=(
            "Filter to a specific age bucket (snapshot mode only). "
            "Allowed values: '0-60' (< 60 days), '60-90' (60-90 days), '90+' (> 90 days). "
            "Omit for full age breakdown across all three buckets."
        )
    )
    lookback_period: str = Field(
        "12 months",
        description=(
            "Time window for trends mode. Examples: '6 months', '12 months', '1 year'. "
            "Ignored in snapshot mode."
        )
    )
    unit: Literal["week", "month"] = Field(
        "month",
        description="Time granularity for trends chart: 'week' for weekly data, 'month' for monthly. Default: month."
    )
    install_status: str = Field(
        "all",
        description=(
            "Filter by asset install status. Default 'all' excludes Retired/Disposed assets. "
            "Use 'Installed' to restrict to only installed assets."
        )
    )
    forecast_periods: int = Field(
        6,
        description=(
            "Number of future periods to project in trends mode (1-24). "
            "Uses linear slope forecast appended as rows with yhat/yhat_lower/yhat_upper columns. "
            "Ignored in snapshot mode."
        )
    )
    top_n: int = Field(
        20,
        description=(
            "Maximum number of instances to return in instances mode (1-300). "
            "Default 20, capped at 300. Instances are ranked by RiskScore descending. "
            "Ignored in snapshot and trends modes."
        )
    )

    model_config = ConfigDict(extra='ignore')


# ------------------------------
# Qualys - Infrastructure Query Input (Multi-mode)
# ------------------------------
class QualysInfrastructureInput(BaseModel):
    """
    Input schema for Qualys CMDB and infrastructure lifecycle queries (assets + footprint + supportability modes).

    Replaces 3 old tools: qualys_get_cmdb_assets, qualys_get_cmdb_weighted_asset_footprint,
    qualys_get_supportability_distribution

    Source: public.assets table (2,999 installed assets — authoritative CMDB)
    """
    mode: Literal["assets", "footprint", "supportability"] = Field(
        "assets",
        description=(
            "⚠️ CRITICAL: CALL TOOL ONCE PER QUESTION — NEVER TWICE\n"
            "\n"
            "MODE SELECTION — KEYWORD → MODE → TOOL CALL\n"
            "═══════════════════════════════════════════════════════════════════════\n"
            "| User Question Contains                                 | Mode            |\n"
            "|--------------------------------------------------------|-----------------|\n"
            "| 'asset count', 'how many servers', 'assets by type'    | assets          |\n"
            "| 'footprint', 'hosting distribution', '% of assets'    | footprint       |\n"
            "| 'end of life', 'EoL', 'OS support', 'supportability'  | supportability  |\n"
            "═══════════════════════════════════════════════════════════════════════\n"
            "\n"
            "MODE DATA RETURNED:\n"
            "  assets         (3 cols): ServerType, Location, asset_count            [TABLE]\n"
            "  footprint      (3 cols): Location, asset_count, Percentage            [PIE/TABLE]\n"
            "  supportability (3 cols): ServerType, support_bucket, asset_count      [TABLE]\n"
            "\n"
            "⚠️ DEFAULT = 'assets'\n"
            "⚠️ ALL THREE modes use public.assets table (2,999 installed assets — authoritative CMDB)\n"
            "⚠️ supportability uses is_os_supported=false for OutOfSupport (368 assets today)\n"
        )
    )
    server_types: Optional[List[str]] = Field(
        None,
        description=(
            "Filter by server/asset type. Allowed values: "
            "'Linux Server', 'Windows Server', 'IP Switch', 'WAP', 'ESX Server', "
            "'IP Router', 'IP Firewall'. "
            "Maps to a.type column in public.assets. Pass as list. Null = all types."
        )
    )
    hosting_locations: Optional[List[str]] = Field(
        None,
        description=(
            "Filter by hosting location. Allowed values: 'OnPrem', 'AWS', 'Oracle', 'Ashburn', 'InVia'. "
            "Maps to a.location column in public.assets. Pass as list. Null = all locations."
        )
    )
    install_status: str = Field(
        "all",
        description=(
            "Filter by asset install status. Default 'all' excludes Retired/Disposed assets. "
            "Use 'Installed' to restrict to only installed assets."
        )
    )

    model_config = ConfigDict(extra='ignore')
