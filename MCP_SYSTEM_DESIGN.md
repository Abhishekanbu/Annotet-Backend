# Multi-Tool Data Query System - Design Document

**Version**: 1.0  
**Date**: May 14, 2026  
**Status**: MCP Server ✅ Complete | Backend Integration ⚠️ Pending

---

## 📋 Table of Contents

1. [System Overview](#system-overview)
2. [High-Level Architecture](#high-level-architecture)
3. [Files Changed](#files-changed)
4. [Database Schema](#database-schema)
5. [How to Add New Data](#how-to-add-new-data)
6. [Backend Integration Guide](#backend-integration-guide)
7. [Deployment Steps](#deployment-steps)
8. [Testing](#testing)

---

## 1. System Overview

### What This System Does

Enables natural language queries across multiple monitoring and security tools:
- **Datadog** - Application performance metrics (APM/RUM)
- **Dynatrace** - Logs and infrastructure metrics
- **Snyk** - Security vulnerabilities
- **SonarQube** - Code quality metrics
- **Jira** - Issue tracking
- **Silverfort** - Security alerts (ready to add)

### Key Features

- 🤖 Natural language to SQL conversion using GPT-4.1
- ⚡ TF-IDF caching for fast queries (140+ cached queries)
- 🔄 Connection pooling (5-25 connections)
- 🎯 Project name fuzzy matching (90% threshold)
- 🎨 Color-coded results (Red/Yellow/Green)

---

## 2. High-Level Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                        USER QUERY                            │
│              "Show me Dynatrace error logs"                  │
└────────────────────────┬────────────────────────────────────┘
                         │
                         ▼
┌─────────────────────────────────────────────────────────────┐
│                     FRONTEND (React)                         │
│              https://annotet.rlcatalyst.com                  │
│                                                              │
│  - Captures user query                                       │
│  - Calls backend API                                         │
└────────────────────────┬────────────────────────────────────┘
                         │ HTTPS
                         ▼
┌─────────────────────────────────────────────────────────────┐
│              BACKEND API (Node.js/Express)                   │
│                                                              │
│  Endpoints:                                                  │
│  - POST /cards/dynatrace/logs      ⚠️ NEEDS TO BE ADDED     │
│  - POST /cards/dynatrace/metrics   ⚠️ NEEDS TO BE ADDED     │
│  - POST /cards/datadog/performance                           │
└────────────────────────┬────────────────────────────────────┘
                         │ HTTP
                         ▼
┌─────────────────────────────────────────────────────────────┐
│              MCP SERVER (Python/FastMCP)                     │
│                  localhost:8000                              │
│                                                              │
│  ✅ Datadog Adapter    - application_performance_metrics     │
│  ✅ Dynatrace Adapter  - dt_logs, dt_metrics                 │
│  ✅ Snyk Adapter       - snyk_vulns                          │
│  ✅ SonarQube Adapter  - sonarqube_metrics                   │
│  ✅ Jira Adapter       - jira_tickets                        │
│                                                              │
│  Query Processing:                                           │
│  1. TF-IDF Cache Check (140 queries)                         │
│  2. If miss → LLM Generation (GPT-4.1)                       │
│  3. SQL Validation (3 layers)                                │
│  4. Execute Query                                            │
│  5. Color Code Results                                       │
└────────────────────────┬────────────────────────────────────┘
                         │ PostgreSQL
                         ▼
┌─────────────────────────────────────────────────────────────┐
│                   POSTGRESQL (RDS)                           │
│   appmetrics-pg-prod.ck96ag648cg4.us-east-1.rds...          │
│                                                              │
│  Database: postgres                                          │
│  User: appuser                                               │
│                                                              │
│  Tables:                                                     │
│  - dt_logs                    (~5000 rows)                   │
│  - dt_metrics                 (~5000 rows)                   │
│  - datadog_logs               (~10000 rows)                  │
│  - application_performance_metrics (~8000 rows)              │
│  - snyk_vulns                 (~5000 rows)                   │
│  - sonarqube_metrics          (~5000 rows)                   │
│  - jira_tickets               (~5000 rows)                   │
│  - sf_alerts                  (~5000 rows)                   │
│  - sf_auth_logs               (~5000 rows)                   │
│  - itam_assets                (~5000 rows)                   │
└─────────────────────────────────────────────────────────────┘
```

---

## 3. Files Changed

### 3.1 Critical Bug Fix

**File**: `/root/annotetsec-agentic-mcp-servers-repo/src/helper_methods.py`

**Lines**: 168-177

**Problem**: Function was looking for single "datadog" key but mapping has "datadog_rum" and "datadog_apm"

**Before**:
```python
service_identifiers = project_data.get(server_name.lower())
service_not_configured = service_identifiers is None
```

**After**:
```python
# Special handling for datadog (has both rum and apm)
if server_name.lower() == "datadog":
    datadog_rum = project_data.get("datadog_rum")
    datadog_apm = project_data.get("datadog_apm")
    service_not_configured = (datadog_rum is None and datadog_apm is None)
    service_identifiers = project_data if not service_not_configured else None
else:
    service_identifiers = project_data.get(server_name.lower())
    service_not_configured = service_identifiers is None
```

**Impact**: ✅ All Datadog projects now correctly recognized

---

### 3.2 New Files Created

#### Dynatrace Adapter
**File**: `/root/annotetsec-agentic-mcp-servers-repo/src/api/dynatrace_adapter.py`

```python
class DynatraceAdapter:
    def query_logs(self, service_name=None, log_level=None, limit=100):
        """Query dt_logs table"""
        
    def query_metrics(self, service_name=None, metric_name=None, limit=100):
        """Query dt_metrics table"""
```

#### Dynatrace MCP Server
**File**: `/root/annotetsec-agentic-mcp-servers-repo/src/servers/server_dynatrace.py`

```python
@mcp.tool()
def query_dynatrace_logs(service_name: str = None, 
                         log_level: str = None, 
                         limit: int = 100):
    """Query Dynatrace logs"""

@mcp.tool()
def query_dynatrace_metrics(service_name: str = None,
                            metric_name: str = None,
                            limit: int = 100):
    """Query Dynatrace metrics"""
```

---

### 3.3 Modified Files

#### Main Application
**File**: `/root/annotetsec-agentic-mcp-servers-repo/src/app.py`

**Changes**: Added Dynatrace server registration

```python
# Added import
from servers.server_dynatrace import mcp as mcp_dynatrace

# Added registration
setup_mcp_server(mcp_dynatrace, "dynatrace")
```

#### Environment Configuration
**File**: `/root/annotetsec-agentic-mcp-servers-repo/src/.env.local`

**Changes**:
```bash
# Before
DB_NAME=data-ingestion
DB_USER=svc_annot_dev
DB_PASSWORD=<old-password>

# After
DB_NAME=postgres                    # ✅ Changed
DB_USER=appuser                     # ✅ Changed
DB_PASSWORD=Apple1234!#Secure       # ✅ Changed
```

#### Query Library Enhancement
**File**: `/root/annotetsec-agentic-mcp-servers-repo/src/configs/datadog_query_library.json`

**Changes**: Added 6 new queries (Q136-Q141)

```json
{
  "Q136": {
    "question": "What is the performance of helios-checkout?",
    "sql": "SELECT metric_type, AVG(value_ms)..."
  },
  "Q137": {
    "question": "Show me orion-portal latency",
    "sql": "SELECT metric_type, AVG(value_ms)..."
  }
  // ... Q138-Q141
}
```

**Total Queries**: 134 → 140

---

## 4. Database Schema

### 4.1 Connection Details

```
Host: appmetrics-pg-prod.ck96ag648cg4.us-east-1.rds.amazonaws.com
Port: 5432
Database: postgres
User: appuser
Password: Apple1234!#Secure
```

### 4.2 Key Tables

#### dt_logs (Dynatrace Logs)
```sql
CREATE TABLE dt_logs (
    log_id VARCHAR PRIMARY KEY,
    service_name VARCHAR,           -- e.g., "payment-service"
    log_level VARCHAR,              -- INFO, WARN, ERROR, FATAL
    message TEXT,                   -- Log message
    host VARCHAR,                   -- Server hostname
    timestamp TIMESTAMP,            -- When log occurred
    trace_id VARCHAR,               -- Distributed tracing ID
    environment VARCHAR,            -- Production, Staging, Dev
    error_type VARCHAR,             -- Exception type
    span_id VARCHAR,                -- Span ID for tracing
    application VARCHAR             -- Application name
);

-- Sample Data
INSERT INTO dt_logs VALUES (
    'log-001',
    'payment-service',
    'ERROR',
    'Database connection timeout after 30s',
    'prod-server-01',
    '2026-05-14 08:30:00',
    'trace-abc123',
    'Production',
    'TimeoutException',
    'span-xyz789',
    'payment-app'
);
```

#### dt_metrics (Dynatrace Metrics)
```sql
CREATE TABLE dt_metrics (
    metric_id VARCHAR PRIMARY KEY,
    service_name VARCHAR,           -- e.g., "search-service"
    metric_name VARCHAR,            -- cpu_usage, memory_usage
    value NUMERIC,                  -- Metric value
    unit VARCHAR,                   -- %, MB, ms
    timestamp TIMESTAMP,            -- When measured
    environment VARCHAR,            -- Production, Staging, Dev
    host VARCHAR,                   -- Server hostname
    application VARCHAR,            -- Application name
    tags TEXT                       -- Additional metadata
);

-- Sample Data
INSERT INTO dt_metrics VALUES (
    'metric-001',
    'search-service',
    'cpu_usage',
    85.5,
    '%',
    '2026-05-14 08:30:00',
    'Production',
    'prod-server-02',
    'search-app',
    '{"region":"us-east-1","tier":"web"}'
);
```

#### application_performance_metrics (Datadog)
```sql
CREATE TABLE application_performance_metrics (
    id UUID PRIMARY KEY,
    source VARCHAR,                 -- 'DATADOG'
    app_identifier VARCHAR,         -- RUM app ID or APM service name
    metric_type VARCHAR,            -- page_load_time, service_latency
    value_ms DOUBLE PRECISION,      -- Value in milliseconds
    recorded_at TIMESTAMP,          -- When recorded
    percentile INTEGER,             -- 50, 75, 95, 99
    error_rate DOUBLE PRECISION,    -- Error percentage
    request_count INTEGER,          -- Number of requests
    environment VARCHAR             -- Production, Staging
);

-- Sample Data
INSERT INTO application_performance_metrics VALUES (
    'uuid-001',
    'DATADOG',
    'a1b2c3d4-0002-4000-8000-000000000002',
    'page_load_time',
    450.5,
    '2026-05-14 08:30:00',
    95,
    0.5,
    1000,
    'Production'
);
```

#### snyk_vulns (Snyk Vulnerabilities)
```sql
CREATE TABLE snyk_vulns (
    vuln_id VARCHAR PRIMARY KEY,
    project_name VARCHAR,           -- e.g., "helios-checkout"
    severity VARCHAR,               -- LOW, MEDIUM, HIGH, CRITICAL
    title VARCHAR,                  -- Vulnerability title
    package_name VARCHAR,           -- Affected package
    version VARCHAR,                -- Package version
    fixed_in VARCHAR,               -- Fix version
    cve_id VARCHAR,                 -- CVE identifier
    discovered_at TIMESTAMP         -- When found
);
```

#### sonarqube_metrics (SonarQube Code Quality)
```sql
CREATE TABLE sonarqube_metrics (
    metric_id VARCHAR PRIMARY KEY,
    project_key VARCHAR,            -- e.g., "com.demo:helios-checkout-api"
    metric_name VARCHAR,            -- bugs, code_smells, coverage
    value NUMERIC,                  -- Metric value
    rating VARCHAR,                 -- A, B, C, D, E
    measured_at TIMESTAMP           -- When measured
);
```

#### jira_tickets (Jira Issues)
```sql
CREATE TABLE jira_tickets (
    ticket_id VARCHAR PRIMARY KEY,
    project_key VARCHAR,            -- e.g., "HELIOS"
    issue_type VARCHAR,             -- Bug, Story, Task
    status VARCHAR,                 -- Open, In Progress, Done
    priority VARCHAR,               -- Low, Medium, High, Critical
    summary VARCHAR,                -- Issue title
    assignee VARCHAR,               -- Assigned to
    created_at TIMESTAMP,           -- When created
    updated_at TIMESTAMP            -- Last updated
);
```

---

## 5. How to Add New Data

### 5.1 Add New Tool (Example: Silverfort)

#### Step 1: Create Adapter

**File**: `/root/annotetsec-agentic-mcp-servers-repo/src/api/silverfort_adapter.py`

```python
from api.db_pool import DatabasePool
from api.schema import APIResponseModel

class SilverfortAdapter:
    def __init__(self):
        self.pool = DatabasePool()
    
    def query_alerts(self, severity=None, limit=100):
        """Query sf_alerts table"""
        query = "SELECT * FROM sf_alerts WHERE 1=1"
        params = []
        
        if severity:
            query += " AND severity = %s"
            params.append(severity)
        
        query += f" ORDER BY timestamp DESC LIMIT {limit}"
        
        with self.pool.get_connection() as conn:
            with conn.cursor() as cur:
                cur.execute(query, params)
                results = cur.fetchall()
        
        return APIResponseModel(
            status="success",
            projectsData={"alerts": results},
            totalProjectCount=1
        )
```

#### Step 2: Create MCP Server

**File**: `/root/annotetsec-agentic-mcp-servers-repo/src/servers/server_silverfort.py`

```python
from mcp.server.fastmcp import FastMCP
from api.silverfort_adapter import SilverfortAdapter

mcp = FastMCP("Silverfort Security Alerts")
adapter = SilverfortAdapter()

@mcp.tool()
def query_silverfort_alerts(severity: str = None, limit: int = 100):
    """Query Silverfort security alerts
    
    Args:
        severity: Alert severity (LOW, MEDIUM, HIGH, CRITICAL)
        limit: Maximum number of results
    """
    result = adapter.query_alerts(severity, limit)
    return result.model_dump_json()
```

#### Step 3: Register in Main App

**File**: `/root/annotetsec-agentic-mcp-servers-repo/src/app.py`

```python
# Add import
from servers.server_silverfort import mcp as mcp_silverfort

# Add registration in setup_all_servers()
setup_mcp_server(mcp_silverfort, "silverfort")
```

#### Step 4: Rebuild Docker

```bash
cd /root/annotetsec-agentic-mcp-servers-repo
docker build -t demo-mcp-server:v1 -f ./DOCKERFILE .
docker stop mcp-server && docker rm mcp-server
docker run -d -p 8000:8000 --name mcp-server demo-mcp-server:v1
```

#### Step 5: Test

```bash
curl -X POST http://localhost:8000/server/mcp/ \
  -H "Authorization: Bearer i@m8.pmcE:Cl1klb-?6-@kbM9aKC6w-3" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "tools/call",
    "params": {
      "name": "silverfort_query_silverfort_alerts",
      "arguments": {"severity": "HIGH", "limit": 10}
    }
  }'
```

---

### 5.2 Add New Application to Project Mapping

**File**: `/root/annotetsec-agentic-mcp-servers-repo/src/data/project_mapping.json`

```json
{
  "your-new-app": {
    "snyk": "org-id/project-id",
    "jira": "YOURAPP",
    "sonarqube": "com.company:your-new-app",
    "datadog_rum": "uuid-for-rum-app",
    "datadog_apm": "your-service-name",
    "synonyms": [
      "your-new-app",
      "your new app",
      "new app",
      "yourapp"
    ]
  }
}
```

**Steps**:
1. Get tool identifiers (RUM ID, APM service name, etc.)
2. Add entry to project_mapping.json
3. Add synonyms for fuzzy matching
4. Rebuild Docker image
5. Test with query: "What is the performance of your-new-app?"

---

### 5.3 Add Sample Data to Database

#### Using psql
```bash
psql -h appmetrics-pg-prod.ck96ag648cg4.us-east-1.rds.amazonaws.com \
     -U appuser -d postgres

-- Insert Dynatrace logs
INSERT INTO dt_logs (log_id, service_name, log_level, message, timestamp, environment)
VALUES 
  ('log-001', 'payment-service', 'ERROR', 'Connection timeout', NOW(), 'Production'),
  ('log-002', 'search-service', 'WARN', 'Slow query detected', NOW(), 'Production');

-- Insert Dynatrace metrics
INSERT INTO dt_metrics (metric_id, service_name, metric_name, value, unit, timestamp)
VALUES
  ('m-001', 'payment-service', 'cpu_usage', 85.5, '%', NOW()),
  ('m-002', 'search-service', 'memory_usage', 1024, 'MB', NOW());
```

#### Using Python Script
```python
import psycopg2
from datetime import datetime

conn = psycopg2.connect(
    host="appmetrics-pg-prod.ck96ag648cg4.us-east-1.rds.amazonaws.com",
    port=5432,
    database="postgres",
    user="appuser",
    password="Apple1234!#Secure"
)

cur = conn.cursor()

# Insert data
cur.execute("""
    INSERT INTO dt_logs (log_id, service_name, log_level, message, timestamp)
    VALUES (%s, %s, %s, %s, %s)
""", ('log-003', 'auth-service', 'ERROR', 'Auth failed', datetime.now()))

conn.commit()
cur.close()
conn.close()
```

---

### 5.4 Add Cached Query for Better Performance

**File**: `/root/annotetsec-agentic-mcp-servers-repo/src/configs/datadog_query_library.json`

```json
{
  "Q142": {
    "question": "Show me error logs from payment service",
    "sql": "SELECT log_id, service_name, log_level, message, timestamp FROM dt_logs WHERE service_name = 'payment-service' AND log_level = 'ERROR' ORDER BY timestamp DESC LIMIT 100",
    "description": "Query Dynatrace error logs for payment service"
  }
}
```

**Benefits**:
- Queries matching this pattern will use cached SQL (~300ms)
- No LLM call needed (saves 3-6 seconds)
- Consistent results

---

## 6. Backend Integration Guide

### 6.1 Current Gap

```
Frontend → Backend API → ❌ NOT CONNECTED → MCP Server
```

**Problem**: Frontend calls backend API, but backend doesn't proxy to MCP server yet.

**Solution**: Add proxy endpoints in backend API.

---

### 6.2 Backend Code to Add

**Location**: `/root/annotetsec-mcp-client-performance-repo-/` (Backend API)

#### Configuration File

**File**: `config/mcp.js` (create new)

```javascript
module.exports = {
  MCP_SERVER_URL: process.env.MCP_SERVER_URL || 'http://localhost:8000/server/mcp/',
  MCP_API_KEY: process.env.MCP_API_KEY || 'i@m8.pmcE:Cl1klb-?6-@kbM9aKC6w-3'
};
```

#### Dynatrace Endpoints

**File**: `routes/dynatrace.js` (create new)

```javascript
const express = require('express');
const axios = require('axios');
const { MCP_SERVER_URL, MCP_API_KEY } = require('../config/mcp');

const router = express.Router();

// Query Dynatrace Logs
router.post('/logs', async (req, res) => {
  try {
    const { service_name, log_level, limit = 100 } = req.body;
    
    // Call MCP server
    const response = await axios.post(MCP_SERVER_URL, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'dynatrace_query_dynatrace_logs',
        arguments: { service_name, log_level, limit }
      }
    }, {
      headers: {
        'Authorization': `Bearer ${MCP_API_KEY}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      }
    });
    
    // Extract result
    const result = JSON.parse(response.data.result.content[0].text);
    res.json(result);
    
  } catch (error) {
    console.error('Dynatrace logs error:', error);
    res.status(500).json({
      status: 'error',
      errorMsg: error.message
    });
  }
});

// Query Dynatrace Metrics
router.post('/metrics', async (req, res) => {
  try {
    const { service_name, metric_name, limit = 100 } = req.body;
    
    const response = await axios.post(MCP_SERVER_URL, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'dynatrace_query_dynatrace_metrics',
        arguments: { service_name, metric_name, limit }
      }
    }, {
      headers: {
        'Authorization': `Bearer ${MCP_API_KEY}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      }
    });
    
    const result = JSON.parse(response.data.result.content[0].text);
    res.json(result);
    
  } catch (error) {
    console.error('Dynatrace metrics error:', error);
    res.status(500).json({
      status: 'error',
      errorMsg: error.message
    });
  }
});

module.exports = router;
```

#### Register Routes

**File**: `app.js` or `server.js` (modify existing)

```javascript
const dynatraceRoutes = require('./routes/dynatrace');

// Add route
app.use('/cards/dynatrace', dynatraceRoutes);
```

---

### 6.3 Frontend Code to Add

**Location**: `/root/pixerlens-data-chat-frontend/src/api/`

#### API Functions

**File**: `src/api/dynatrace.ts` (create new)

```typescript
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

export interface DynatraceLog {
  log_id: string;
  service_name: string;
  log_level: string;
  message: string;
  timestamp: string;
  host: string;
  environment: string;
}

export interface DynatraceMetric {
  metric_id: string;
  service_name: string;
  metric_name: string;
  value: number;
  unit: string;
  timestamp: string;
}

export const queryDynatraceLogs = async (params: DynatraceLogsRequest) => {
  return httpRequest.post<{
    status: string;
    projectsData: { logs: DynatraceLog[] };
  }>('/cards/dynatrace/logs', params);
};

export const queryDynatraceMetrics = async (params: DynatraceMetricsRequest) => {
  return httpRequest.post<{
    status: string;
    projectsData: { metrics: DynatraceMetric[] };
  }>('/cards/dynatrace/metrics', params);
};
```

#### Component Usage

**File**: `src/components/DynatracePanel.tsx` (example)

```typescript
import React, { useState } from 'react';
import { queryDynatraceLogs, DynatraceLog } from '@/api/dynatrace';

export const DynatracePanel: React.FC = () => {
  const [logs, setLogs] = useState<DynatraceLog[]>([]);
  const [loading, setLoading] = useState(false);

  const fetchErrorLogs = async () => {
    setLoading(true);
    try {
      const result = await queryDynatraceLogs({
        log_level: 'ERROR',
        limit: 50
      });
      setLogs(result.projectsData.logs);
    } catch (error) {
      console.error('Failed to fetch logs:', error);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div>
      <button onClick={fetchErrorLogs}>Show Error Logs</button>
      {loading && <p>Loading...</p>}
      <table>
        <thead>
          <tr>
            <th>Service</th>
            <th>Level</th>
            <th>Message</th>
            <th>Time</th>
          </tr>
        </thead>
        <tbody>
          {logs.map(log => (
            <tr key={log.log_id}>
              <td>{log.service_name}</td>
              <td>{log.log_level}</td>
              <td>{log.message}</td>
              <td>{new Date(log.timestamp).toLocaleString()}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
};
```

---

### 6.4 Integration Checklist

- [ ] **Backend**: Add `config/mcp.js` with MCP server URL and API key
- [ ] **Backend**: Create `routes/dynatrace.js` with logs and metrics endpoints
- [ ] **Backend**: Register routes in `app.js`: `app.use('/cards/dynatrace', dynatraceRoutes)`
- [ ] **Backend**: Install axios if not present: `npm install axios`
- [ ] **Backend**: Set environment variables:
  ```bash
  export MCP_SERVER_URL=http://localhost:8000/server/mcp/
  export MCP_API_KEY=i@m8.pmcE:Cl1klb-?6-@kbM9aKC6w-3
  ```
- [ ] **Backend**: Restart server: `pm2 restart backend-api`
- [ ] **Frontend**: Create `src/api/dynatrace.ts` with API functions
- [ ] **Frontend**: Create component to use Dynatrace API
- [ ] **Frontend**: Build and deploy: `npm run build`
- [ ] **Test**: Query "Show me Dynatrace error logs" end-to-end

---

## 7. Deployment Steps

### 7.1 Deploy MCP Server

```bash
# Step 1: Navigate to repository
cd /root/annotetsec-agentic-mcp-servers-repo

# Step 2: Verify .env.local configuration
cat src/.env.local
# Should show:
# DB_NAME=postgres
# DB_USER=appuser
# DB_PASSWORD=Apple1234!#Secure

# Step 3: Build Docker image
docker build -t demo-mcp-server:v1 -f ./DOCKERFILE .

# Step 4: Stop old container (if exists)
docker stop mcp-server 2>/dev/null
docker rm mcp-server 2>/dev/null

# Step 5: Run new container
docker run -d \
  -p 8000:8000 \
  --name mcp-server \
  --restart unless-stopped \
  demo-mcp-server:v1

# Step 6: Verify health
curl http://localhost:8000/health

# Expected output:
# {
#   "status": "healthy",
#   "adapters": {
#     "datadog": "initialized",
#     "dynatrace": "initialized",
#     ...
#   }
# }

# Step 7: Check logs
docker logs mcp-server --tail 50
```

---

### 7.2 Deploy Backend API

```bash
# Step 1: Navigate to backend repository
cd /root/annotetsec-mcp-client-performance-repo-

# Step 2: Create config/mcp.js
cat > config/mcp.js << 'EOF'
module.exports = {
  MCP_SERVER_URL: process.env.MCP_SERVER_URL || 'http://localhost:8000/server/mcp/',
  MCP_API_KEY: process.env.MCP_API_KEY || 'i@m8.pmcE:Cl1klb-?6-@kbM9aKC6w-3'
};
EOF

# Step 3: Create routes/dynatrace.js
# (Copy code from Section 6.2)

# Step 4: Update app.js to register routes
# Add: app.use('/cards/dynatrace', require('./routes/dynatrace'));

# Step 5: Install dependencies
npm install axios

# Step 6: Set environment variables
export MCP_SERVER_URL=http://localhost:8000/server/mcp/
export MCP_API_KEY=i@m8.pmcE:Cl1klb-?6-@kbM9aKC6w-3

# Step 7: Restart backend
pm2 restart backend-api

# Step 8: Verify
curl -X POST http://localhost:3000/cards/dynatrace/logs \
  -H "Content-Type: application/json" \
  -d '{"log_level": "ERROR", "limit": 5}'
```

---

### 7.3 Deploy Frontend

```bash
# Step 1: Navigate to frontend repository
cd /root/pixerlens-data-chat-frontend

# Step 2: Create src/api/dynatrace.ts
# (Copy code from Section 6.3)

# Step 3: Install dependencies (if needed)
npm install

# Step 4: Build production bundle
npm run build

# Step 5: Deploy to server
# Option A: Copy to web server
rsync -avz dist/ user@annotet.rlcatalyst.com:/var/www/html/

# Option B: Docker deployment
docker build -t frontend:latest .
docker run -d -p 80:80 --name frontend frontend:latest

# Step 6: Verify
# Open browser: https://annotet.rlcatalyst.com
# Try query: "Show me Dynatrace error logs"
```

---

## 8. Testing

### 8.1 Test MCP Server Directly

#### Test Health Endpoint
```bash
curl http://localhost:8000/health | jq
```

**Expected**:
```json
{
  "status": "healthy",
  "timestamp": "2026-05-14T08:52:00Z",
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

#### Test Dynatrace Logs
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
        "limit": 5
      }
    }
  }' | jq
```

**Expected**:
```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "content": [
      {
        "type": "text",
        "text": "{\"status\":\"success\",\"projectsData\":{\"logs\":[...]},\"totalProjectCount\":1}"
      }
    ]
  }
}
```

#### Test Dynatrace Metrics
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
        "limit": 5
      }
    }
  }' | jq
```

#### Test Datadog Natural Language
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
  }' | jq
```

---

### 8.2 Test Backend API

```bash
# Test Dynatrace Logs endpoint
curl -X POST http://localhost:3000/cards/dynatrace/logs \
  -H "Content-Type: application/json" \
  -d '{
    "log_level": "ERROR",
    "limit": 10
  }' | jq

# Test Dynatrace Metrics endpoint
curl -X POST http://localhost:3000/cards/dynatrace/metrics \
  -H "Content-Type: application/json" \
  -d '{
    "metric_name": "cpu_usage",
    "limit": 10
  }' | jq
```

---

### 8.3 Test End-to-End

#### Scenario 1: Dynatrace Error Logs

**Steps**:
1. Open frontend: `https://annotet.rlcatalyst.com`
2. Enter query: "Show me Dynatrace error logs"
3. Click submit

**Expected Result**:
- Table displays error logs
- Columns: Service Name, Log Level, Message, Timestamp
- Data sorted by timestamp (newest first)

#### Scenario 2: High CPU Services

**Steps**:
1. Enter query: "Which services have high CPU usage?"
2. Click submit

**Expected Result**:
- Table displays services with CPU metrics
- Services sorted by CPU usage (highest first)
- Color coding:
  - 🔴 Red: CPU > 80%
  - 🟡 Yellow: CPU 60-80%
  - 🟢 Green: CPU < 60%

#### Scenario 3: Application Performance

**Steps**:
1. Enter query: "What is the performance of helios-checkout?"
2. Click submit

**Expected Result**:
- Performance metrics displayed:
  - Page load time (p50, p75, p95, p99)
  - Service latency
  - Error rate
  - Request count
- Color-coded based on thresholds

---

### 8.4 Test Database Connection

```bash
# Inside Docker container
docker exec -it mcp-server bash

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

---

### 8.5 Performance Testing

#### Cache Hit Rate Test

```bash
# Run same query 10 times
for i in {1..10}; do
  echo "Query $i"
  time curl -X POST http://localhost:8000/server/mcp/ \
    -H "Authorization: Bearer i@m8.pmcE:Cl1klb-?6-@kbM9aKC6w-3" \
    -H "Content-Type: application/json" \
    -d '{
      "jsonrpc": "2.0",
      "id": 1,
      "method": "tools/call",
      "params": {
        "name": "datadog_query_datadog_natural_language",
        "arguments": {
          "user_query": "What is the performance of helios-checkout?",
          "project_mapping": {"helios-checkout": {"datadog_rum": "a1b2c3d4-0002-4000-8000-000000000002"}}
        }
      }
    }' > /dev/null 2>&1
done
```

**Expected**:
- First query: ~3-6 seconds (LLM generation)
- Subsequent queries: ~300ms (cache hit)

#### Load Test

```bash
# Install Apache Bench
apt-get install apache2-utils

# Run 100 requests with 10 concurrent
ab -n 100 -c 10 \
  -H "Authorization: Bearer i@m8.pmcE:Cl1klb-?6-@kbM9aKC6w-3" \
  -H "Content-Type: application/json" \
  -p query.json \
  http://localhost:8000/server/mcp/
```

---

## 9. Quick Reference

### 9.1 Available Applications

| Application | Datadog RUM | Datadog APM | SonarQube | Snyk | Jira |
|-------------|-------------|-------------|-----------|------|------|
| helios-checkout | ✅ | ✅ | ✅ | ❌ | ❌ |
| orion-portal | ✅ | ❌ | ❌ | ❌ | ❌ |
| nebula-catalog | ✅ | ❌ | ❌ | ❌ | ❌ |
| atlas-identity | ✅ | ✅ | ❌ | ❌ | ❌ |
| aurora-search | ❌ | ✅ | ❌ | ❌ | ❌ |
| lyra-notifications | ❌ | ✅ | ❌ | ❌ | ❌ |
| titan-billing | ❌ | ❌ | ❌ | ❌ | ❌ |
| vega-analytics | ❌ | ❌ | ❌ | ❌ | ❌ |

### 9.2 Sample Queries

**Dynatrace**:
- "Show me Dynatrace error logs"
- "Which services have high CPU usage?"
- "Show me memory usage for payment-service"
- "Show me all FATAL logs from production"

**Datadog**:
- "What is the performance of helios-checkout?"
- "Show me page load times for orion-portal"
- "Which applications have the highest latency?"
- "Show me error rates for all apps"

**Snyk**:
- "Show me critical vulnerabilities in helios-checkout"
- "List all high severity issues"

**SonarQube**:
- "What is the code quality of helios-checkout?"
- "Show me code coverage metrics"

**Jira**:
- "Show me open bugs for helios-checkout"
- "List all high priority tickets"

### 9.3 Color Coding Rules

**Performance**:
- 🟢 Green: Good (latency <500ms, CPU <60%, error rate <1%)
- 🟡 Yellow: Warning (latency 500-1000ms, CPU 60-80%, error rate 1-5%)
- 🔴 Red: Critical (latency >1000ms, CPU >80%, error rate >5%)

**Vulnerabilities**:
- 🟢 Green: Low severity
- 🟡 Yellow: Medium severity
- 🔴 Red: High/Critical severity

### 9.4 Important Files

```
MCP Server:
├── src/helper_methods.py              ← FIXED (Datadog mapping)
├── src/.env.local                     ← UPDATED (postgres, appuser)
├── src/app.py                         ← MODIFIED (added Dynatrace)
├── src/api/dynatrace_adapter.py       ← NEW
├── src/servers/server_dynatrace.py    ← NEW
├── src/configs/datadog_query_library.json ← UPDATED (140 queries)
└── src/data/project_mapping.json      ← Project mappings

Backend API:
├── config/mcp.js                      ← TO ADD
├── routes/dynatrace.js                ← TO ADD
└── app.js                             ← TO MODIFY

Frontend:
└── src/api/dynatrace.ts               ← TO ADD
```

### 9.5 Credentials

```
Database:
  Host: appmetrics-pg-prod.ck96ag648cg4.us-east-1.rds.amazonaws.com
  Port: 5432
  Database: postgres
  User: appuser
  Password: Apple1234!#Secure

MCP Server:
  URL: http://localhost:8000/server/mcp/
  API Key: i@m8.pmcE:Cl1klb-?6-@kbM9aKC6w-3

OpenAI:
  Model: gpt-4.1
  API Key: (in .env.local)
```

---

## 10. Troubleshooting

### Container won't start
```bash
docker logs mcp-server
# Check .env.local credentials
# Verify database connectivity
```

### "Project not found in mapping"
```bash
# Check project_mapping.json
cat src/data/project_mapping.json | jq '.["your-project"]'
# Add project if missing
```

### Slow queries (>10s)
```bash
# Check cache hit rate
docker logs mcp-server | grep "Cache hit"
# Add more queries to datadog_query_library.json
```

### Database connection error
```bash
# Test connection
psql -h appmetrics-pg-prod.ck96ag648cg4.us-east-1.rds.amazonaws.com \
     -U appuser -d postgres
# Verify .env.local has correct credentials
```

---

**Document Complete** ✅

This document can be converted to PDF using:
- Pandoc: `pandoc MCP_SYSTEM_DESIGN.md -o design.pdf`
- VS Code: Markdown PDF extension
- Online: dillinger.io, markdown-pdf.com
