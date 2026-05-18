#!/bin/bash

# Script to capture sample JSON responses for all 5 dashboard templates
# Usage: ./capture-samples.sh <API_BASE_URL>
# Example: ./capture-samples.sh http://localhost:3001

API_URL="${1:-http://localhost:3001}"
OUTPUT_DIR="$(dirname "$0")"

echo "Capturing sample responses from: $API_URL"
echo "Output directory: $OUTPUT_DIR"
echo ""

# Template 1: Performance Analysis
echo "1. Capturing Performance Analysis..."
curl -s -X POST "$API_URL/api/cards" \
  -H "Content-Type: application/json" \
  -d '{"query": "show performance analysis"}' \
  | jq . > "$OUTPUT_DIR/1-performance-analysis.json"
echo "   Saved to: 1-performance-analysis.json"

# Template 2: Performance Comparison
echo "2. Capturing Performance Comparison..."
curl -s -X POST "$API_URL/api/cards" \
  -H "Content-Type: application/json" \
  -d '{"query": "compare team performance"}' \
  | jq . > "$OUTPUT_DIR/2-performance-comparison.json"
echo "   Saved to: 2-performance-comparison.json"

# Template 3: Sprint Comparison
echo "3. Capturing Sprint Comparison..."
curl -s -X POST "$API_URL/api/cards" \
  -H "Content-Type: application/json" \
  -d '{"query": "sprint comparison"}' \
  | jq . > "$OUTPUT_DIR/3-sprint-comparison.json"
echo "   Saved to: 3-sprint-comparison.json"

# Template 4: Vulnerability Remediation Trend
echo "4. Capturing Vulnerability Remediation Trend..."
curl -s -X POST "$API_URL/api/cards" \
  -H "Content-Type: application/json" \
  -d '{"query": "vulnerability trend analysis"}' \
  | jq . > "$OUTPUT_DIR/4-vulnerability-remediation-trend.json"
echo "   Saved to: 4-vulnerability-remediation-trend.json"

# Template 5: Remediation Progress
echo "5. Capturing Remediation Progress..."
curl -s -X POST "$API_URL/api/cards" \
  -H "Content-Type: application/json" \
  -d '{"query": "remediation progress analysis"}' \
  | jq . > "$OUTPUT_DIR/5-remediation-progress.json"
echo "   Saved to: 5-remediation-progress.json"

echo ""
echo "Done! All samples captured."
echo ""
echo "Files created:"
ls -la "$OUTPUT_DIR"/*.json
