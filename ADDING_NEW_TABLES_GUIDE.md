# Adding New Tables to MCP Server - Step-by-Step Guide

**Date**: May 14, 2026

---

## 🎯 Goal

Connect new database tables (Silverfort, ITAM, etc.) to MCP server so users can ask natural language questions about that data.

---

## 📊 Available Tables Ready to Connect

| Table Name | Rows | Purpose | Priority |
|------------|------|---------|----------|
| `sf_alerts` | ~5000 | Silverfort security alerts | **HIGH** |
| `sf_auth_logs` | ~5000 | Silverfort authentication logs | **HIGH** |
| `itam_assets` | ~5000 | IT asset management | Medium |
| `itam_ci` | ~5000 | Configuration items | Medium |
| `datadog_logs` | ~10000 | Datadog application logs | Medium |
| `user_sessions` | ~1000 | User session data | Low |

---

## 🔄 The Pattern (Same for Every Table)

```
1. Create Adapter (Python) → Query the table
2. Create MCP Server (Python) → Expose as MCP tool
3. Register in app.py → Make it available
4. Rebuild Docker → Deploy changes
5. Add Backend Endpoint (Node.js) → Proxy to MCP
6. Add Frontend API (TypeScript) → Call backend
7. Test End-to-End → Verify queries work
```

---

## 📝 Example: Adding Silverfort Alerts

### Step 1: Create Adapter

**File**: `/root/annotetsec-agentic-mcp-servers-repo/src/api/silverfort_adapter.py`

```python
from api.db_pool import DatabasePool
from api.schema import APIResponseModel
from typing import Optional

class SilverfortAdapter:
    def __init__(self):
        self.pool = DatabasePool()
    
    def query_alerts(self, severity: Optional[str] = None, 
                     alert_type: Optional[str] = None,
                     limit: int = 100):
        """Query sf_alerts table"""
        
        query = """
            SELECT 
                alert_id,
                severity,
                alert_type,
                user_name,
                resource_name,
                timestamp,
                description,
                status
            FROM sf_alerts
            WHERE 1=1
        """
        params = []
        
        if severity:
            query += " AND severity = %s"
            params.append(severity)
        
        if alert_type:
            query += " AND alert_type = %s"
            params.append(alert_type)
        
        query += f" ORDER BY timestamp DESC LIMIT {limit}"
        
        with self.pool.get_connection() as conn:
            with conn.cursor() as cur:
                cur.execute(query, params)
                columns = [desc[0] for desc in cur.description]
                results = [dict(zip(columns, row)) for row in cur.fetchall()]
        
        return APIResponseModel(
            status="success",
            projectsData={"alerts": results},
            totalProjectCount=1
        )
    
    def query_auth_logs(self, user_name: Optional[str] = None,
                        auth_result: Optional[str] = None,
                        limit: int = 100):
        """Query sf_auth_logs table"""
        
        query = """
            SELECT 
                log_id,
                user_name,
                auth_result,
                source_ip,
                resource_name,
                timestamp,
                risk_score
            FROM sf_auth_logs
            WHERE 1=1
        """
        params = []
        
        if user_name:
            query += " AND user_name = %s"
            params.append(user_name)
        
        if auth_result:
            query += " AND auth_result = %s"
            params.append(auth_result)
        
        query += f" ORDER BY timestamp DESC LIMIT {limit}"
        
        with self.pool.get_connection() as conn:
            with conn.cursor() as cur:
                cur.execute(query, params)
                columns = [desc[0] for desc in cur.description]
                results = [dict(zip(columns, row)) for row in cur.fetchall()]
        
        return APIResponseModel(
            status="success",
            projectsData={"auth_logs": results},
            totalProjectCount=1
        )
```

---

### Step 2: Create MCP Server

**File**: `/root/annotetsec-agentic-mcp-servers-repo/src/servers/server_silverfort.py`

```python
from mcp.server.fastmcp import FastMCP
from api.silverfort_adapter import SilverfortAdapter

mcp = FastMCP("Silverfort Security")
adapter = SilverfortAdapter()

@mcp.tool()
def query_silverfort_alerts(severity: str = None, 
                           alert_type: str = None,
                           limit: int = 100):
    """Query Silverfort security alerts
    
    Args:
        severity: Alert severity (LOW, MEDIUM, HIGH, CRITICAL)
        alert_type: Type of alert (e.g., 'Suspicious Login', 'Policy Violation')
        limit: Maximum number of results (default: 100)
    
    Returns:
        JSON with alert data
    """
    result = adapter.query_alerts(severity, alert_type, limit)
    return result.model_dump_json()

@mcp.tool()
def query_silverfort_auth_logs(user_name: str = None,
                               auth_result: str = None,
                               limit: int = 100):
    """Query Silverfort authentication logs
    
    Args:
        user_name: Filter by username
        auth_result: Filter by result (SUCCESS, FAILURE, BLOCKED)
        limit: Maximum number of results (default: 100)
    
    Returns:
        JSON with authentication log data
    """
    result = adapter.query_auth_logs(user_name, auth_result, limit)
    return result.model_dump_json()
```

