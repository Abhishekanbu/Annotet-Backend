# Demo MCP Server

## Introduction

This application is a modular MCP (Model Context Protocol) server designed to provide multiple data services, such as weather, Datadog metrics, and SonarQube integration, through a unified API. It is built with Python, Starlette, and FastAPI, and is containerized for easy deployment. 

## How to Run

**Pre Requisites**
Ensure docker is installed on your machine: https://docs.docker.com/

1. **Get the git Repo**
	- Get the git repo on your local machine. In the terminal, in your desired directory type: `https://github.com/sanjayatadapixer/annotetsec-agentic-mcp-servers-repo.git`
	- Navigate to the directory of this project
	- Start Docker desktop app

2. **Prepare Environment Variables**
	- Make sure you have a `.env.local` file in the `src` directory (inside the `src` directory)
	- This file should contain all required API keys and configuration values. Required key names:
	  ```env
   		WEATHER_API=b23ac9bdd5c6827ee8c4efa7f3983f55 
	  DATADOG_API= 
	  DATADOG_APP_KEY= 
	  SONARQUBE_API_KEY= 
	  JIRA_API_TOKEN="" 
	  JIRA_USER= 
	  SNYK_TOKEN= 
	  SNYK_ORG_ID=
	  # ...add other keys as needed
	  ```
	- If testing locally, then make sure you have `project_mapping.json` file, in the `src/data` folder

4. **Build the Docker Image**
	- Open terminal in the project forlder and type the following instructions:
	```sh
	docker build -t demo-mcp-server:v1 -f ./DOCKERFILE .
	```
5. **Run the Docker Container**
	For local deployment -- In the same terminal:
	```sh
	docker run -p 8000:8000 demo-mcp-server:v1
	```

	For Production in AWS -- Run the following:
	```sh
	docker run -v /root/data:/app/src/data -p 8000:8000 demo-mcp-server:v1
	```

	Please make sure that the EFS (File System) exists and the valid path is `/root/data`. This path will hold the `project_mapping.json` file

The server will be available at `http://localhost:8000/mcp`.

## How to Test

You can test the MCP server using the MCP Inspector:

