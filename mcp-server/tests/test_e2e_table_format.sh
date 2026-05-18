#!/bin/bash
# ============================================================================
# End-to-End Test Script for Datadog Table Format
# ============================================================================
# This script tests the complete flow:
# Client → MCP Server → Table Format Response
# ============================================================================

set -e  # Exit on error

echo "========================================================================"
echo "🧪 END-TO-END TABLE FORMAT TEST"
echo "========================================================================"
echo ""

# Configuration
CLIENT_URL="http://localhost:4000"
SERVER_URL="http://localhost:8000"

# Colors for output
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m' # No Color

# ============================================================================
# Step 1: Check if services are running
# ============================================================================
echo "Step 1: Checking if services are running..."
echo ""

if curl -s "${CLIENT_URL}/v1/ping" > /dev/null 2>&1; then
    echo -e "${GREEN}✅ MCP Client is running at ${CLIENT_URL}${NC}"
else
    echo -e "${RED}❌ MCP Client is NOT running at ${CLIENT_URL}${NC}"
    echo "Start client with: cd annotetsec-mcp-client-performance-repo--main && bun run src/mastra/index.ts"
    exit 1
fi

if curl -s -H "Accept: text/event-stream" "${SERVER_URL}/mcp/" > /dev/null 2>&1; then
    echo -e "${GREEN}✅ MCP Server is running at ${SERVER_URL}${NC}"
else
    echo -e "${RED}❌ MCP Server is NOT running at ${SERVER_URL}${NC}"
    echo "Start server with: cd annotetsec-agentic-mcp-servers-repo-main/src && python3 mainserver.py"
    exit 1
fi

echo ""
echo "========================================================================"
echo "Step 2: Testing Datadog query with TABLE FORMAT (default)"
echo "========================================================================"
echo ""

echo "Query: 'What is the performance of CPTK?'"
echo ""

# Send request to client
response=$(curl -s -X POST "${CLIENT_URL}/v1/chat" \
  -H "Content-Type: application/json" \
  -d '{
    "user_input": "What is the performance of CPTK?",
    "model_name": "gpt-4.1",
    "conversation_id": "e2e-test-table-001"
  }')

# Check if response is valid JSON
if ! echo "$response" | jq empty 2>/dev/null; then
    echo -e "${RED}❌ ERROR: Invalid JSON response${NC}"
    echo "Response: $response"
    exit 1
fi

echo -e "${YELLOW}📊 RAW RESPONSE (Full JSON):${NC}"
echo "$response" | jq '.'
echo ""

# ============================================================================
# Step 3: Extract and display projectsData
# ============================================================================
echo "========================================================================"
echo "Step 3: Extracting projectsData to verify TABLE FORMAT"
echo "========================================================================"
echo ""

# Extract projectsData
projects_data=$(echo "$response" | jq -r '.response' 2>/dev/null || echo "$response" | jq -r '.data.projectsData' 2>/dev/null)

# Check if projectsData exists and has format field
if echo "$response" | jq -e '.response' > /dev/null 2>&1; then
    # Response is in text format (from workflow aggregation)
    echo -e "${YELLOW}📝 LLM FINAL RESPONSE (Natural Language):${NC}"
    echo "$response" | jq -r '.response'
    echo ""

    # Try to extract tool results if available
    if echo "$response" | jq -e '.tools_used' > /dev/null 2>&1; then
        echo -e "${YELLOW}🔧 TOOLS USED:${NC}"
        echo "$response" | jq -r '.tools_used[]'
        echo ""
    fi

    echo -e "${GREEN}✅ Response received successfully${NC}"
    echo -e "${YELLOW}⚠️  Note: Client returns aggregated natural language response${NC}"
    echo -e "${YELLOW}⚠️  To see raw table format, query MCP server directly (see below)${NC}"

else
    # Check if format field exists
    format=$(echo "$response" | jq -r '.data.projectsData.format' 2>/dev/null)

    if [ "$format" == "table" ]; then
        echo -e "${GREEN}✅ TABLE FORMAT DETECTED!${NC}"
        echo ""

        # Display headers
        echo -e "${YELLOW}📋 TABLE HEADERS:${NC}"
        echo "$response" | jq -r '.data.projectsData.headers[]'
        echo ""

        # Display rows count
        row_count=$(echo "$response" | jq -r '.data.projectsData.rows | length' 2>/dev/null)
        echo -e "${YELLOW}📊 TABLE ROWS: ${row_count}${NC}"
        echo ""

        # Display each row in readable format
        echo -e "${YELLOW}📄 TABLE CONTENT:${NC}"
        echo "$response" | jq -r '.data.projectsData.rows[] |
            "─────────────────────────────────────────────────────────\n" +
            "Application:        \(.Application)\n" +
            "App Identifier:     \(.["App Identifier"])\n" +
            "APM Latency (ms):   \(.["APM Latency (ms)"])\n" +
            "RUM Page Load (ms): \(.["RUM Page Load (ms)"])\n" +
            "RUM Page Latency:   \(.["RUM Page Latency (ms)"])\n" +
            "Status:             \(.Status)\n" +
            "Recorded At:        \(.["Recorded At"])"'
        echo "─────────────────────────────────────────────────────────"

        echo ""
        echo -e "${GREEN}✅ TABLE FORMAT VERIFICATION COMPLETE${NC}"

    elif [ "$format" == "nested" ]; then
        echo -e "${YELLOW}⚠️  NESTED FORMAT DETECTED (Legacy)${NC}"
        echo "$response" | jq '.data.projectsData'

    else
        echo -e "${RED}❌ ERROR: Unknown format or missing format field${NC}"
        echo "Format value: $format"
        echo ""
        echo "Full projectsData:"
        echo "$response" | jq '.data.projectsData'
    fi
fi

echo ""
echo "========================================================================"
echo "Step 4: DIRECT MCP SERVER TEST (bypassing client workflow)"
echo "========================================================================"
echo ""
echo "To see raw table format from MCP server, use MCP Inspector:"
echo ""
echo -e "${YELLOW}Option 1: MCP Inspector (Recommended)${NC}"
echo "  npx @modelcontextprotocol/inspector"
echo "  URL: ${SERVER_URL}/mcp"
echo "  Tool: query_datadog_natural_language"
echo "  Parameters: {\"query\": \"What is CPTK performance?\", \"project_id\": \"cptk\", \"output_format\": \"table\"}"
echo ""
echo -e "${YELLOW}Option 2: Python Test Script${NC}"
echo "  python3 tests/test_direct_mcp_call.py"
echo ""

echo "========================================================================"
echo "✅ END-TO-END TEST COMPLETE"
echo "========================================================================"
