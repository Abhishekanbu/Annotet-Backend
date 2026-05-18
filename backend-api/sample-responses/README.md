# Sample JSON Responses for Dashboard Templates

This folder contains sample JSON responses for the 5 specialized dashboard templates.

## How to Generate Fresh Samples

Run the following queries in the Data Chat application and capture the responses:

| Template | Query to Trigger |
|----------|-----------------|
| Performance Analysis | "show performance analysis" |
| Performance Comparison | "compare team performance" |
| Sprint Comparison | "sprint comparison" |
| Vulnerability Remediation Trend | "vulnerability trend analysis" |
| Remediation Progress | "remediation progress analysis" |

## Capturing Responses

### Option 1: Browser DevTools
1. Open DevTools (F12) → Network tab
2. Type the query
3. Find the API response → Copy JSON

### Option 2: Server Logs
Add this line in cardsApi.ts before returning:
```typescript
console.log('[SAMPLE_JSON]', JSON.stringify(response, null, 2));
```

### Option 3: API Test Script
```bash
curl -X POST http://localhost:3001/api/cards \
  -H "Content-Type: application/json" \
  -d '{"query": "remediation progress analysis"}' \
  | jq . > remediation-progress-sample.json
```