---

### Step 3: Register in Main App

**File**: `/root/annotetsec-agentic-mcp-servers-repo/src/app.py`

**Add these lines**:

```python
# At the top with other imports
from servers.server_silverfort import mcp as mcp_silverfort

# In setup_all_servers() function
def setup_all_servers():
    setup_mcp_server(mcp_datadog, "datadog")
    setup_mcp_server(mcp_dynatrace, "dynatrace")
    setup_mcp_server(mcp_snyk, "snyk")
    setup_mcp_server(mcp_sonar, "sonar")
    setup_mcp_server(mcp_jira, "jira")
    setup_mcp_server(mcp_silverfort, "silverfort")  # ← ADD THIS
```

---

### Step 4: Rebuild Docker

```bash
cd /root/annotetsec-agentic-mcp-servers-repo

# Build new image
docker build -t demo-mcp-server:v1 -f ./DOCKERFILE .

# Stop old container
docker stop mcp-server
docker rm mcp-server

# Start new container
docker run -d -p 8000:8000 --name mcp-server demo-mcp-server:v1

# Verify
curl http://localhost:8000/health | jq '.adapters'
# Should show: "silverfort": "initialized"
```

---

### Step 5: Test MCP Server

```bash
# Test Silverfort alerts
curl -X POST http://localhost:8000/server/mcp/ \
  -H "Authorization: Bearer i@m8.pmcE:Cl1klb-?6-@kbM9aKC6w-3" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "tools/call",
    "params": {
      "name": "silverfort_query_silverfort_alerts",
      "arguments": {
        "severity": "HIGH",
        "limit": 10
      }
    }
  }' | jq
```

**Expected Response**:
```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "content": [{
      "type": "text",
      "text": "{\"status\":\"success\",\"projectsData\":{\"alerts\":[...]}}"
    }]
  }
}
```

---

### Step 6: Add Backend Endpoint

**File**: `/root/annotetsec-mcp-client-performance-repo-/routes/silverfort.js` (create new)

```javascript
const express = require('express');
const axios = require('axios');
const { MCP_SERVER_URL, MCP_API_KEY } = require('../config/mcp');

const router = express.Router();

// Query Silverfort Alerts
router.post('/alerts', async (req, res) => {
  try {
    const { severity, alert_type, limit = 100 } = req.body;
    
    const response = await axios.post(MCP_SERVER_URL, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'silverfort_query_silverfort_alerts',
        arguments: { severity, alert_type, limit }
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
    console.error('Silverfort alerts error:', error);
    res.status(500).json({
      status: 'error',
      errorMsg: error.message
    });
  }
});

// Query Silverfort Auth Logs
router.post('/auth-logs', async (req, res) => {
  try {
    const { user_name, auth_result, limit = 100 } = req.body;
    
    const response = await axios.post(MCP_SERVER_URL, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'silverfort_query_silverfort_auth_logs',
        arguments: { user_name, auth_result, limit }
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
    console.error('Silverfort auth logs error:', error);
    res.status(500).json({
      status: 'error',
      errorMsg: error.message
    });
  }
});

module.exports = router;
```

**Register in app.js**:
```javascript
app.use('/cards/silverfort', require('./routes/silverfort'));
```

---

### Step 7: Add Frontend API

**File**: `/root/pixerlens-data-chat-frontend/src/api/silverfort.ts` (create new)

```typescript
import { httpRequest } from './provider';

export interface SilverfortAlertsRequest {
  severity?: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
  alert_type?: string;
  limit?: number;
}

export interface SilverfortAuthLogsRequest {
  user_name?: string;
  auth_result?: 'SUCCESS' | 'FAILURE' | 'BLOCKED';
  limit?: number;
}

export const querySilverfortAlerts = async (params: SilverfortAlertsRequest) => {
  return httpRequest.post('/cards/silverfort/alerts', params);
};

export const querySilverfortAuthLogs = async (params: SilverfortAuthLogsRequest) => {
  return httpRequest.post('/cards/silverfort/auth-logs', params);
};
```

---

### Step 8: Test End-to-End

**Test Query**: "Show me high severity Silverfort alerts"

**Expected Flow**:
1. Frontend captures query
2. Calls backend: `POST /cards/silverfort/alerts` with `{severity: "HIGH"}`
3. Backend proxies to MCP server
4. MCP server queries `sf_alerts` table
5. Results returned to frontend
6. Frontend displays alerts in table

---

## 🚀 Quick Add Script