1. Run npx @modelcontextprotocol/inspector in your terminal (any location or folder)
2. Enter your server URL (e.g., http://localhost:8000/mcp) in the inspector, and click connect. (ensure docker container is still running)
3. Explore the available tools and endpoints provided by the server.

<img src="image.png" alt="Project Overview" width="400"/>

---

## Datadog SQL Agent Tool

### Purpose

Converts natural language queries into SQL for querying Datadog APM/RUM performance metrics stored in PostgreSQL. Uses TF-IDF caching with OpenAI GPT-4.1 to reduce LLM API costs.

### Data Flow

```
1. User Query (natural language)
      ↓
2. Project Mapping Resolution
   - Fuzzy match project names (e.g., "CPTK") → RUM/APM IDs
   - Uses helper_methods.resolve_datadog_project_mapping()
   - Returns: {'rum_ids': [...], 'apm_ids': [...], 'synonyms': [...]}
      ↓
3. TF-IDF Cache Check
   - Compare query against 107 cached queries (3,203 description variations)
   - Smart pre-filter by category (reduces search space 134 → ~10 queries)
   - Cosine similarity threshold: 0.75 for cache hit
      ↓
4a. Cache Hit (score ≥ 0.75)          4b. Cache Miss (score < 0.75)
    - Use cached SQL directly           - Select top 10 example queries
    - Skip LLM API call (0ms)           - Build prompt with Section 7a (RUM/APM IDs)
    - Execute SQL (~300ms)              - Call OpenAI GPT-4.1 (~3-6s)
                                        - 3-layer SQL validation
                                        - Execute SQL (~300ms)
      ↓
5. Result Processing
   - Transform SQL results to APIResponseModel
   - Apply color coding: Red (>4000ms), Yellow (>2500ms), Green (≤2500ms)
   - Validate against project mapping (filter invalid results)
      ↓
6. Return Response
   - status: "success" | "error"
   - projectsData: {app_identifier: {metrics...}}
   - issueCount: {red_issue, yellow_issue, green_issue}
   - statusNExplanation: [{status, explanation}]
```

### Technical Components

**1. TF-IDF Semantic Cache**
- Library: scikit-learn TfidfVectorizer (500 features)
- Dataset: 107 base queries, 3,203 total variations (avg ~30 variations per query)
- Matching: Hybrid scoring (70% TF-IDF cosine + 30% keyword overlap)
- Performance: 16.7% cache hit rate observed (target: 70%+)

**2. SQL Validation (3 Layers)**
- **Layer 1**: Pre-execution checks (SQL injection, UNION syntax, string escaping)
- **Layer 2**: Auto-add LIMIT clause, cap results at 10,000 rows
- **Layer 3**: 30-second query timeout

**3. Project Mapping**
- File: `src/data/project_mapping.json`
- Fuzzy matching threshold: 94% (using `thefuzz` library)
- Resolves to: RUM IDs (UUIDs), APM IDs (`service:name`), synonyms
- Injects validated IDs into LLM prompt (prevents hallucination)

**4. Fallback Strategy**
- **Tier 1**: LLM-generated SQL (2-14s latency)
- **Tier 2**: Keyword-matched query from library (if LLM fails 3 times)
- **Tier 3**: Generic fallback query (if no keyword match)

### Tool Name and Parameters

**MCP Tool**: `query_datadog_natural_language`

**Input Parameters:**
```json
{
  "user_query": "What is the P95 latency for CPTK?",
  "project_mapping": {
    "rum_ids": ["7dc7d8b8-e6fc-4f01-afb4-cde36d93beef"],
    "apm_ids": [],
    "synonyms": ["cptk", "chair person tool kit"]
  }
}
```

**Output Structure** (matches `datadog_api.py` exactly):
```json
{
  "status": "success",
  "totalProjectCount": 1,
  "projectsData": {
    "Bookfairs-CPTK-PROD": {
      "app_identifier": "7dc7d8b8-e6fc-4f01-afb4-cde36d93beef",
      "service_latency_ms": null,
      "page_load_ms": 245.0,
      "page_latency_ms": 890.0,
      "status_color": "Yellow",
      "recorded_at": "2025-01-06T12:00:00"
    }
  },
  "statusNExplanation": [],
  "issueCount": {
    "red_issue": 0,
    "yellow_issue": 1,
    "green_issue": 0
  },
  "errorMsg": null
}
```

**Color Coding Logic** (identical to `datadog_api.py`):
- **Red**: Max latency > 4000ms
- **Yellow**: Max latency > 2500ms
- **Green**: Max latency ≤ 2500ms

### Testing the Datadog SQL Agent Tool Locally

#### Method 1: MCP Inspector (Recommended)

1. Start the MCP server:
   ```bash
   docker run -p 8000:8000 demo-mcp-server:v1
   ```

2. Open MCP Inspector:
   ```bash
   npx @modelcontextprotocol/inspector
   ```

3. Connect to server:
   - URL: `http://localhost:8000/mcp`
   - Click "Connect"

4. Test the tool:
   - Select tool: `query_datadog_natural_language`
   - Fill parameters:
     ```json
     {
       "user_query": "What is the P95 latency for CPTK?",
       "project_mapping": {
         "rum_ids": ["7dc7d8b8-e6fc-4f01-afb4-cde36d93beef"],
         "apm_ids": [],
         "synonyms": ["cptk"]
       }
     }
     ```
   - Click "Execute"

5. Verify response:
   - Check `status`: should be `"success"`
   - Check `projectsData`: should contain performance metrics
   - Check `status_color`: Red/Yellow/Green based on latency

#### Method 2: Python Test Script

Tests the SQL Agent with realistic natural language queries.

```bash
cd /path/to/annotetsec-agentic-mcp-servers-repo-main
python3 test_sql_agent_realistic.py > test_results.jsonl 2>&1
```

**Test Configuration:**
- Database: Uses environment variables or hardcoded defaults (annotet-dev.cwqkmgus00i6.us-east-1.rds.amazonaws.com:5432/data-ingestion)
- LLM Provider: OpenAI GPT-4.1 only (Gemini not supported)
- Queries: 6 test cases covering different query patterns
- Output: JSONL format (one JSON object per line) with SQL queries, timing, and results

**Test Queries:**

| Query ID | Query Text | Tests | Typical Behavior |
|----------|-----------|-------|------------------|
| Q1 | "latency for all bookfair apps" | Multi-app category filtering | Cache hit (score=1.0), ~2.6s, 8 projects |
| Q2 | "performance of all red status apps" | Threshold filtering (>4000ms) | Cache miss, LLM ~5.7s, SQL ~306ms, 10 projects |
| Q3 | "what is the last 7 day runtime for ewallet" | Time-range filtering | Cache miss, LLM ~9.7s, SQL ~316ms, 42 rows |
| Q4 | "show me P95 latency for CPTK" | Project mapping + percentile | Resolves 3 RUM IDs, LLM ~13.7s, validates results |
| Q5 | "which apps have page load time over 500ms" | Metric threshold filtering | Cache miss, LLM ~3.3s, SQL ~291ms, 11 apps |
| Q6 | "compare frontend vs backend performance" | RUM vs APM comparison | Cache miss, LLM ~2.7s, SQL ~483ms, 3 rows |

**Observed Performance (Nov 2025):**
- Cache hit rate: 16.7% (1/6 queries)
- Average query time: ~8.6s per query (including LLM calls)
- SQL execution: Consistently 291-483ms regardless of query complexity
- LLM latency: Varies 2.7s-13.7s depending on prompt size and complexity

**Output Format:**
Each query produces one JSON line with:
- `query_id`, `query`, `description`, `status`
- `total_projects`: Number of applications returned
- `execution_time_ms`: Total time including LLM + SQL + processing
- `sql_details`: Generated SQL query, runtime, row count, cache hit status
- `project_mapping`: Whether project name was resolved to RUM/APM IDs
- `projects_data`: Full results with app metrics and color coding
- `issue_count`: Aggregated counts (red/yellow/green)

#### Method 3: Direct API Testing (Advanced)

For advanced testing, you can call the adapter directly without going through the MCP server:

```python
#!/usr/bin/env python3
"""Direct API testing example"""
import sys
import os
sys.path.insert(0, 'src')

from api.datadog_adapter import DatadogSQLAdapter
from helper_methods import resolve_datadog_project_mapping
from dotenv import load_dotenv

# Load environment variables from src/.env.local
load_dotenv(dotenv_path="src/.env.local")

# Initialize adapter with credentials
# Reads from environment or uses defaults
adapter = DatadogSQLAdapter(
    db_host=os.getenv("DB_HOST"),
    db_port=int(os.getenv("DB_PORT")),
    db_name=os.getenv("DB_NAME"),
    db_user=os.getenv("DB_USER"),
    db_password=os.getenv("DB_PASSWORD"),
    openai_api_key=os.getenv("OPENAI_API_KEY"),
    provider="openai",  # Only OpenAI supported (no Gemini)
    model_name="gpt-4.1",
    disable_cache=False  # Enable TF-IDF cache
)

# Execute query with project mapping
project_mapping = resolve_datadog_project_mapping("CPTK")
result = adapter.execute_query(
    user_query="What is the P95 latency for CPTK?",
    project_mapping=project_mapping
)

print(f"Status: {result.status}")
print(f"Total Projects: {result.totalProjectCount}")
print(f"Projects Data: {result.projectsData}")
print(f"Issue Count: {result.issueCount}")
print(f"Status Explanations: {result.statusNExplanation}")
```

**Execution Steps:**

1. Loads credentials from environment variables
2. Initializes DatadogSQLAdapter:
   - Connects to PostgreSQL (annotet-dev.cwqkmgus00i6.us-east-1.rds.amazonaws.com:5432/data-ingestion)
   - Loads 107 queries from `query_library.json`
   - Initializes TF-IDF vectorizer (3,203 variations, 500 features)
   - Configures OpenAI GPT-4.1 provider
3. Resolves project mapping ("CPTK" → 3 RUM IDs via fuzzy match)
4. Executes query:
   - Cache check (TF-IDF similarity)
   - If cache hit (≥0.75): Use cached SQL, skip LLM (~150ms total)
   - If cache miss: Call LLM with 10 examples (~3-6s), validate SQL, execute
5. Processes results:
   - Applies color coding (Red/Yellow/Green thresholds)
   - Validates against project mapping
   - Returns APIResponseModel structure

**Output:**
```python
{
  "status": "success",
  "totalProjectCount": 1,
  "projectsData": {
    "Bookfairs-CPTK-PROD": {
      "app_identifier": "7dc7d8b8...",
      "page_latency_ms": 890.0,
      "status_color": "Yellow"
    }
  },
  "issueCount": {"red_issue": 0, "yellow_issue": 1, "green_issue": 0}
}
```

### Fallback Behavior

The SQL Agent uses a **3-tier fallback strategy** when primary LLM generation fails:

**Tier 1: LLM-Generated SQL** (Primary)
- Uses OpenAI GPT-4.1 
- With 10 best-match examples from query library
- Includes Section 7a runtime-validated RUM/APM IDs
- Typical latency: 2-5 seconds (LLM call)

**Tier 2: Keyword-Matched Hardcoded Query** (Fallback 1)
- Triggered if: LLM fails after 3 attempts
- Matches keywords in user query to 107 verified queries in `query_library.json`
- Example: "show me performance" → matches category `PERFORMANCE_ANALYSIS`
- Typical latency: 100-300ms (cache hit)

**Tier 3: Generic Fallback Query** (Fallback 2)
- Triggered if: No keyword match found
- Returns basic aggregated metrics for all applications
- Generic SQL: `SELECT app_name, AVG(value_ms) FROM ... GROUP BY app_name`
- Typical latency: 500-1000ms (database query)

**Error Handling:**
- If database is unreachable: Returns `status: "error"` with error message
- If no data found: Returns `status: "success"` with empty `projectsData`
- If validation fails 3 times: Returns `status: "error"` with validation error

