//import "./instrumentation"; // Must be the first import

// Startup guard to prevent duplicate logs on hot reload
let _serverInitialized = false;

import { Hono } from "hono";
import { cors } from "hono/cors";
import agentsApi from "./api/agentsApi";
import reportsAPI from "./api/reportsApi";
import cardsAPI from "./api/cardsApi";  // NEW - Cards API
import healthAPI from "./api/healthApi";  // NEW - Health Check API
import { feedbackApi } from "./api/feedbackApi";  // NEW - Feedback API
import suggestionsApi from "./api/suggestionsApi";  // NEW - Suggestions API
import conversationsApi from "./api/conversationsApi";  // NEW - Conversations API
import intentExtractionApi from "./api/intentExtractionApi";  // NEW - Intent Extraction Test API
import scorecardApi from "./api/scorecardApi";  // NEW - Scorecard Config API
import permissionsApi from "./api/permissionsApi";  // NEW - OPA Permissions API
import schedulerApi from "./api/schedulerApi";  // NEW - Data Import Scheduler API
import { openAPIRouteHandler } from "hono-openapi";
import { swaggerUI } from "@hono/swagger-ui";
import { logger } from "hono/logger";
import { AgentTestBedrock } from "./agents/agents";

//const client = await mastraMCPClient.getClient()
//const all_tools= await client.getTools();
//console.log("=> All tools: ")
//console.log(all_tools)

//console.log("=> Project mapping path: ", process.env.PROJECT_NAME_MAPPING_PATH);

// Connect to FastMCP server
/*const fastMCPClient = new FastMCPClient({name: "FastMCP", version: "v0.1"});
await fastMCPClient.connect(); // connect to FastMCP server
const toolsObj = await fastMCPClient.getAllTools();
console.info(`=> All tools available: ${toolsObj.length}`);*/

//console.log("Tools List:", toolsObj);

/*
const testWorkflowBuilder = newWorkflow.getWorkflow();

export const mastra = new Mastra({
  workflows: { testWorkflowBuilder },
  server: {
    port: 8001,
    build: {
      swaggerUI: true,
    },
  },
});
*/

// Test AWS Bedrock connectivity (non-blocking)
try {
  const resp = await AgentTestBedrock.generate("Capital of France is: ");
  console.log("=> Resp from test model: ", resp.text);
} catch (err) {
  console.warn("=> AWS Bedrock test failed (non-critical):", err instanceof Error ? err.message : String(err));
}
///--------------------------------------- HONO SETUP ---------------------------------------///
// Create Hono app and mount agentsApi router
const app = new Hono();

// ✅ DYNAMIC CORS - Pattern-based matching (demo.com + localhost)
app.use(
  cors({
    origin: (origin) => {
      if (!origin) return "*"; // Same-origin requests

      // Allow all demo.com subdomains + localhost
      const allowed = [
        /^https:\/\/.*\.rlcatalyst\.com$/,           // Any HTTPS demo.com subdomain
        /^http:\/\/localhost:\d+$/,                  // Any localhost port
      ];

      return allowed.some(pattern => pattern.test(origin)) ? origin : null;
    },
    allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization"],
    credentials: true,
  })
);

// ✅ OPTIONS fallback (from streaming)
app.options("*", (c) => c.text("OK"));

app.use(logger());

// -- Router
app.route("/v1", agentsApi);

// Import V2 API (SSE endpoint)
import v2Api from "./api/v2Api";
app.route("/v2", v2Api);

// Import Metrics API (monitoring endpoints)
import metricsApi from "./api/metricsApi.ts";
app.route("/metrics", metricsApi);

// Health Check API (AWS ALB monitoring)
app.route("/", healthAPI);

app.route("/reports", reportsAPI);
app.route("/cards", cardsAPI);  // NEW - Cards API at /cards/get_all_metrics
app.route("/v1/feedback", feedbackApi);  // NEW - Feedback API at /v1/feedback/*
app.route("/v1/suggestions", suggestionsApi);  // NEW - Suggestions API at /v1/suggestions/questions
app.route("/v1/conversations", conversationsApi);  // NEW - Conversations API at /v1/conversations/list
app.route("/intent", intentExtractionApi);  // NEW - Intent Extraction Test API at /intent/test
app.route("/v1", scorecardApi);  // NEW - Scorecard Config API at /v1/sprint-score/*
app.route("/api", permissionsApi);  // NEW - OPA Permissions API at /api/me/permissions, /api/health/opa
app.route("/v1", schedulerApi);  // NEW - Data Import Scheduler API at /v1/scheduler/*