I can create a script that automates steps 1-4:

**File**: `/root/add_new_table.sh`

```bash
#!/bin/bash

TABLE_NAME=$1
TOOL_NAME=$2

if [ -z "$TABLE_NAME" ] || [ -z "$TOOL_NAME" ]; then
  echo "Usage: ./add_new_table.sh <table_name> <tool_name>"
  echo "Example: ./add_new_table.sh sf_alerts silverfort"
  exit 1
fi

echo "Adding $TABLE_NAME as $TOOL_NAME..."

# Create adapter
cat > /root/annotetsec-agentic-mcp-servers-repo/src/api/${TOOL_NAME}_adapter.py << EOF
from api.db_pool import DatabasePool
from api.schema import APIResponseModel

class ${TOOL_NAME^}Adapter:
    def __init__(self):
        self.pool = DatabasePool()
    
    def query_data(self, limit=100):
        query = "SELECT * FROM ${TABLE_NAME} ORDER BY timestamp DESC LIMIT %s"
        
        with self.pool.get_connection() as conn:
            with conn.cursor() as cur:
                cur.execute(query, (limit,))
                columns = [desc[0] for desc in cur.description]
                results = [dict(zip(columns, row)) for row in cur.fetchall()]
        
        return APIResponseModel(
            status="success",
            projectsData={"data": results},
            totalProjectCount=1
        )
EOF

# Create MCP server
cat > /root/annotetsec-agentic-mcp-servers-repo/src/servers/server_${TOOL_NAME}.py << EOF
from mcp.server.fastmcp import FastMCP
from api.${TOOL_NAME}_adapter import ${TOOL_NAME^}Adapter

mcp = FastMCP("${TOOL_NAME^}")
adapter = ${TOOL_NAME^}Adapter()

@mcp.tool()
def query_${TOOL_NAME}_data(limit: int = 100):
    """Query ${TABLE_NAME} table"""
    result = adapter.query_data(limit)
    return result.model_dump_json()
EOF

echo "✅ Created adapter and MCP server"
echo "⚠️  Next steps:"
echo "1. Edit src/app.py to add: from servers.server_${TOOL_NAME} import mcp as mcp_${TOOL_NAME}"
echo "2. Add to setup_all_servers(): setup_mcp_server(mcp_${TOOL_NAME}, '${TOOL_NAME}')"
echo "3. Rebuild Docker: docker build -t demo-mcp-server:v1 -f ./DOCKERFILE ."
```

---

## 📋 Checklist for Each New Table

- [ ] **Step 1**: Create adapter file (`src/api/{tool}_adapter.py`)
- [ ] **Step 2**: Create MCP server file (`src/servers/server_{tool}.py`)
- [ ] **Step 3**: Update `src/app.py` (import + register)
- [ ] **Step 4**: Rebuild Docker image
- [ ] **Step 5**: Test MCP endpoint with curl
- [ ] **Step 6**: Add backend route (`routes/{tool}.js`)
- [ ] **Step 7**: Register route in backend `app.js`
- [ ] **Step 8**: Add frontend API (`src/api/{tool}.ts`)
- [ ] **Step 9**: Test end-to-end with natural language query

---

## 🎯 Priority Order

### 1. Silverfort (HIGH - Security Critical)
- Tables: `sf_alerts`, `sf_auth_logs`
- Queries: "Show me high severity alerts", "Show me failed login attempts"

### 2. ITAM (MEDIUM - Asset Management)
- Tables: `itam_assets`, `itam_ci`
- Queries: "Show me all servers", "List configuration items"

### 3. Datadog Logs (MEDIUM - Already have metrics)
- Table: `datadog_logs`
- Queries: "Show me Datadog error logs"

### 4. User Sessions (LOW - Analytics)
- Table: `user_sessions`
- Queries: "Show me active user sessions"

---

## ⏱️ Time Estimate

Per table:
- **MCP Server** (Steps 1-5): 30 minutes
- **Backend Integration** (Steps 6-7): 15 minutes
- **Frontend Integration** (Step 8): 15 minutes
- **Testing** (Step 9): 15 minutes

**Total per table**: ~75 minutes

**All 4 priority tables**: ~5 hours

---

## 🔍 Example Queries After Adding Tables

**Silverfort**:
- "Show me high severity Silverfort alerts"
- "Show me failed authentication attempts"
- "Show me alerts for user john.doe"

**ITAM**:
- "Show me all servers in production"
- "List all assets by department"
- "Show me configuration items for web servers"

**Datadog Logs**:
- "Show me Datadog error logs from payment service"
- "Show me all logs with 'timeout' in the message"

**User Sessions**:
- "Show me active user sessions"
- "Show me sessions from the last hour"

---

**Ready to start?** Pick a table and follow the steps! 🚀
