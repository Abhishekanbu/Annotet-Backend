import { Hono } from "hono";
import { validator as zValidator, resolver, describeRoute } from "hono-openapi";
import { z } from "zod/v4";
import {
  ReportInputSchema,
  ReportResponseSchema,
  SummaryTableSchema,
  SummaryTableResponseSchema,
  GPTCacheSchema,
  WorstAppSchema,
} from "./apiSchema.ts";
import axios from "axios";
import {
  createToolPromises,
  summaryTable,
  handleMergeForTools,
  formatReport,
} from "./handler_reports.ts";
import { MCPClient } from "@mastra/mcp";
import { stream, streamText, streamSSE } from "hono/streaming";
import {
  ServerResponseModelSchema,
  APIResponseModelSchema,
} from "../schema.ts";
import { mastraMCPClient } from "../setup.ts";
import pLimit from "p-limit";
import { sendEmail } from "../helpers.ts";
import { extractJWTUser } from "./middleware/jwtAuth";
import { resolvePermissions, checkPermission } from "./middleware/permissionGate";

// S1 FIX: Simple in-memory rate limiter for report generation
const RATE_LIMIT = {
  maxRequests: 5,      // Max requests per window
  windowMs: 60000,     // 1 minute window
};
const rateLimitStore = new Map<string, { count: number; resetAt: number }>();
// BUG FIX #9: Limit max entries to prevent unbounded memory growth
const MAX_RATE_LIMIT_ENTRIES = 10000;

// BUG FIX #10: Proactive cleanup interval (5 minutes)
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000;

// Start proactive cleanup of expired rate limit entries
setInterval(() => {
  const now = Date.now();
  let cleanedCount = 0;
  for (const [key, value] of rateLimitStore.entries()) {
    // Remove entries that expired more than 5 minutes ago
    if (now > value.resetAt + CLEANUP_INTERVAL_MS) {
      rateLimitStore.delete(key);
      cleanedCount++;
    }
  }
  if (cleanedCount > 0) {
    console.log(`[RateLimiter] Proactive cleanup removed ${cleanedCount} expired entries`);
  }
}, CLEANUP_INTERVAL_MS);

/**
 * Extract client identifier for rate limiting
 *
 * SECURITY FIX: X-Forwarded-For can be spoofed by malicious clients.
 * We use a multi-layer approach:
 * 1. Take only the FIRST IP from X-Forwarded-For (rightmost is client, leftmost is first proxy)
 * 2. Combine with additional request fingerprinting to make spoofing harder
 * 3. Fall back to 'unknown' only as last resort (will share rate limit)
 *
 * @param ctx - Hono context with request headers
 * @returns Client identifier string for rate limiting
 */
function getClientIdentifier(ctx: { req: { header: (name: string) => string | undefined } }): string {
  // Get the first (original client) IP from X-Forwarded-For chain
  // Format: "client, proxy1, proxy2" - we want "client"
  const forwardedFor = ctx.req.header('x-forwarded-for');
  const firstForwardedIp = forwardedFor?.split(',')[0]?.trim();

  // X-Real-IP is typically set by reverse proxies to the actual client IP
  const realIp = ctx.req.header('x-real-ip');

  // Use X-Real-IP if available (more trustworthy from proxy), else first forwarded IP
  const clientIp = realIp || firstForwardedIp || 'unknown';

  // SECURITY: Add User-Agent fingerprint to make IP spoofing less effective
  // An attacker would need to spoof both X-Forwarded-For AND match the User-Agent
  const userAgent = ctx.req.header('user-agent') || 'no-ua';
  const uaHash = userAgent.substring(0, 50); // Truncate to prevent memory bloat

  // Combine IP + UA fingerprint for more robust rate limiting
  // This makes it harder to bypass by just spoofing X-Forwarded-For
  return `${clientIp}:${uaHash}`;
}

/**
 * Check and update rate limit for a client
 * @returns true if request is allowed, false if rate limited
 */