// -- OpenAPI with dynamic server URL
app.get("/openapi", (c) => {
  // Build server URL dynamically from request
  const protocol = c.req.header("x-forwarded-proto") || "http";
  const host = c.req.header("x-forwarded-host") || c.req.header("host") || "localhost:4000";
  const dynamicServerUrl = `${protocol}://${host}`;

  // Use environment variable if set, otherwise use dynamic URL
  const apiBaseUrl = process.env.API_BASE_URL || dynamicServerUrl;

  console.log(`[OpenAPI] Serving spec with server URL: ${apiBaseUrl}`);

  // FIX: Use type assertion to resolve hono-openapi type inference issue
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const handler = openAPIRouteHandler(app, {
    documentation: {
      info: {
        title: "Demo Agentic MCP Client API",
        version: "0.1.5",
        description: `
# Demo Agentic MCP Client API

Enterprise-grade LLM orchestration system built with Hono (Bun runtime), integrating with 10+ monitoring/quality/security tools via Model Context Protocol (MCP).

## Key Features
- **JWT Authentication** (optional, Okta integration)
- **Semantic Caching** (Milvus + PostgreSQL, 40-160x faster)
- **Cross-Session Feedback Learning** (project-scoped positive feedback)
- **Streaming Support** (NDJSON and SSE formats)
- **Multi-Tool Orchestration** (Datadog, Jira, Snyk, SonarQube, etc.)

## JWT Authentication (Optional)

### Overview
JWT authentication is **OPTIONAL** and controlled by the \`JWT_ENABLED\` environment variable:
- **JWT_ENABLED=false** (default): System works exactly as before, uses request body for \`user_email\` and \`session_id\`
- **JWT_ENABLED=true**: JWT values from \`Authorization\` header override request body values

### How to Authenticate
When \`JWT_ENABLED=true\`, include a Bearer token in the Authorization header:

\`\`\`
Authorization: Bearer <your-jwt-token>
\`\`\`

### JWT Claims
The system extracts these claims from your JWT:
- **sub** (subject): User email address (overrides \`user_email\` in request body)
- **jti** (JWT ID): Session identifier (overrides \`session_id\` in request body)
- **exp** (expiration): Token expiration timestamp (validated with 60s clock skew tolerance)
- **nbf** (not before): Token validity start time (optional)

### Graceful Fallback
If JWT validation fails (expired, invalid format, missing claims), the system:
1. Logs a warning
2. Falls back to request body values for \`user_email\` and \`session_id\`
3. Continues processing normally (no errors)

### Security Features
- **Expiration validation**: Rejects expired tokens (exp claim check)
- **Not-before validation**: Rejects tokens used before nbf timestamp
- **Claim type validation**: Prevents injection attacks (validates email format, string types)
- **PII sanitization**: Logs hashed email (SHA-256, 8 chars) for GDPR compliance

## Session Management

### session_id (Required when JWT disabled)
- **Purpose**: Groups messages within a single user session (browser tab, chat window)
- **Format**: UUID recommended, or custom string (e.g., "session-abc-123")
- **Behavior**:
  - **JWT_ENABLED=false**: Required in request body, used directly
  - **JWT_ENABLED=true**: JWT \`jti\` claim overrides body value
  - If missing in both: System generates \`anon-{timestamp}\` as fallback
- **Lifetime**: 24 hours (configurable via \`session_expire_ts\`)
- **Usage**: Retrieves last 3-4 messages for context in LLM prompts

### conversation_id (Required)
- **Purpose**: Unique identifier for a conversation thread (may span multiple sessions)
- **Format**: UUID recommended, or custom string (e.g., "conv-001")
- **Special Values**:
  - \`"session_test"\` or \`"default_conversation"\`: Bypass mode (no storage/history)
  - Not provided: System auto-generates UUID
- **Behavior**: Used for threading messages, storing conversation history, and feedback tracking
- **Relationship to session_id**: Multiple conversations can exist within one session

## Response Formats

### Non-Streaming (/v1/chat)
Returns complete JSON response:
\`\`\`json
{
  "chat_id": "message-uuid",
  "response": [{"text": "Answer with markdown table..."}],
  "toolData": [...],  // If include_tool_data=true
  "is_response_success": true
}
\`\`\`

### NDJSON Streaming (/v1/chat/stream)
Returns newline-delimited JSON objects:
\`\`\`
{"type":"status","data":"Understanding..."}
{"type":"token","data":"Answer text chunk"}
{"type":"table","data":{"format":"table","headers":[...],"rows":[...]}}
{"type":"done","data":{"is_response_success":true,"chat_id":"..."}}
\`\`\`

### SSE Streaming (/v2/chat/stream)
Returns Server-Sent Events:
\`\`\`
event: progress
data: {"type":"progress","data":"Understanding..."}

event: message
data: {"type":"answer","data":"Answer text chunk"}

event: end
data: {"type":"end","data":"Stream ended","chat_id":"..."}
\`\`\`

## Rate Limits & Timeouts
- **Cache lookup**: 30s timeout (Milvus + PostgreSQL)
- **Tool execution**: 5-10s per tool (parallel execution, max 5 concurrent)
- **LLM generation**: 30-60s depending on model
- **Total request timeout**: 2 minutes

## Error Handling
All endpoints return standardized error responses:
\`\`\`json
{
  "error": "Error message",
  "status": 400|401|500
}
\`\`\`

## Contact & Support
- **Documentation**: See CLAUDE.md, DB_DETAILS.md, API_ACCESS.md
- **GitHub**: [MCP Client Repo](https://github.com/pixerlens/annotetsec-mcp-client-performance-repo)
        `,
      },
      servers: [
        { url: apiBaseUrl, description: "Current Server" },
        { url: "http://localhost:4000", description: "Local Development" },
      ],
      components: {
        securitySchemes: {
          bearerAuth: {
            type: "http",
            scheme: "bearer",
            bearerFormat: "JWT",
            description: "JWT Bearer token authentication (optional, controlled by JWT_ENABLED env var). When JWT_ENABLED=true, include JWT in Authorization header. JWT claims override request body values for user_email (sub claim) and session_id (jti claim). Falls back to body values if JWT validation fails.",
          },
        },
      },
      security: [
        {
          bearerAuth: [],
        },
      ],
    },
  }) as any;
  return handler(c);
});

