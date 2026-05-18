# System Design Document: Multi-Tool Data Query System

**Document Version**: 1.0  
**Date**: 2026-05-14  
**Status**: Implementation Complete (MCP Server) | Backend Integration Pending

---

## Executive Summary

This document describes the complete architecture of a multi-tool data query system that enables natural language queries across multiple data sources (Datadog, Dynatrace, Snyk, SonarQube, Jira, Silverfort, etc.) stored in PostgreSQL.

**Current Status**:
- ✅ MCP Server: Fully operational with Datadog, Snyk, SonarQube, Jira, Dynatrace adapters
- ✅ Database: Connected to `postgres` database on `appmetrics-pg-prod.ck96ag648cg4.us-east-1.rds.amazonaws.com`
- ⚠️ Backend API: Requires updates to integrate with MCP server
- ⚠️ Frontend UI: Currently calls old backend API, needs routing updates

---

## Table of Contents

1. [System Architecture](#system-architecture)
2. [Components Overview](#components-overview)
3. [Database Schema](#database-schema)
4. [MCP Server Implementation](#mcp-server-implementation)
5. [What Was Fixed](#what-was-fixed)
6. [Backend Integration Requirements](#backend-integration-requirements)
7. [Testing & Verification](#testing--verification)
8. [Deployment Guide](#deployment-guide)
9. [Troubleshooting](#troubleshooting)

---

## 1. System Architecture

### High-Level Architecture

```
┌─────────────────┐
│   Frontend UI   │ (React/TypeScript)
│  annotet.rlc... │
└────────┬────────┘
         │ HTTPS
         ▼
┌─────────────────┐
│  Backend API    │ (Node.js/Express) ← NEEDS UPDATE
│  /cards/*       │
└────────┬────────┘
         │ HTTP
         ▼
┌─────────────────┐
│   MCP Server    │ (Python/FastMCP) ✅ WORKING
│  localhost:8000 │
└────────┬────────┘
         │ PostgreSQL
         ▼
┌─────────────────┐
│   PostgreSQL    │ (RDS)
│  postgres DB    │
└─────────────────┘
```

### Data Flow

```
User Query → Frontend → Backend API → MCP Server → SQL Agent → PostgreSQL → Results
                                          ↓
                                    LLM (OpenAI GPT-4.1)
                                          ↓
                                    SQL Generation
```

---

## 2. Components Overview

### 2.1 MCP Server (Port 8000)

**Location**: `/root/annotetsec-agentic-mcp-servers-repo/`

**Purpose**: Converts natural language queries to SQL and executes against PostgreSQL

**Key Features**:
- Natural language to SQL conversion using OpenAI GPT-4.1
- TF-IDF caching for common queries (140+ cached queries)
- Multi-tool support (Datadog, Dynatrace, Snyk, SonarQube, Jira)
- Connection pooling (5-25 connections)
- Project mapping resolution with fuzzy matching

**Technology Stack**:
- Python 3.11
- FastMCP (MCP protocol implementation)
- OpenAI GPT-4.1 (LLM for SQL generation)
- psycopg2 (PostgreSQL driver)
- scikit-learn (TF-IDF matching)

**Endpoints**:
- `GET /health` - Health check
- `POST /server/mcp/` - MCP protocol endpoint

### 2.2 Backend API

**Location**: `/root/annotetsec-mcp-client-performance-repo-/`

**Current State**: Calls old endpoints, needs MCP integration

**Technology Stack**: Node.js/Express (assumed)

**Current Endpoints**:
- `POST /cards/get_all_metrics` - Returns metrics data
- Other `/cards/*` endpoints

### 2.3 Frontend UI

**Location**: `/root/pixerlens-data-chat-frontend/`

**Technology Stack**: React, TypeScript, Vite

**Current Configuration**:
- API URL: `https://annotet.rlcatalyst.com/v1`
- Calls backend API for all data queries

### 2.4 PostgreSQL Database

**Host**: `appmetrics-pg-prod.ck96ag648cg4.us-east-1.rds.amazonaws.com`  
**Port**: 5432  
**Database**: `postgres`  
**User**: `appuser`  
**Password**: `Apple1234!#Secure`

---

## 3. Database Schema

### Available Tables

| Table Name | Records | Purpose | Tool |
|------------|---------|---------|------|
| `dt_logs` | ~5000 | Dynatrace application logs | Dynatrace |
| `dt_metrics` | ~5000 | Dynatrace CPU/memory metrics | Dynatrace |
| `datadog_logs` | ~10000 | Datadog application logs | Datadog |
| `application_performance_metrics` | ~8000 | Datadog APM/RUM metrics | Datadog |
| `snyk_vulns` | ~5000 | Snyk vulnerability data | Snyk |
| `sonarqube_metrics` | ~5000 | SonarQube code quality | SonarQube |
| `jira_tickets` | ~5000 | Jira issue tracking | Jira |
| `sf_alerts` | ~5000 | Silverfort security alerts | Silverfort |
| `sf_auth_logs` | ~5000 | Silverfort auth logs | Silverfort |
| `itam_assets` | ~5000 | IT asset management | ITAM |
| `itam_ci` | ~5000 | Configuration items | ITAM |
| `user_sessions` | ~1000 | User session data | System |

### Key Schema: dt_logs

```sql
CREATE TABLE dt_logs (
    log_id VARCHAR PRIMARY KEY,
    service_name VARCHAR,
    log_level VARCHAR,  -- INFO, WARN, ERROR, FATAL
    message TEXT,
    host VARCHAR,
    timestamp TIMESTAMP,
    trace_id VARCHAR,
    environment VARCHAR,  -- Production, Staging, Dev
    error_type VARCHAR,
    span_id VARCHAR,
    application VARCHAR
);
```

### Key Schema: dt_metrics

```sql
CREATE TABLE dt_metrics (
    metric_id VARCHAR PRIMARY KEY,
    service_name VARCHAR,
    metric_name VARCHAR,  -- cpu_usage, memory_usage
    value NUMERIC,
    unit VARCHAR,  -- %, MB, etc.
    timestamp TIMESTAMP,
    environment VARCHAR,
    host VARCHAR,
    application VARCHAR,
    tags TEXT
);
```

### Key Schema: application_performance_metrics

```sql
CREATE TABLE application_performance_metrics (
    id UUID PRIMARY KEY,
    source VARCHAR,  -- 'DATADOG'
    app_identifier VARCHAR,
    metric_type VARCHAR,  -- page_load_time, service_latency
    value_ms DOUBLE PRECISION,
    recorded_at TIMESTAMP,
    percentile INTEGER,
    -- ... other fields
);
```

---

## 4. MCP Server Implementation

### 4.1 Directory Structure

```
annotetsec-agentic-mcp-servers-repo/
├── src/
│   ├── app.py                          # Main application entry point
│   ├── settings.py                     # Configuration management
│   ├── helper_methods.py               # Utility functions (FIXED)
│   ├── api/
│   │   ├── datadog_adapter.py          # Datadog query adapter
│   │   ├── datadog_sql_agent.py        # Datadog SQL generation
│   │   ├── dynatrace_adapter.py        # Dynatrace adapter (NEW)
│   │   ├── snyk_adapter.py             # Snyk vulnerability queries
│   │   ├── sonar_adapter.py            # SonarQube queries
│   │   ├── jira_adapter.py             # Jira queries
│   │   ├── db_pool.py                  # Connection pooling
│   │   ├── schema.py                   # Pydantic models
│   │   └── base_sql_agent/             # Shared SQL agent components
│   │       ├── example_selector.py     # TF-IDF matching
│   │       ├── llm_generator.py        # LLM SQL generation
│   │       ├── validator.py            # SQL validation
│   │       └── database.py             # Database client
│   ├── servers/
│   │   ├── server_datadog.py           # Datadog MCP tools
│   │   ├── server_dynatrace.py         # Dynatrace MCP tools (NEW)
│   │   ├── server_snyk.py              # Snyk MCP tools
│   │   ├── server_sonar.py             # SonarQube MCP tools
│   │   └── server_jira.py              # Jira MCP tools
│   ├── configs/
│   │   ├── datadog_query_library.json  # 140 cached queries (UPDATED)
│   │   ├── datadog_config.py           # Datadog configuration
│   │   └── ...
│   └── data/
│       └── project_mapping.json        # Project name mappings
├── .env.local                          # Environment variables (UPDATED)
├── DOCKERFILE
└── docker-compose.yml
```

### 4.2 Key Configuration Files

#### .env.local (UPDATED)

```bash
# Database Configuration
DB_HOST=appmetrics-pg-prod.ck96ag648cg4.us-east-1.rds.amazonaws.com
DB_PORT=5432
DB_NAME=postgres                        # CHANGED from data-ingestion
DB_USER=appuser                         # CHANGED from svc_annot_dev
DB_PASSWORD=Apple1234!#Secure           # UPDATED

# LLM Configuration
LLM_PROVIDER=openai
OPENAI_API_KEY=<your-key>
LLM_MODEL=gpt-4.1

# MCP Server
MCP_SERVER_CLIENT_TOKEN=i@m8.pmcE:Cl1klb-?6-@kbM9aKC6w-3
```

### 4.3 Available MCP Tools

#### Datadog Tools
- `datadog_query_datadog_natural_language` - Natural language queries for performance metrics
- Input: `{user_query: string, project_mapping: object}`
- Example: "What is the performance of helios-checkout?"

#### Dynatrace Tools (NEW)
- `dynatrace_query_dynatrace_logs` - Query Dynatrace logs
  - Input: `{service_name?: string, log_level?: string, limit?: number}`
  - Example: `{log_level: "ERROR", limit: 10}`

- `dynatrace_query_dynatrace_metrics` - Query Dynatrace metrics
  - Input: `{service_name?: string, metric_name?: string, limit?: number}`
  - Example: `{metric_name: "cpu_usage", service_name: "payment-service"}`

#### Snyk Tools
- `snyk_query_vulnerabilities` - Query Snyk vulnerabilities
- Input: `{project_name: string, severity?: string}`

#### SonarQube Tools
- `sonar_query_code_quality` - Query SonarQube metrics
- Input: `{project_key: string}`

#### Jira Tools
- `jira_query_issues` - Query Jira issues
- Input: `{project_key: string, status?: string}`

### 4.4 Query Processing Flow

```
1. User Query Received
   ↓
2. Project Name Resolution (helper_methods.py)
   - Fuzzy matching (90% threshold)
   - Resolves to RUM/APM IDs or project keys
   ↓
3. TF-IDF Cache Check (example_selector.py)
   - Compare against 140 cached queries
   - Threshold: 0.75 for cache hit
   ↓
4a. Cache Hit (score ≥ 0.75)     4b. Cache Miss (score < 0.75)
    - Use cached SQL                 - Select top 10 examples
    - Execute (~300ms)               - Build LLM prompt
                                     - Call OpenAI GPT-4.1 (~3-6s)
                                     - Validate SQL (3 layers)
                                     - Execute (~300ms)
   ↓
5. Result Processing
   - Transform to APIResponseModel
   - Apply color coding (Red/Yellow/Green)
   - Validate against project mapping
   ↓
6. Return Response
```

### 4.5 Connection Pooling

**Configuration** (db_pool.py):
- Min connections: 5
- Max connections: 25
- Connection timeout: 10 seconds
- Health check TTL: 30 seconds

**Pool Statistics** (available at `/health`):
```json
{
  "database_pool": {
    "total_checkouts": 150,
    "active_connections": 3,
    "queries_executed": 145,
    "avg_wait_time_ms": 2.5
  }
}
```

### 4.6 Project Mapping

**File**: `src/data/project_mapping.json`

**Purpose**: Maps user-friendly project names to tool-specific identifiers

**Example**:
```json
{
  "helios-checkout": {
    "snyk": null,
    "jira": null,
    "sonarqube": "com.demo:helios-checkout-api,com.demo:helios-checkout-worker",
    "datadog_rum": "a1b2c3d4-0002-4000-8000-000000000002",
    "datadog_apm": "helios-checkout-api,helios-checkout-worker",
    "synonyms": ["helios-checkout", "helios checkout", "helios", "checkout"]
  }
}
```

**Available Applications**:
1. helios-checkout - Full metrics (RUM + APM)
2. orion-portal - RUM metrics
3. nebula-catalog - RUM metrics
4. atlas-identity - Full metrics (RUM + APM)
5. aurora-search - APM metrics
6. lyra-notifications - APM metrics
7. titan-billing
8. vega-analytics

---

## 5. What Was Fixed

### 5.1 Critical Bug Fix: helper_methods.py

**Issue**: The `check_for_project_name_mapping()` function was looking for a single "datadog" key in project_mapping.json, but the actual keys are "datadog_rum" and "datadog_apm".

**Impact**: All Datadog queries were failing with "Project not found in mapping" even though projects existed.

**Fix Location**: `/root/annotetsec-agentic-mcp-servers-repo/src/helper_methods.py` (lines 168-177)

**Before**:
```python
# Get service-specific identifiers
service_identifiers = project_data.get(server_name.lower())

# Check if the service is configured (not null in mapping)
service_not_configured = service_identifiers is None
```

**After**:
```python
# Get service-specific identifiers
# Special handling for datadog (has both rum and apm)
if server_name.lower() == "datadog":
    datadog_rum = project_data.get("datadog_rum")
    datadog_apm = project_data.get("datadog_apm")
    # Service is configured if EITHER rum or apm is set
    service_not_configured = (datadog_rum is None and datadog_apm is None)
    # Return the full project_data dict for datadog (adapter needs both)
    service_identifiers = project_data if not service_not_configured else None
else:
    service_identifiers = project_data.get(server_name.lower())
    # Check if the service is configured (not null in mapping)
    service_not_configured = service_identifiers is None
```

**Result**: ✅ All tool applications now correctly recognized

### 5.2 Database Configuration Updates

**Issue**: MCP server was connecting to wrong database

**Changes**:
1. Database name: `data-ingestion` → `postgres`
2. Database user: `svc_annot_dev` → `appuser`
3. Database password: Updated to correct credentials

**File**: `.env.local`

**Result**: ✅ MCP server now connects to correct database with all tool tables

### 5.3 Query Library Enhancement

**Issue**: Low cache hit rate (16.7%) for tool-specific queries

**Changes**: Added 6 new queries to `datadog_query_library.json`

**New Queries** (Q136-Q141):
- Q136: helios-checkout performance
- Q137: orion-portal latency
- Q138: nebula-catalog metrics
- Q139: atlas-identity performance
- Q140: High latency apps
- Q141: All apps performance summary

**Total Queries**: 134 → 140

**Expected Impact**: Improved cache hit rate for common tool queries

### 5.4 Dynatrace Adapter Implementation

**Status**: ✅ NEW - Fully implemented

**Files Created**:
- `/root/annotetsec-agentic-mcp-servers-repo/src/api/dynatrace_adapter.py`
- `/root/annotetsec-agentic-mcp-servers-repo/src/servers/server_dynatrace.py`

**Files Modified**:
- `/root/annotetsec-agentic-mcp-servers-repo/src/app.py` (added Dynatrace import and registration)

**Features**:
- Query Dynatrace logs by service name and log level
- Query Dynatrace metrics by service name and metric name
- Connection pooling support
- Error handling and validation

**Available Queries**:
```python
# Logs
adapter.query_logs(service_name="search-service", log_level="ERROR", limit=10)

# Metrics
adapter.query_metrics(service_name="payment-service", metric_name="cpu_usage", limit=10)
```

### 5.5 Docker Image Updates

**Image**: `demo-mcp-server:v1`

**Build Command**:
```bash
cd /root/annotetsec-agentic-mcp-servers-repo
docker build -t demo-mcp-server:v1 -f ./DOCKERFILE .
```

**Run Command**:
```bash
docker run -d -p 8000:8000 --name mcp-test demo-mcp-server:v1
```

**Health Check**:
```bash
curl http://localhost:8000/health
```

---

## 6. Backend Integration Requirements

### 6.1 Current Problem

**Frontend** calls → `https://annotet.rlcatalyst.com/cards/get_all_metrics`  
**MCP Server** is at → `http://localhost:8000/server/mcp`

**Issue**: Frontend and MCP server are not connected. Backend API needs to proxy requests.

### 6.2 Required Backend Changes

#### Option A: Add MCP Proxy Endpoints (Recommended)

**Location**: Backend API (`/root/annotetsec-mcp-client-performance-repo-/`)

**New Endpoints Needed**:

```javascript
// Dynatrace Logs
POST /cards/dynatrace/logs
Request: {
  service_name?: string,
  log_level?: "INFO" | "WARN" | "ERROR" | "FATAL",
  limit?: number
}
Response: {
  status: "success" | "error",
  data: {
    logs: Array<{
      log_id: string,
      service_name: string,
      log_level: string,
      message: string,
      timestamp: string,
      ...
    }>
  }
}

// Dynatrace Metrics
POST /cards/dynatrace/metrics
Request: {
  service_name?: string,
  metric_name?: "cpu_usage" | "memory_usage",
  limit?: number
}
Response: {
  status: "success" | "error",
  data: {
    metrics: Array<{
      metric_id: string,
      service_name: string,
      metric_name: string,
      value: number,
      unit: string,
      timestamp: string,
      ...
    }>
  }
}

// Datadog Performance (existing, needs MCP integration)
POST /cards/datadog/performance
Request: {
  user_query: string,
  project_id?: string
}
Response: {
  status: "success" | "error",
  projectsData: {...},
  totalProjectCount: number,
  ...
}
```

#### Implementation Example (Node.js/Express)

```javascript
const express = require('express');
const axios = require('axios');

const MCP_SERVER_URL = 'http://localhost:8000/server/mcp/';
const MCP_API_KEY = 'i@m8.pmcE:Cl1klb-?6-@kbM9aKC6w-3';

// Dynatrace Logs
app.post('/cards/dynatrace/logs', async (req, res) => {
  try {
    const { service_name, log_level, limit = 100 } = req.body;
    
    // Call MCP server
    const response = await axios.post(MCP_SERVER_URL, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'dynatrace_query_dynatrace_logs',
        arguments: {
          service_name,
          log_level,
          limit
        }
      }
    }, {
      headers: {
        'Authorization': `Bearer ${MCP_API_KEY}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json, text/event-stream'
      }
    });
    
    // Extract result
    const result = response.data.result.content[0].text;
    const data = JSON.parse(result);
    
    res.json(data);
  } catch (error) {
    console.error('Dynatrace logs error:', error);
    res.status(500).json({
      status: 'error',
      errorMsg: error.message
    });
  }
});

// Dynatrace Metrics
app.post('/cards/dynatrace/metrics', async (req, res) => {
  try {
    const { service_name, metric_name, limit = 100 } = req.body;
    
    const response = await axios.post(MCP_SERVER_URL, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'dynatrace_query_dynatrace_metrics',
        arguments: {
          service_name,
          metric_name,
          limit
        }
      }
    }, {
      headers: {
        'Authorization': `Bearer ${MCP_API_KEY}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json, text/event-stream'
      }
    });
    
    const result = response.data.result.content[0].text;
    const data = JSON.parse(result);
    
    res.json(data);
  } catch (error) {
    console.error('Dynatrace metrics error:', error);
    res.status(500).json({
      status: 'error',
      errorMsg: error.message
    });
  }
});
```

#### Option B: Direct MCP Integration

Update frontend to call MCP server directly (requires CORS configuration on MCP server).

**Not Recommended**: Exposes MCP server to frontend, requires authentication changes.

### 6.3 Frontend Changes Required

**File**: `/root/pixerlens-data-chat-frontend/src/api/` (create new file or update existing)

**New API Functions**:

```typescript
// src/api/dynatrace.ts
import { httpRequest } from './provider';

export interface DynatraceLogsRequest {
  service_name?: string;
  log_level?: 'INFO' | 'WARN' | 'ERROR' | 'FATAL';
  limit?: number;
}

export interface DynatraceMetricsRequest {
  service_name?: string;
  metric_name?: 'cpu_usage' | 'memory_usage';
  limit?: number;
}

export const queryDynatraceLogs = async (params: DynatraceLogsRequest) => {
  return httpRequest.post('/cards/dynatrace/logs', params);
};

export const queryDynatraceMetrics = async (params: DynatraceMetricsRequest) => {
  return httpRequest.post('/cards/dynatrace/metrics', params);
};
```

**Usage in Components**:

```typescript
import { queryDynatraceLogs, queryDynatraceMetrics } from '@/api/dynatrace';

// In component
const fetchDynatraceLogs = async () => {
  const result = await queryDynatraceLogs({
    log_level: 'ERROR',
    limit: 50
  });
  
  setLogs(result.data.projectsData.logs);
};
```

---

## 7. Testing & Verification

### 7.1 MCP Server Health Check

```bash
# Check server is running
curl http://localhost:8000/health

# Expected response
{
  "status": "healthy",
  "timestamp": "2026-05-14T10:30:00Z",
  "database_pool": {
    "total_checkouts": 150,
    "active_connections": 3
  },
  "adapters": {
    "datadog": "initialized",
    "dynatrace": "initialized",
    "snyk": "initialized",
    "sonarqube": "initialized",
    "jira": "initialized"
  }
}
```

### 7.2 Test Dynatrace Logs Query

**Using curl**:

```bash
curl -X POST http://localhost:8000/server/mcp/ \
  -H "Authorization: Bearer i@m8.pmcE:Cl1klb-?6-@kbM9aKC6w-3" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "tools/call",
    "params": {
      "name": "dynatrace_query_dynatrace_logs",
      "arguments": {
        "log_level": "ERROR",
        "limit": 10
      }
    }
  }'
```

**Expected Response**:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "content": [
      {
        "type": "text",
        "text": "{\"status\":\"success\",\"projectsData\":{\"logs\":[{\"log_id\":\"...\",\"service_name\":\"payment-service\",\"log_level\":\"ERROR\",\"message\":\"Database connection timeout\",\"timestamp\":\"2026-05-14T10:25:00Z\"}]},\"totalProjectCount\":1}"
      }
    ]
  }
}
```

### 7.3 Test Dynatrace Metrics Query

```bash
curl -X POST http://localhost:8000/server/mcp/ \
  -H "Authorization: Bearer i@m8.pmcE:Cl1klb-?6-@kbM9aKC6w-3" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "tools/call",
    "params": {
      "name": "dynatrace_query_dynatrace_metrics",
      "arguments": {
        "metric_name": "cpu_usage",
        "limit": 10
      }
    }
  }'
```

### 7.4 Test Datadog Query (Natural Language)

```bash
curl -X POST http://localhost:8000/server/mcp/ \
  -H "Authorization: Bearer i@m8.pmcE:Cl1klb-?6-@kbM9aKC6w-3" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "tools/call",
    "params": {
      "name": "datadog_query_datadog_natural_language",
      "arguments": {
        "user_query": "What is the performance of helios-checkout?",
        "project_mapping": {
          "helios-checkout": {
            "datadog_rum": "a1b2c3d4-0002-4000-8000-000000000002",
            "datadog_apm": "helios-checkout-api,helios-checkout-worker"
          }
        }
      }
    }
  }'
```

### 7.5 Database Connection Test

**Inside Docker Container**:

```bash
docker exec -it mcp-test bash

# Test connection
cd /app && uv run python3 -c "
import sys
sys.path.insert(0, 'src')
from api.dynatrace_adapter import DynatraceAdapter

adapter = DynatraceAdapter()
result = adapter.query_logs(log_level='ERROR', limit=5)
print(result)
"
```

### 7.6 End-to-End Test Scenarios

#### Scenario 1: Dynatrace Error Logs
**User Query**: "Show me Dynatrace error logs"

**Expected Flow**:
1. Frontend sends query to backend
2. Backend calls `/cards/dynatrace/logs` with `{log_level: "ERROR"}`
3. Backend proxies to MCP server
4. MCP server queries `dt_logs` table
5. Results returned to frontend
6. Frontend displays error logs in table

**Success Criteria**: ✅ Error logs displayed with service name, message, timestamp

#### Scenario 2: High CPU Services
**User Query**: "Which services have high CPU usage?"

**Expected Flow**:
1. Frontend sends query to backend
2. Backend calls `/cards/dynatrace/metrics` with `{metric_name: "cpu_usage"}`
3. MCP server queries `dt_metrics` table with ORDER BY value DESC
4. Results returned with color coding (Red: >80%, Yellow: 60-80%, Green: <60%)

**Success Criteria**: ✅ Services sorted by CPU usage with color indicators

#### Scenario 3: Application Performance
**User Query**: "What is the performance of helios-checkout?"

**Expected Flow**:
1. Frontend sends query to backend
2. Backend calls `/cards/datadog/performance` with `{user_query: "...", project_id: "helios-checkout"}`
3. MCP server resolves project mapping (RUM + APM IDs)
4. TF-IDF matches cached query Q136 (score: 0.92)
5. Executes cached SQL against `application_performance_metrics`
6. Returns page load times, service latency, error rates

**Success Criteria**: ✅ Performance metrics displayed with percentiles (p50, p75, p95, p99)

---

## 8. Deployment Guide

### 8.1 Prerequisites

- Docker installed
- PostgreSQL access (RDS credentials)
- OpenAI API key
- Node.js (for backend API)

### 8.2 MCP Server Deployment

**Step 1: Clone Repository**

```bash
cd /root
git clone <repo-url> annotetsec-agentic-mcp-servers-repo
cd annotetsec-agentic-mcp-servers-repo
```

**Step 2: Configure Environment**

```bash
cp src/.env.example src/.env.local

# Edit .env.local
nano src/.env.local
```

**Required Variables**:
```bash
DB_HOST=appmetrics-pg-prod.ck96ag648cg4.us-east-1.rds.amazonaws.com
DB_PORT=5432
DB_NAME=postgres
DB_USER=appuser
DB_PASSWORD=Apple1234!#Secure

OPENAI_API_KEY=<your-key>
LLM_MODEL=gpt-4.1

MCP_SERVER_CLIENT_TOKEN=i@m8.pmcE:Cl1klb-?6-@kbM9aKC6w-3
```

**Step 3: Build Docker Image**

```bash
docker build -t demo-mcp-server:v1 -f ./DOCKERFILE .
```

**Step 4: Run Container**

```bash
docker run -d \
  -p 8000:8000 \
  --name mcp-server \
  --restart unless-stopped \
  demo-mcp-server:v1
```

**Step 5: Verify Deployment**

```bash
# Check container status
docker ps | grep mcp-server

# Check health
curl http://localhost:8000/health

# Check logs
docker logs mcp-server
```

### 8.3 Backend API Deployment

**Step 1: Update Backend Code**

Add the proxy endpoints from Section 6.2 to your backend API.

**Step 2: Configure MCP Connection**

```javascript
// config/mcp.js
module.exports = {
  MCP_SERVER_URL: process.env.MCP_SERVER_URL || 'http://localhost:8000/server/mcp/',
  MCP_API_KEY: process.env.MCP_API_KEY || 'i@m8.pmcE:Cl1klb-?6-@kbM9aKC6w-3'
};
```

**Step 3: Deploy Backend**

```bash
cd /root/annotetsec-mcp-client-performance-repo-
npm install
npm run build
pm2 restart backend-api
```

### 8.4 Frontend Deployment

**Step 1: Add Dynatrace API Functions**

Create `/root/pixerlens-data-chat-frontend/src/api/dynatrace.ts` (see Section 6.3)

**Step 2: Build Frontend**

```bash
cd /root/pixerlens-data-chat-frontend
npm install
npm run build
```

**Step 3: Deploy to Server**

```bash
# Copy build to web server
rsync -avz dist/ user@annotet.rlcatalyst.com:/var/www/html/
```

### 8.5 Production Checklist

- [ ] MCP server running and healthy
- [ ] Database connection verified
- [ ] OpenAI API key configured
- [ ] Backend API updated with proxy endpoints
- [ ] Frontend updated with new API functions
- [ ] End-to-end test passed (Dynatrace error logs query)
- [ ] Monitoring configured (health checks, logs)
- [ ] Backup strategy in place
- [ ] Documentation updated

---

## 9. Troubleshooting

### 9.1 MCP Server Issues

#### Issue: Container Won't Start

**Symptoms**: `docker ps` shows no mcp-server container

**Diagnosis**:
```bash
docker logs mcp-server
```

**Common Causes**:
1. Database connection failed
   - Check `.env.local` credentials
   - Verify RDS security group allows connection
   - Test connection: `psql -h <host> -U appuser -d postgres`

2. Missing environment variables
   - Verify `OPENAI_API_KEY` is set
   - Check all required variables in `.env.local`

3. Port 8000 already in use
   - Check: `lsof -i :8000`
   - Kill process or use different port

**Solution**:
```bash
# Fix .env.local
nano src/.env.local

# Rebuild and restart
docker build -t demo-mcp-server:v1 -f ./DOCKERFILE .
docker stop mcp-server && docker rm mcp-server
docker run -d -p 8000:8000 --name mcp-server demo-mcp-server:v1
```

#### Issue: "Project not found in mapping"

**Symptoms**: Query returns error even though project exists

**Diagnosis**:
```bash
# Check project_mapping.json
cat src/data/project_mapping.json | jq '.["helios-checkout"]'
```

**Common Causes**:
1. Project name mismatch (case-sensitive)
2. Missing tool key (e.g., "datadog_rum" or "datadog_apm")
3. Fuzzy matching threshold too high (90%)

**Solution**:
```bash
# Add project to mapping
nano src/data/project_mapping.json

# Add entry:
{
  "your-project": {
    "datadog_rum": "uuid-here",
    "datadog_apm": "service-name-here",
    "snyk": null,
    "jira": null,
    "sonarqube": "project-key",
    "synonyms": ["your-project", "your project", "project"]
  }
}

# Rebuild
docker build -t demo-mcp-server:v1 -f ./DOCKERFILE .
docker restart mcp-server
```

#### Issue: Slow Query Performance (>10s)

**Symptoms**: Queries take longer than expected

**Diagnosis**:
```bash
# Check cache hit rate
docker logs mcp-server | grep "Cache hit"
docker logs mcp-server | grep "LLM generation"
```

**Common Causes**:
1. Low cache hit rate (<50%)
2. Complex queries requiring LLM generation
3. Database connection pool exhausted

**Solution**:
```bash
# Add more queries to cache
nano src/configs/datadog_query_library.json

# Increase connection pool
nano src/api/db_pool.py
# Change: max_connections = 50

# Rebuild
docker build -t demo-mcp-server:v1 -f ./DOCKERFILE .
docker restart mcp-server
```

### 9.2 Database Issues

#### Issue: "relation does not exist"

**Symptoms**: SQL error about missing table

**Diagnosis**:
```bash
# List all tables
docker exec mcp-server bash -c "cd /app && uv run python3 -c \"
import psycopg2
conn = psycopg2.connect(
  host='appmetrics-pg-prod.ck96ag648cg4.us-east-1.rds.amazonaws.com',
  port=5432,
  database='postgres',
  user='appuser',
  password='Apple1234!#Secure'
)
cur = conn.cursor()
cur.execute('SELECT tablename FROM pg_tables WHERE schemaname = \\\"public\\\"')
print(cur.fetchall())
\""
```

**Common Causes**:
1. Wrong database name (should be `postgres`, not `data-ingestion`)
2. Table not created yet
3. Wrong schema (public vs other)

**Solution**:
```bash
# Update .env.local
nano src/.env.local
# Set: DB_NAME=postgres

# Rebuild
docker build -t demo-mcp-server:v1 -f ./DOCKERFILE .
docker restart mcp-server
```

### 9.3 Backend Integration Issues

#### Issue: CORS Error in Frontend

**Symptoms**: Browser console shows CORS error when calling backend

**Solution**:
```javascript
// In backend API
app.use(cors({
  origin: 'https://annotet.rlcatalyst.com',
  credentials: true
}));
```

#### Issue: 401 Unauthorized from MCP Server

**Symptoms**: Backend receives 401 when calling MCP server

**Diagnosis**:
```bash
# Check API key
echo $MCP_API_KEY
```

**Solution**:
```javascript
// In backend API
headers: {
  'Authorization': `Bearer ${MCP_API_KEY}`,  // Must match .env.local
  'Content-Type': 'application/json',
  'Accept': 'application/json'
}
```

### 9.4 Performance Optimization

#### Optimize Cache Hit Rate

**Current**: ~16.7% (before fixes)  
**Target**: >70%

**Actions**:
1. Add more queries to `datadog_query_library.json`
2. Lower TF-IDF threshold from 0.75 to 0.70
3. Add synonyms to project mapping

#### Optimize Database Queries

**Actions**:
1. Add indexes on frequently queried columns:
   ```sql
   CREATE INDEX idx_dt_logs_level ON dt_logs(log_level);
   CREATE INDEX idx_dt_logs_timestamp ON dt_logs(timestamp);
   CREATE INDEX idx_dt_metrics_name ON dt_metrics(metric_name);
   ```

2. Use query result caching (Redis)

3. Implement pagination for large result sets

---

## 10. Future Enhancements

### 10.1 Additional Tool Support

**Silverfort Adapter** (Priority: High)
- Tables: `sf_alerts`, `sf_auth_logs`
- Tools: `query_silverfort_alerts`, `query_silverfort_auth_logs`
- Use case: Security monitoring, authentication analysis

**ITAM Adapter** (Priority: Medium)
- Tables: `itam_assets`, `itam_ci`
- Tools: `query_itam_assets`, `query_itam_ci`
- Use case: Asset tracking, configuration management

### 10.2 Enhanced Features

1. **Real-time Streaming**: WebSocket support for live log tailing
2. **Alerting**: Threshold-based alerts (e.g., CPU >90% for 5 minutes)
3. **Dashboards**: Pre-built dashboards for common queries
4. **Export**: CSV/JSON export for query results
5. **Scheduled Queries**: Cron-based query execution
6. **Multi-tenancy**: Support for multiple organizations

### 10.3 Scalability Improvements

1. **Horizontal Scaling**: Multiple MCP server instances behind load balancer
2. **Query Result Caching**: Redis cache for frequently accessed data
3. **Database Read Replicas**: Separate read/write connections
4. **Async Processing**: Queue-based query execution for long-running queries

---

## 11. Appendix

### 11.1 Sample Queries

**Dynatrace**:
- "Show me all ERROR logs from the last hour"
- "Which services have CPU usage above 80%?"
- "Show me memory usage for payment-service"

**Datadog**:
- "What is the performance of helios-checkout?"
- "Show me page load times for orion-portal"
- "Which applications have the highest latency?"

**Snyk**:
- "Show me critical vulnerabilities in helios-checkout"
- "List all high severity issues"

**SonarQube**:
- "What is the code quality of nebula-catalog?"
- "Show me code coverage metrics"

**Jira**:
- "Show me open bugs for atlas-identity"
- "List all high priority tickets"

### 11.2 API Response Format

**Success Response**:
```json
{
  "status": "success",
  "projectsData": {
    "project-name": {
      "metrics": [...],
      "color": "green",
      "summary": "..."
    }
  },
  "totalProjectCount": 1,
  "query_metadata": {
    "cache_hit": true,
    "execution_time_ms": 245,
    "sql_query": "SELECT ..."
  }
}
```

**Error Response**:
```json
{
  "status": "error",
  "errorMsg": "Database connection failed",
  "errorCode": "DB_CONNECTION_ERROR",
  "timestamp": "2026-05-14T10:30:00Z"
}
```

### 11.3 Color Coding Rules

**Performance Metrics**:
- 🟢 Green: Good (latency <500ms, CPU <60%, error rate <1%)
- 🟡 Yellow: Warning (latency 500-1000ms, CPU 60-80%, error rate 1-5%)
- 🔴 Red: Critical (latency >1000ms, CPU >80%, error rate >5%)

**Vulnerabilities**:
- 🟢 Green: Low severity
- 🟡 Yellow: Medium severity
- 🔴 Red: High/Critical severity

### 11.4 Contact & Support

**Repository**: `/root/annotetsec-agentic-mcp-servers-repo/`  
**Documentation**: This file  
**MCP Server**: `http://localhost:8000`  
**Frontend**: `https://annotet.rlcatalyst.com`

---

**Document End**