function checkRateLimit(clientId: string): boolean {
  const now = Date.now();

  // BUG FIX #9: Cleanup expired entries when map gets too large
  if (rateLimitStore.size > MAX_RATE_LIMIT_ENTRIES) {
    for (const [key, value] of rateLimitStore.entries()) {
      if (now > value.resetAt) {
        rateLimitStore.delete(key);
      }
    }
  }

  const limiter = rateLimitStore.get(clientId) || { count: 0, resetAt: now + RATE_LIMIT.windowMs };

  // Reset if window expired
  if (now > limiter.resetAt) {
    limiter.count = 0;
    limiter.resetAt = now + RATE_LIMIT.windowMs;
  }

  // Check if rate limited
  if (limiter.count >= RATE_LIMIT.maxRequests) {
    return false;
  }

  // Increment and store
  limiter.count++;
  rateLimitStore.set(clientId, limiter);
  return true;
}

const reportsAPI = new Hono();

type ProjectDataRecord = {
  projectName: {
    name: string;
  };
  [toolName: string]: any;
};

type TransformedByTool = {
  [toolName: string]: {
    [projectName: string]: {
      [metricName: string]: number;
    };
  };
};

// A set for quick lookups of the specific metric keys we care about.
const TARGET_METRICS = new Set([
  "major",
  "critical",
  "blocker",
  "high",
  "minor",  // Added for completeness even though filtered in queries
  "low",    // Added for completeness even though filtered in queries
  "code_smells",
  "coverage",
  "p1",
  "p2",
  "p3",
  "p4",
  "p5",
  "TotalDurationAllAssets_Hours",
  "duplicated_lines_density",
  "average_latency_ms",
  "average_load_ms",
]);

/**
 * Transforms a list of raw project data records into a structured metrics-first record.
 * @param projectRecords - An array of raw data objects for each project.
 * @returns An object where keys are metric names and values are project-to-count maps.
 */
function transformProjectDataByTool(
  projectRecords: ProjectDataRecord[],
): TransformedByTool {
  const transformedResult: TransformedByTool = {};

  console.log(`========== PROJECT DATA LIST (${projectRecords.length} projects) ==========`);

  for (const record of projectRecords) {
    const projectName = record.projectName.name;

    // Iterate over all keys in the record (e.g., "projectName", "demo_jira_...").
    for (const [toolKey, toolData] of Object.entries(record)) {
      // Skip the projectName key and any non-object or null data.
      if (
        toolKey === "projectName" ||
        typeof toolData !== "object" ||
        toolData === null
      ) {
        continue;
      }

      console.log(`🔍 Processing tool "${toolKey}" for project "${projectName}"`);
      console.log(`🔍 Tool data keys:`, Object.keys(toolData));
      console.log(`🔍 Tool data sample:`, JSON.stringify(toolData).substring(0, 200));

      const projectMetrics: { [metricName: string]: number } = {};

      // Now, iterate over the metrics within each tool's data (e.g., "major", "code_smells").
      for (const [metricKey, metricValue] of Object.entries(toolData)) {
        if (typeof metricValue !== "number") {
          continue;
        }

        const isTarget =
          TARGET_METRICS.has(metricKey) || metricKey.startsWith("w_");

        if (isTarget) {
          const finalMetricKey = metricKey;
          projectMetrics[finalMetricKey] = metricValue;
        }
      }

      // Only add an entry for the tool if we found relevant metrics for this project.
      if (Object.keys(projectMetrics).length > 0) {
        console.log(`✅ Found ${Object.keys(projectMetrics).length} metrics for "${toolKey}":`, Object.keys(projectMetrics));
        // Initialize the tool object if it's the first time we've seen it.
        if (!transformedResult[toolKey]) {
          transformedResult[toolKey] = {};
        }
        // Assign the collected metrics for the current project to the tool.
        transformedResult[toolKey][projectName] = projectMetrics;
      } else {
        console.log(`⚠️ No numeric metrics found for "${toolKey}" - skipping`);
      }
    }
  }

  console.log(`\n🔍 FINAL transformedResult keys:`, Object.keys(transformedResult));
  for (const [toolKey, projects] of Object.entries(transformedResult)) {
    console.log(`  - ${toolKey}: ${Object.keys(projects).length} projects`);
  }

  return transformedResult;
}