app.get(
  "/docs",
  swaggerUI({
    url: "/openapi",
  }),
);

// -- 404 Handler
app.notFound((c) => {
  return c.text("API endpoint not found", 404);
});

// -- Error Handler
app.onError((err, c) => {
  console.error(`${err}`);
  return c.json({ error: "Internal Server Error" }, 500);
});

// ============================================================================
// STARTUP VALIDATION & BANNER (only show once, not on hot reload)
// ============================================================================
import { validatePermissionConfig } from "./api/middleware/permissionGate";

if (!_serverInitialized) {
  _serverInitialized = true;

  // NEW-BUG-5 / BUG-M2 FIX: Validate permission gate config at startup
  validatePermissionConfig();
  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
  console.log("🚀 MCP Client API Server");
  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
  console.log(`   Port:         4000`);
  console.log(`   Chat:         /v1/chat, /v1/chat/stream, /v2/chat/stream`);
  console.log(`   Conversations:/v1/conversations/list`);
  console.log(`   Metrics:      /metrics`);
  console.log(`   Health:       /health`);
  console.log(`   Feedback:     /v1/feedback`);
  console.log(`   Suggestions:  /v1/suggestions`);
  console.log(`   Intent Test:  /intent/test`);
  console.log(`   Scorecard:    /v1/sprint-score`);
  console.log(`   Permissions:  /api/me/permissions`);
  console.log(`   OPA Health:   /api/health/opa`);
  console.log(`   Scheduler:    /v1/scheduler/*`);
  console.log(`   Swagger:      /docs`);
  console.log(`   OpenAPI:      /openapi`);
  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
}

// Bun server config for Bun runtime
export default {
  port: 4000,
  host: "0.0.0.0",
  fetch: app.fetch,
  idleTimeout: 80, //time out 80sec
};

// ============================================================================
// GRACEFUL SHUTDOWN
// ============================================================================

import { healthMonitor } from "./setup";
// ✅ FIX CRITICAL-2: Import all services for cleanup
import { VulnerabilityAnalysisService } from "./services/VulnerabilityAnalysisService";
import { VulnerabilityRemediationService } from "./services/VulnerabilityRemediationService";
import { CodeQualityAnalysisService } from "./services/CodeQualityAnalysisService";
import { FunctionalDefectsAnalysisService } from "./services/FunctionalDefectsAnalysisService";
import { PerformanceAnalysisService } from "./services/PerformanceAnalysisService";
import { SprintDataAnalysisService } from "./services/SprintDataAnalysisService";

/**
 * Graceful shutdown handler
 * Stops health monitor and cleans up resources
 * ✅ FIX CRITICAL-2: Added cleanup for all services and database connections
 */
const shutdown = async (signal: string) => {
  console.log(`\n[${signal}] Received shutdown signal. Shutting down gracefully...`);

  try {
    // Stop health monitor
    if (healthMonitor.isEnabled()) {
      healthMonitor.stop();
      console.log("=> Health monitor stopped");
    }

    // ✅ FIX CRITICAL-1: Cleanup all analysis services with timeout and error isolation
    console.log("=> Cleaning up analysis services...");
    const { allSettledWithConcurrency } = await import("./utils/concurrency");

    // Timeout helper: Wraps a promise with a 5-second timeout
    const withTimeout = <T>(promise: Promise<T>, timeoutMs: number, serviceName: string): Promise<T> => {
      return Promise.race([
        promise,
        new Promise<T>((_, reject) =>
          setTimeout(() => reject(new Error(`${serviceName} cleanup timeout after ${timeoutMs}ms`)), timeoutMs)
        )
      ]);
    };

    // Run all cleanups with timeout protection (5s each) and error isolation
    const cleanupResults = await allSettledWithConcurrency([
      () => withTimeout(VulnerabilityAnalysisService.cleanupAll(), 5000, "VulnerabilityAnalysisService"),
      () => withTimeout(VulnerabilityRemediationService.cleanupAll(), 5000, "VulnerabilityRemediationService"),
      () => withTimeout(CodeQualityAnalysisService.cleanupAll(), 5000, "CodeQualityAnalysisService"),
      () => withTimeout(FunctionalDefectsAnalysisService.cleanupAll(), 5000, "FunctionalDefectsAnalysisService"),
      () => withTimeout(PerformanceAnalysisService.cleanupAll(), 5000, "PerformanceAnalysisService"),
      () => withTimeout(SprintDataAnalysisService.cleanupAll(), 5000, "SprintDataAnalysisService"),
    ], { concurrency: 6, operationName: "analysis-service-cleanup" });

    // Log cleanup results (failures don't block other cleanups)
    const failedCleanups = cleanupResults.filter(r => r.status === "rejected");
    if (failedCleanups.length > 0) {
      console.warn(`=> Warning: ${failedCleanups.length}/${cleanupResults.length} analysis services failed cleanup:`);
      failedCleanups.forEach((result, index) => {
        if (result.status === "rejected") {
          console.warn(`   - Service ${index}: ${result.reason}`);
        }
      });
    } else {
      console.log("=> All analysis services cleaned up successfully");
    }

    // ✅ FIX CRITICAL-3: Cleanup database client singletons
    console.log("=> Cleaning up database client singletons...");
    const { cleanupVulnerabilityRemediationInsightsClient } = await import("./api/cardsApi");
    await cleanupVulnerabilityRemediationInsightsClient();
    console.log("=> Database clients cleaned up");

    // ✅ FIX LEAK #1: Cleanup cache intervals (setInterval)
    console.log("=> Cleaning up cache intervals...");
    const { cleanupCacheIntervals } = await import("./api/handler");
    cleanupCacheIntervals();
    console.log("=> Cache intervals cleaned up");

    console.log("=> Graceful shutdown complete");
    process.exit(0);
  } catch (error) {
    console.error("=> Error during shutdown:", error);
    process.exit(1);
  }
};

// Register signal handlers
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