reportsAPI.post(
  "/generate_report",
  extractJWTUser(),
  describeRoute({
    tags: ["Reports"],
    summary: "Report endpoint",
    description: "Run weekly report",
  }),
  zValidator("json", ReportInputSchema),
  async (ctx) => {
    // S1 FIX: Apply rate limiting with secure client identification
    const clientId = getClientIdentifier(ctx);
    if (!checkRateLimit(clientId)) {
      ctx.status(429);
      return ctx.json({
        status: "error",
        data: null,
        message: "Rate limit exceeded. Maximum 5 report requests per minute. Please try again later."
      });
    }

    const { projectNames, last_n_days, teamName, channelEmail } =
      (await ctx.req.valid("json")) as z.infer<typeof ReportInputSchema>;

    // BUG-H3 FIX: Add permission gate — reports access ALL MCP categories (Jira, Snyk, Datadog, etc.)
    // Require at least one allowed category; filter tool calls by allowed categories
    const jwtUser = ctx.get("jwtUser");
    const reportPermissions = await resolvePermissions(
      jwtUser?.groups,
      jwtUser?.email,
      undefined // Reports don't pass user_role in body
    );

    // Reports touch all categories — deny if user has no access to ANY category
    if (reportPermissions.gateActive && reportPermissions.allowedMcpServers.length === 0) {
      console.log(`[PermissionGate] DENIED Reports: User ${jwtUser?.email || "unknown"} has no allowed categories`);
      ctx.status(403);
      return ctx.json({
        status: "error",
        message: "You do not have permission to generate reports. Contact your administrator for access.",
        allowed_categories: [],
      });
    }

    console.log(`[PermissionGate] Reports: User ${jwtUser?.email || "unknown"} (role=${reportPermissions.resolvedRole}) allowed=[${reportPermissions.allowedMcpServers.join(", ")}]`);

    // NEW-BUG-1 FIX: Map each report tool to its MCP category for per-tool filtering
    const REPORT_TOOL_TO_MCP_CATEGORY: Record<string, string> = {
      "servicenow_get_cmdb_application_summary": "operational",
      "servicenow_get_emergency_change_summary_by_application": "operational",
      "statuspage_get_outage_summary": "operational",
      "jira_jira_query_natural_language-Prod": "functional",
      "jira_jira_query_natural_language-QA": "functional",
      "datadog_query_datadog_natural_language": "performance",
      "sonar_query_sonarqube_natural_language": "quality",
      "snyk_query_snyk_natural_language": "snyk",
    };

    const allReportTools = [
      "servicenow_get_cmdb_application_summary",
      "servicenow_get_emergency_change_summary_by_application",  // Required for operational grade
      "statuspage_get_outage_summary",
      "jira_jira_query_natural_language-Prod",
      "jira_jira_query_natural_language-QA",
      "datadog_query_datadog_natural_language",
      //"servicenow_get_incidents_by_application",
      "sonar_query_sonarqube_natural_language",  // SQL Agent replaces 3 legacy tools (calls 3x with modes)
      "snyk_query_snyk_natural_language", // Marker for direct DB query (SnykVulnerabilityClient)
      // NOTE: Snyk & Datadog tools above trigger direct DB queries, not MCP tool calls
      // NOTE: SonarQube SQL Agent is called 3 times with modes: issues, vulnerabilities, ratings
    ];

    // NEW-BUG-1 FIX: Filter tools by user's allowed MCP categories
    // When gate is active, only execute tools the user has permission for
    const relevantToolNames = reportPermissions.gateActive
      ? allReportTools.filter(tool => {
          const category = REPORT_TOOL_TO_MCP_CATEGORY[tool];
          if (!category) return true; // Unknown tools pass through (safety net)
          return reportPermissions.allowedMcpServers.includes(category);
        })
      : allReportTools;

    console.log(`[PermissionGate] Reports: Filtered tools: ${relevantToolNames.length}/${allReportTools.length} (gate=${reportPermissions.gateActive ? "active" : "disabled"})`);

    const mcpClient = await mastraMCPClient.getClient();

    // Get ALL tools from ALL servers/namespaces
    const toolsObj = await mcpClient.getToolsets();
    const allMCPTools: Record<string, any> = {};

    // Merge tools from all namespaces (demo, datadog, etc.)
    for (const [namespace, tools] of Object.entries(toolsObj)) {
      Object.assign(allMCPTools, tools);
    }

    console.log(`=> Total tools available: ${Object.keys(allMCPTools).length}`);

    const reportData: Record<
      string,
      Record<string, z.infer<typeof APIResponseModelSchema>>
    > = {};
    const summaryTableArray: Array<z.infer<typeof SummaryTableSchema>> = [];
    const totalIssueCountsRecord: Record<string, Record<string, any>> = {};
    const projectDataRecord: ProjectDataRecord[] = [];

    try {
      for (const projectName of projectNames) {
        // H1 FIX: Wrap each project in try-catch for error isolation
        try {
          console.log(`Processing project: ${projectName}`);
          reportData[projectName] = {};

          const toolPromiseFuncs = createToolPromises(
          relevantToolNames,
          allMCPTools,
          projectName
        );

        const limit = pLimit(4);

        const toolPromises = toolPromiseFuncs.map((p) => limit(p));

        const toolResults = await Promise.all(toolPromises);

        console.log("=> Size of tool results: ", toolResults.length);

        const toolsData = summaryTable(toolResults, projectName);
        summaryTableArray.push(toolsData.summaryTableData);

        console.log(
          `============= Tools Data Count for ${projectName}: ============================`,
        );
        console.log(JSON.stringify(toolsData.projectIssueCounts, null, 2));

        // Flatten _computed metrics for datadog tool so transformProjectDataByTool can process them
        const flattenedIssueCounts = { ...toolsData.projectIssueCounts };
        if (flattenedIssueCounts.datadog_query_datadog_natural_language?._computed) {
          flattenedIssueCounts.datadog_query_datadog_natural_language = {
            ...flattenedIssueCounts.datadog_query_datadog_natural_language,
            ...flattenedIssueCounts.datadog_query_datadog_natural_language._computed
          };
          console.log(`🔍 Flattened _computed metrics for datadog tool in projectDataRecord`);
        }

        // NOTE: Snyk data comes from SnykVulnerabilityClient (direct DB), not from MCP tools
        // No flattening needed here - handled separately in report generation

        projectDataRecord.push({
          projectName: {
            name: projectName,
          },
          ...flattenedIssueCounts,
        });

        for (const [toolName, issueCounts] of Object.entries(
          toolsData.projectIssueCounts,
        )) {
          if (!totalIssueCountsRecord[toolName]) {
            // Initialize the record for this tool
            console.log(`Initializing issue counts for tool: ${toolName}`);
            const worstAppValues: z.infer<typeof WorstAppSchema> = {
              appName: projectName,
              counts: issueCounts,
            };

            // For datadog tool, wrap in project_data structure for trend analysis
            if (toolName === "datadog_query_datadog_natural_language") {
              totalIssueCountsRecord[toolName] = {
                project_data: {
                  [projectName]: issueCounts
                }
              };
              console.log(`🔍 INIT: Wrapped datadog data for project "${projectName}" in project_data structure`);
            } else if (toolName.includes("snyk_query_snyk_natural_language")) {
              // For Snyk, also wrap in project_data structure for per-project trend display
              totalIssueCountsRecord[toolName] = {
                ...issueCounts,
                project_data: {
                  [projectName]: issueCounts
                }
              };
              console.log(`🔍 INIT: Wrapped Snyk data for project "${projectName}" in project_data structure`);
            } else {
              totalIssueCountsRecord[toolName] = { ...issueCounts };
            }
          } else {
            //for (const [severity, count] of Object.entries(issueCounts)) {
            //  totalIssueCountsRecord[toolName][severity] =
            //    (totalIssueCountsRecord[toolName][severity] || 0) + count;
            //}
            totalIssueCountsRecord[toolName] = handleMergeForTools(
              toolName,
              issueCounts,
              totalIssueCountsRecord[toolName],
              projectName,  // Pass project name for datadog merge
            );
          }
        }

        //console.log("Total Project Issue Counts: ");
        //console.log(toolsData.projectIssueCounts);
        } catch (projectError) {
          // H1 FIX: Catch per-project errors and continue to next project
          const errMsg = projectError instanceof Error ? projectError.message : String(projectError);
          console.error(`Failed to process project ${projectName}: ${errMsg}`);

          // Add placeholder with error status
          summaryTableArray.push({
            appName: projectName,
            owner: "NA",
            functionalGrade: "⚠️ Error",
            performanceGrade: "⚠️ Error",
            operationalGrade: "⚠️ Error",
            codequalityGrade: "⚠️ Error",
            securityGrade: "⚠️ Error",
          });
          // Continue to next project instead of failing entire report
          continue;
        }
      }

      console.log("=============== Total Issue Counts Record: ");
      console.log(totalIssueCountsRecord);

      const finalResult = transformProjectDataByTool(projectDataRecord);
      console.log("================ Count By Project");
      console.log(JSON.stringify(finalResult, null, 2));

      console.log("================ CREATING FINAL REPORT");
      const finalReport = await formatReport(
        summaryTableArray,
        totalIssueCountsRecord,
        finalResult,
        teamName,
        totalIssueCountsRecord["datadog_query_datadog_natural_language"],  // Pass unified performance+trend data
      );
      console.log("Final Report: ");
      console.log(finalReport);

      const emailResp = await sendEmail(channelEmail, finalReport, teamName);

      if (emailResp) {
        ctx.status(200);
        return ctx.json({
          status: "success",
          message: "Email sent successfully",
        });
      } else {
        ctx.status(500);
        return ctx.json({
          status: "error",
          message: "Failed to send email",
        });
      }

      /*ctx.status(200);
      return ctx.json({
        status: "success",
      });*/
    } catch (error: unknown) {
      const errMsg = error instanceof Error ? error.message : String(error);
      console.error("Error generating report:", errMsg);
      ctx.status(500);
      return ctx.json({
        status: "error",
        message: errMsg,
      });
    }
  },
);

interface ApiResponse {
  // Adjust based on your API's response structure
  response?: string;
  data?: any;
  status?: string;
}

reportsAPI.post(
  "/get_cache_val",
  describeRoute({
    tags: ["Reports"],
    summary: "Report endpoint",
    description: "Run weekly report",
  }),
  zValidator("json", GPTCacheSchema),
  async (ctx) => {
    const { userQues } = (await ctx.req.valid("json")) as z.infer<
      typeof GPTCacheSchema
    >;

    try {
      const response = await axios.post<ApiResponse>(
        "http://localhost:8000/get",
        { userQues },
        {
          headers: {
            accept: "application/json",
            "Content-Type": "application/json",
          },
          timeout: 30000, // 30 second timeout
          validateStatus: (status) => status < 500, // Don't throw on 4xx errors
        },
      );

      // You can transform the response if needed
      return ctx.json({
        success: true,
        data: response.data,
        status: response.status,
      });
    } catch (error) {
      console.error("API Proxy Error:", error);
      // FIX: Return error response instead of undefined
      return ctx.json({
        success: false,
        error: error instanceof Error ? error.message : "API Proxy Error",
        status: 500,
      }, 500);
    }
  },
);

export default reportsAPI;
