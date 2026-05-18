// M6 FIX: Removed unused imports (WorkflowBuilder, WorkflowInputSchema, MCPClient, MastraMCPClient)
import { z } from "zod/v4";
import { ServerResponseModelSchema, APIResponseModelSchema } from "../schema";
import { getWorstGrade, statusToStatusColor } from "../helpers.ts";
import {
  SummaryTableSchema,
  SummaryTableResponseSchema,
  DeepDiveSchema,
  DeepDiveArrayAndStatusSchema,
} from "./apiSchema.ts";
import { AgentQnA } from "../agents/agents.ts";
import { calculateTrend } from "./calculate_trend";

// Direct DB clients for reports (no LLM)
import { DatadogPerformanceClient } from "../databases/DatadogPerformanceClient";
import { PERF_THRESHOLDS } from "../constants/thresholds";
import { SnykVulnerabilityClient } from "../databases/SnykVulnerabilityClient";

type TransformedByTool = {
  [toolName: string]: {
    [projectName: string]: {
      [metricName: string]: number;
    };
  };
};

type PerformanceResult = {
  projectName: string;
  record: { [metricName: string]: number };
} | null;

/**
 * Returns the current date in YYYY-MM-DD format.
 */
const getDateString = (date: Date): string => {
  const now = new Date(date);
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
};

function getQuarter(date: Date): string {
  // getMonth() returns 0-11, so add 1 to make it 1-12
  const month = date.getMonth() + 1;
  // Divide by 3 and round up to get the quarter
  return Math.ceil(month / 3).toString();
}

/**
 * S3 FIX: Sanitize HTML to prevent XSS from LLM responses
 * Escapes all HTML entities, then re-enables safe <br> tags
 */
function sanitizeLLMOutput(text: string | null | undefined): string {
  // FIX M2: Handle null/undefined input to prevent crash
  if (text == null) return '';
  // First escape all HTML entities
  let safe = String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
  // FIX: Re-enable ALL <br> variants with single comprehensive regex
  // Handles: <br>, <br/>, <br />, <BR>, <BR/>, <BR />, and any whitespace variations
  safe = safe.replace(/&lt;br\s*\/?&gt;/gi, '<br>');
  return safe;
}

/**
 * BUG FIX #2: Escape HTML entities in user data to prevent XSS
 * Used for table cell content from database/MCP tool responses
 */
function escapeHtml(text: string | null | undefined): string {
  // FIX M1: Handle null/undefined input to prevent crash
  if (text == null) return '';
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

// ----- RATINGS DICT
const RATINGS_TO_SCORE_DICT = {
  A: 1,
  B: 2,
  C: 3,
  D: 4,
  E: 5,
};

const SCORE_TO_RATINGS_DICT = {
  1: "A",
  2: "B",
  3: "C",
  4: "D",
  5: "E",
};

/**
 * A set of metrics where a lower value indicates worse performance.
 * All other metrics are assumed to be "higher is worse".
 */
const LOWER_IS_WORSE_METRICS = new Set(["coverage"]);

/**
 * Finds the worst-performing application for a given tool from the transformed data.
 *
 * @param data - The transformed data object with tool names as primary keys.
 * @param toolName - The name of the tool to analyze (e.g., 'sonar_query_sonarqube_natural_language').
 * @param primaryMetric - (Optional) The specific metric to use for comparison.
 * If provided, the function will find the project that is worst *for that metric*.
 * If omitted, the function defaults to finding the project with the highest
 * numerical value among all its "higher-is-worse" metrics.
 * @returns An object containing the project name and its record, or null if the tool or projects are not found.
 */
function getWorstPerformer(
  data: TransformedByTool,
  toolName: string,
  primaryMetric: string,
): PerformanceResult {
  const toolData = data[toolName];

  console.log("======= ", toolName);
  console.log(primaryMetric);
  console.log(toolData);

  // 1. Handle edge case where the tool doesn't exist in the data.
  if (!toolData) {
    const availableTools = Object.keys(data);
    console.error(`❌ Tool "${toolName}" not found. Available (${availableTools.length}):`, availableTools);
    return null;
  }

  const projectNames = Object.keys(toolData);

  // 2. Handle edge case where the tool has no associated projects.
  if (projectNames.length === 0) {
    return null;
  }

  // 3. The core logic to compare two projects and determine which is worse.
  const isWorse = (currentScore: number, worstScore: number): boolean => {
    // If a primary metric is specified and it's a "lower is worse" type,
    // then a smaller current score is worse.
    if (primaryMetric && LOWER_IS_WORSE_METRICS.has(primaryMetric)) {
      return currentScore < worstScore;
    }
    // For all other cases, a higher score is worse.
    return currentScore > worstScore;
  };

  // 4. A helper to calculate the score for a given project's record.
  const getScore = (record: { [key: string]: number }): number => {
    if (primaryMetric) {
      // If a metric is specified, use its value as the score. Default to -Infinity if not present.
      return record[primaryMetric] ?? -Infinity;
    }
    // Default behavior: find the highest value among all "higher-is-worse" metrics.
    return Object.entries(record)
      .filter(([key]) => !LOWER_IS_WORSE_METRICS.has(key))
      .reduce((max, [, value]) => Math.max(max, value), -Infinity);
  };

  // 5. Use the reducer to find the single worst-performing project.
  const worstProjectName = projectNames.reduce((worst, current) => {
    const worstScore = getScore(toolData[worst] ?? {});
    const currentScore = getScore(toolData[current] ?? {});

    console.log(
      `Current is: ${current} and worst is: ${worst} with value ${currentScore} and ${worstScore}`,
    );

    return isWorse(currentScore, worstScore) ? current : worst;
  });

  let value = toolData[worstProjectName]?.[primaryMetric];
  let metricVal = "";
  if (primaryMetric.startsWith("w_")) {
    // FIX: Add bounds check to prevent undefined lookup
    const numValue = typeof value === 'number' ? value : parseFloat(String(value));
    const rounded = isNaN(numValue) ? 3 : Math.round(numValue); // Default to 3 (middle rating) if NaN
    const validKey = Math.max(1, Math.min(5, rounded)) as keyof typeof SCORE_TO_RATINGS_DICT;
    metricVal = SCORE_TO_RATINGS_DICT[validKey] ?? "Unknown";
  } else if (primaryMetric.includes("_ms") && value !== undefined) {
    // Convert milliseconds to seconds for latency/load metrics
    metricVal = (value / 1000).toFixed(1);
  } else {
    // Handle undefined values (e.g., when load time column doesn't exist)
    metricVal = value !== undefined ? value.toString() : "N/A";
  }

  return {
    projectName: worstProjectName + ` - ${metricVal}`,
    record: toolData[worstProjectName] ?? {},
  };
}

/**
 * Finds the best-performing application for a given tool from the transformed data.
 *
 * @param data - The transformed data object with tool names as primary keys.
 * @param toolName - The name of the tool to analyze.
 * @param primaryMetric - (Optional) The specific metric to use for comparison.
 * @returns An object containing the project name and its record, or null if not found.
 */
function getBestPerformer(
  data: TransformedByTool,
  toolName: string,
  primaryMetric: string,
): PerformanceResult {
  const toolData = data[toolName];

  if (!toolData) {
    const availableTools = Object.keys(data);
    console.error(`❌ Tool "${toolName}" not found. Available (${availableTools.length}):`, availableTools);
    return null;
  }

  const projectNames = Object.keys(toolData);

  if (projectNames.length === 0) {
    return null;
  }

  // Helper to determine if the current project is better than the best one found so far.
  const isBetter = (currentScore: number, bestScore: number): boolean => {
    if (primaryMetric && LOWER_IS_WORSE_METRICS.has(primaryMetric)) {
      // For metrics like 'coverage', a higher score is better.
      return currentScore > bestScore;
    }
    // For all other metrics, a lower score is better.
    return currentScore < bestScore;
  };

  // Helper to get the performance score for a project record.
  const getScore = (record: { [key: string]: number }): number => {
    if (primaryMetric) {
      // Use the specified metric's value, defaulting if it doesn't exist.
      // A high default ensures it won't be picked as the best if the metric is missing.
      return record[primaryMetric] ?? Infinity;
    }
    // Default: find the lowest value among all "higher-is-worse" metrics.
    return Object.entries(record)
      .filter(([key]) => !LOWER_IS_WORSE_METRICS.has(key))
      .reduce((min, [, value]) => Math.min(min, value), Infinity);
  };

  // Find the project with the best score.
  const bestProjectName = projectNames.reduce((best, current) => {
    const bestScore = getScore(toolData[best] ?? {});
    const currentScore = getScore(toolData[current] ?? {});
    return isBetter(currentScore, bestScore) ? current : best;
  });

  let value = toolData[bestProjectName]?.[primaryMetric];
  let metricVal = "";
  if (primaryMetric.startsWith("w_")) {
    const numValue = typeof value === 'number' ? value : parseFloat(String(value));
    const rounded = isNaN(numValue) ? 3 : Math.round(numValue);
    const validKey = Math.max(1, Math.min(5, rounded)) as keyof typeof SCORE_TO_RATINGS_DICT;
    metricVal = SCORE_TO_RATINGS_DICT[validKey] ?? "Unknown";
  } else if (primaryMetric.includes("_ms") && value !== undefined) {
    // Convert milliseconds to seconds for latency/load metrics
    metricVal = (value / 1000).toFixed(1);
  } else {
    // Handle undefined values (e.g., when load time column doesn't exist)
    metricVal = value !== undefined ? value.toString() : "N/A";
  }

  return {
    projectName: bestProjectName + ` - ${metricVal}`,
    record: toolData[bestProjectName] ?? {},
  };
}

/**
 * Formats all applications for a given metric from highest to lowest (or lowest to highest for "lower is worse" metrics).
 * Returns a comma-separated string showing all projects with their values.
 *
 * @param data - The transformed data object with tool names as primary keys.
 * @param toolName - The name of the tool to analyze.
 * @param primaryMetric - The specific metric to use for comparison.
 * @returns A formatted string with all projects and their values, or "--" if no data.
 */
function getAllPerformersFormatted(
  data: TransformedByTool,
  toolName: string,
  primaryMetric: string,
): string {
  const toolData = data[toolName];

  if (!toolData) {
    const availableTools = Object.keys(data);
    console.error(`❌ Tool "${toolName}" not found. Available (${availableTools.length}):`, availableTools);
    return "--";
  }

  const projectNames = Object.keys(toolData);

  if (projectNames.length === 0) {
    return "--";
  }

  // Determine if this is a "lower is worse" metric (should be sorted ascending instead of descending)
  const isLowerIsWorseMetric = LOWER_IS_WORSE_METRICS.has(primaryMetric);

  // Extract all projects with their metric values
  const projectsWithValues = projectNames
    .map((projectName) => {
      const record = toolData[projectName] ?? {};
      const value = record[primaryMetric];

      // Skip projects without this metric
      if (value === undefined || value === null) {
        return null;
      }

      return {
        projectName,
        value: value as number,
      };
    })
    .filter((item): item is { projectName: string; value: number } => item !== null);

  if (projectsWithValues.length === 0) {
    return "--";
  }

  // Sort: highest to lowest by default, or lowest to highest for "lower is worse" metrics
  projectsWithValues.sort((a, b) => {
    if (isLowerIsWorseMetric) {
      return a.value - b.value; // Ascending (lowest first)
    } else {
      return b.value - a.value; // Descending (highest first)
    }
  });

  // Format each project with its value
  const formattedProjects = projectsWithValues
    .map((item) => {
      let formattedValue = "";

      if (primaryMetric.startsWith("w_")) {
        // Convert numeric rating to letter grade
        const rounded = isNaN(item.value) ? 3 : Math.round(item.value);
        const validKey = Math.max(1, Math.min(5, rounded)) as keyof typeof SCORE_TO_RATINGS_DICT;
        formattedValue = SCORE_TO_RATINGS_DICT[validKey] ?? item.value.toString();
      } else if (primaryMetric.includes("_ms")) {
        // Convert milliseconds to seconds
        formattedValue = (item.value / 1000).toFixed(1);
        // Skip projects with 0.0 values (negligible latency/load)
        if (formattedValue === "0.0") {
          return null;
        }
      } else if (primaryMetric === "coverage" || primaryMetric === "duplicated_lines_density") {
        // Show as percentage with 1 decimal place
        formattedValue = item.value.toFixed(1);
      } else {
        // Show as integer for counts
        formattedValue = Math.round(item.value).toString();
      }

      return `${item.projectName}: ${formattedValue}`;
    })
    .filter((item): item is string => item !== null); // Filter out null entries

  // Join all projects with commas
  return formattedProjects.join(", ");
}

/**
 * Returns the current epoch time in seconds.
 */
const getCurrentEpochTimeSeconds = (): number => {
  return Math.floor(Date.now() / 1000);
};

/**
 * Returns the new date
 */

const subtractDaysFromCurrnetDate = (daysToSubtract: number): Date => {
  const newDate = new Date(); // Current Date
  newDate.setDate(newDate.getDate() - daysToSubtract);
  return newDate;
};

const getDateToEpochTimeSeconds = (date: Date): number => {
  return Math.floor(date.getTime() / 1000);
};

export const createToolPromises = (
  relevantToolNames: Array<string>,
  allMCPTools: Record<string, any>,
  projectName: string,
): Array<() => Promise<any>> => {
  return relevantToolNames.map((toolName) => async () => {
    const lookupKey = toolName.split("-")[0] as string;

    // Flexible tool lookup - remove "demo_" prefix and find matching tool
    // Handles: "demo_jira_..." → "jira_..." or "jira_..." → "jira_..."
    const baseToolName = lookupKey.replace(/^demo_/, "");
    const toolKeys = Object.keys(allMCPTools);
    const matchingKey = toolKeys.find(key => key.endsWith(baseToolName));
    const singleTool = matchingKey ? allMCPTools[matchingKey] : null;

    let applicableEnv = null;
    if (toolName.split("-")[1]) {
      applicableEnv = toolName.split("-")[1] as string;
    }

    // Handle DIRECT DB tools first (no MCP tool required)
    if (toolName.includes("datadog_query_datadog_natural_language")) {
      // DIRECT DB QUERY - No MCP/LLM (10-25x faster)
      console.log(`-- Executing tool: ${toolName} for project: ${projectName}`);
      try {
        console.log(`[DirectDB] Executing Datadog query for: ${projectName}`);

        const datadogClient = new DatadogPerformanceClient();
        const trendData = await datadogClient.getDailyLatencyTrend(projectName, 60);
        const statusInfo = datadogClient.getPerformanceStatus(trendData.rows);

        // Format response to match APIResponseModelSchema
        const resp = {
          structuredContent: {
            status: "success",
            data: {
              status: "success",
              projectName_fromUser: projectName,
              projectsData: {
                format: "table",
                headers: trendData.headers,
                rows: trendData.rows,
              },
              totalProjectCount: 1,
              issueCount: { total_count_dict: null, project_level_counts: null },
              failedProjects: null,
              errorMsg: null,
              statusNExplanation: [
                {
                  status: statusInfo.status,
                  explanation: statusInfo.explanation,
                  grade: null,  // Schema expects A-E grades, we use color status instead
                  metric_name: "performance",
                },
              ],
            },
            required_schema: null,
            relevant_prompt: null,
          },
        };

        console.log(`[DirectDB] Datadog returned ${trendData.rows.length} rows, status=${statusInfo.status}`);

        const respData = resp.structuredContent as z.infer<typeof ServerResponseModelSchema>;
        if (respData.data) {
          const validatedData = APIResponseModelSchema.parse(respData.data);
          return { toolName, validatedData };
        }
        return { toolName, validatedData: null };
      } catch (error: unknown) {
        const errMsg = error instanceof Error ? error.message : String(error);
        console.error(`[DirectDB:${toolName}] Error for ${projectName}: ${errMsg}`);
        return { toolName, validatedData: null, error: errMsg };
      }
    }

    if (toolName.includes("snyk_query_snyk_natural_language")) {
      // DIRECT DB QUERY - No MCP/LLM (10-60x faster)
      console.log(`-- Executing tool: ${toolName} for project: ${projectName}`);
      try {
        console.log(`[DirectDB] Executing Snyk query for: ${projectName}`);

        const snykClient = new SnykVulnerabilityClient();
        const vulnResult = await snykClient.getVulnerabilityCounts(projectName);

        // Also fetch weekly trend data for CVSS trend calculation (uses regression)
        const weeklyTrendData = await snykClient.getWeeklyTrendData(projectName, 12);
        console.log(`[DirectDB] Snyk weekly trend data: ${weeklyTrendData.rows.length} weeks of data`);

        // Format response to match APIResponseModelSchema
        const resp = {
          structuredContent: {
            status: "success",
            data: {
              status: "success",
              projectName_fromUser: projectName,
              projectsData: {
                // Include weekly trend data for calculateTrend (uses avg_cvss as the metric)
                format: weeklyTrendData.format,
                headers: weeklyTrendData.headers,
                rows: weeklyTrendData.rows,
              },
              totalProjectCount: 1,
              issueCount: {
                total_count_dict: vulnResult.issueCount.total_count_dict,
                project_level_counts: null,  // Required by schema
              },
              failedProjects: null,
              errorMsg: null,
              statusNExplanation: vulnResult.statusNExplanation.map((s) => ({
                status: s.status,
                explanation: s.explanation,
                grade: null,  // Schema expects A-E grades, we use color status instead
                metric_name: "security",
              })),
            },
            required_schema: null,
            relevant_prompt: null,
          },
        };

        console.log(
          `[DirectDB] Snyk returned counts: blocker=${vulnResult.issueCount.total_count_dict.blocker}, critical=${vulnResult.issueCount.total_count_dict.critical}, major=${vulnResult.issueCount.total_count_dict.major}`
        );

        const respData = resp.structuredContent as z.infer<typeof ServerResponseModelSchema>;
        if (respData.data) {
          const validatedData = APIResponseModelSchema.parse(respData.data);
          return { toolName, validatedData };
        }
        return { toolName, validatedData: null };
      } catch (error: unknown) {
        const errMsg = error instanceof Error ? error.message : String(error);
        console.error(`[DirectDB:${toolName}] Error for ${projectName}: ${errMsg}`);
        return { toolName, validatedData: null, error: errMsg };
      }
    }

    // MCP tool-based execution for other tools
    //console.log(singleTool)
    if (singleTool) {
      console.log(`-- Executing tool: ${toolName} for project: ${projectName}`);
      try {
        let resp = null;

        if (
          toolName.includes("jira_jira_query_natural_language")
        ) {
          // Jira SQL Agent: query (required), project_id (optional), mode (required)
          // Environment (Prod/QA) is encoded in the query text
          const envLabel = applicableEnv || "all environments";
          resp = await singleTool.execute({
            context: {
              input_data: {
                query: `${envLabel} bugs for ${projectName}`,
                project_id: projectName,
                mode: "jira",
              },
            },
          });
        } else if (toolName.includes("statuspage_get_outage_summary")) {
          resp = await singleTool.execute({
            context: {
              input_data: {
                asset_filter: projectName,
              },
            },
          });
        } else if (
          toolName.includes("sonar_query_sonarqube_natural_language") ||
          toolName.includes("query_sonarqube_natural_language")
        ) {
          // SQL Agent: Call 3 times with different modes to replace 3 legacy tools
          // Mode 1: issues (bugs, code smells)
          const issuesResp = await singleTool.execute({
            context: {
              input_data: {
                query: `bugs and code smells for ${projectName}`,
                project_id: projectName,
                mode: "issues"
              },
            },
          });

          // Mode 2: vulnerabilities (security hotspots)
          const vulnResp = await singleTool.execute({
            context: {
              input_data: {
                query: `code vulnerabilities for ${projectName}`,
                project_id: projectName,
                mode: "vulnerabilities"
              },
            },
          });

          // Mode 3: ratings (coverage, duplication, quality grades)
          const ratingsResp = await singleTool.execute({
            context: {
              input_data: {
                query: `code quality ratings for ${projectName}`,
                project_id: projectName,
                mode: "ratings"
              },
            },
          });

          // Combine the 3 responses into a single response structure
          // Use ratings as the base (has most comprehensive data)
          const ratingsData = (ratingsResp as any)?.structuredContent?.data || {};
          const issuesData = (issuesResp as any)?.structuredContent?.data?.issueCount?.total_count_dict || {};
          const vulnData = (vulnResp as any)?.structuredContent?.data?.issueCount?.total_count_dict || {};

          // Merge issue counts into the ratings response
          if (ratingsData.issueCount && ratingsData.issueCount.total_count_dict) {
            // Add bugs and code_smells from issues mode
            ratingsData.issueCount.total_count_dict.bugs = issuesData.bugs ?? ratingsData.issueCount.total_count_dict.bugs ?? 0;
            ratingsData.issueCount.total_count_dict.code_smells = issuesData.code_smells ?? ratingsData.issueCount.total_count_dict.code_smells ?? 0;

            // Add vulnerability severity breakdown from vulnerabilities mode
            ratingsData.issueCount.total_count_dict.critical_issues = vulnData.critical_issues ?? 0;
            ratingsData.issueCount.total_count_dict.high_issues = vulnData.high_issues ?? 0;
            ratingsData.issueCount.total_count_dict.medium_issues = vulnData.medium_issues ?? 0;
            ratingsData.issueCount.total_count_dict.low_issues = vulnData.low_issues ?? 0;
            ratingsData.issueCount.total_count_dict.total_vulnerabilities = vulnData.total_issues ?? 0;
          }

          // Return merged response
          resp = ratingsResp;
          console.log(`[SonarSQL] Combined 3 mode responses for ${projectName}`);
        } else if (
          toolName.includes("servicenow_get_emergency_change_summary_by_application")
        ) {

          resp = await singleTool.execute({
            context: {
              input_data: {
                projectID: projectName
              },
            },
          });
        } else if (
          toolName.includes("servicenow_get_cmdb_application_summary")
        ) {
          resp = await singleTool.execute({
            context: {
              input_data: {
                projectID: projectName,
              },
            },
          });
        }

        // FIX C2: Check if resp is null before accessing structuredContent
        if (!resp) {
          console.warn(`-- Tool ${toolName} for project ${projectName} returned no response (no handler matched)`);
          return { toolName, validatedData: null };
        }

        const respData = resp.structuredContent as z.infer<
          typeof ServerResponseModelSchema
        >;

        console.log(`-- Tool ${toolName} response:`, JSON.stringify(respData).substring(0, 200));

        if (respData.data) {
          const validatedData = APIResponseModelSchema.parse(respData.data);
          return { toolName, validatedData };
        } else {
          console.warn(
            `-- Tool ${toolName} for project ${projectName} did not return any data.`,
          );
          console.warn(`-- Response was:`, respData);
          return { toolName, validatedData: null };
        }
      } catch (error: unknown) {
        // FIX H4: Properly type error and extract message
        const errMsg = error instanceof Error ? error.message : String(error);
        console.error(
          `-- Error executing tool ${toolName} for project ${projectName}: ${errMsg}`,
        );
        return { toolName, validatedData: null, error: errMsg };
      }
    } else {
      console.warn(`-- Tool not found: ${toolName}`);
      return { toolName, validatedData: null };
    }
  });
};

export const summaryTable = (
  toolResults: any[],
  projectName: string,
): z.infer<typeof SummaryTableResponseSchema> => {
  const issueCountsRecord: Record<string, Record<string, any>> = {};
  issueCountsRecord["projectName"] = { name: projectName };
  const DEFAULT_VALUE = "Green";

  let functionalGrade = DEFAULT_VALUE;
  let performanceGrade = DEFAULT_VALUE;
  let operationalGrade = DEFAULT_VALUE;
  let codequalityGrade = DEFAULT_VALUE;
  let sonarSecurityRating = DEFAULT_VALUE;
  let sonarMaintainabilityRating = DEFAULT_VALUE;
  let sonarUnitTestRating = DEFAULT_VALUE;
  let sonarCodeRating = DEFAULT_VALUE;
  let sonarCodeRelaibilityRating = DEFAULT_VALUE;
  let snykRating = DEFAULT_VALUE;
  let snykTrendDirection = "Flat";
  let snykTrendAnalysis = "No trend data";
  let securityGrade = DEFAULT_VALUE;
  let serviceNowIncidentRating = DEFAULT_VALUE;
  let serviceNowAppOwner = null;
  let serviceNowBusinessOwner = null;

  for (const result of toolResults) {
    if (result && result.validatedData) {
      //reportData[projectName][result.toolName] =
      // result.validatedData as z.infer<typeof APIResponseModelSchema>;

      // BUG FIX #6: Use safeParse instead of unsafe type assertion
      const parseResult = APIResponseModelSchema.safeParse(result.validatedData);
      if (!parseResult.success) {
        console.warn(`[summaryTable] Invalid data from ${result.toolName}: ${parseResult.error.message}`);
        continue;
      }
      const validatedData = parseResult.data;

      if (
        result.toolName.includes("sonar_query_sonarqube_natural_language") ||
        result.toolName.includes("query_sonarqube_natural_language")
      ) {
        // SQL Agent called 3 times with modes (issues, vulnerabilities, ratings)
        // Each mode returns different fields - MERGE all results under same key
        const newIssueData = validatedData.issueCount?.total_count_dict ?? {};

        // Get existing data (from previous mode calls) or start fresh
        const existingData = issueCountsRecord[result.toolName] || {};

        // Merge new data into existing (preserves fields from all 3 modes)
        const mergedData = { ...existingData, ...newIssueData };

        // Convert worst_* grades (A-E strings) to numeric scores for compatibility
        const gradeToScore: Record<string, number> = { 'A': 1, 'B': 2, 'C': 3, 'D': 4, 'E': 5, 'Unknown': 3 };

        if (mergedData.worst_reliability) {
          mergedData.w_reliability_rating = gradeToScore[mergedData.worst_reliability as string] ?? 3;
        }
        if (mergedData.worst_security) {
          mergedData.w_security_rating = gradeToScore[mergedData.worst_security as string] ?? 3;
        }
        if (mergedData.worst_maintainability) {
          mergedData.w_maintainability_rating = gradeToScore[mergedData.worst_maintainability as string] ?? 3;
        }

        // Flatten vulnerability severity for report processing (from vulnerabilities mode)
        if (mergedData.critical_issues !== undefined) {
          mergedData.critical = mergedData.critical_issues;
        }
        if (mergedData.high_issues !== undefined) {
          mergedData.high = mergedData.high_issues;
        }
        if (mergedData.medium_issues !== undefined) {
          mergedData.medium = mergedData.medium_issues;
        }
        if (mergedData.low_issues !== undefined) {
          mergedData.low = mergedData.low_issues;
        }

        // Also use coverage_avg for coverage field
        if (mergedData.coverage_avg !== undefined && mergedData.coverage === undefined) {
          mergedData.coverage = mergedData.coverage_avg;
        }

        issueCountsRecord[result.toolName] = mergedData;
      } else {
        issueCountsRecord[result.toolName] =
          validatedData.issueCount?.total_count_dict ?? {};
      }

      if (
        result.toolName.includes("jira_jira_query_natural_language-Prod")
      ) {
        //console.log('Jira prod: ',result.validatedData.statusNExplanation)
        //functionalGrade = result.validatedData.statusNExplanation[0].status;

        if (result.validatedData.statusNExplanation) {
          functionalGrade = result.validatedData.statusNExplanation[0].status
            ? result.validatedData.statusNExplanation[0].status
            : "NA";
        } else {
          functionalGrade = "NA";
        }
      } else if (
        result.toolName.includes("datadog_query_datadog_natural_language")
      ) {
        // NEW: Parse table data from SQL Agent (90 rows of daily metrics)
        // Extract latency values, calculate median for status, average for trends
        console.log('DD: Parsing table data from SQL Agent...');

        // Check if we have projectsData (table format from SQL Agent)
        if (result.validatedData.projectsData && Object.keys(result.validatedData.projectsData).length > 0) {
          const projectsData = result.validatedData.projectsData;

          // Collect all latency and load time values for median/average calculation
          const latencyValues: number[] = [];
          const loadTimeValues: number[] = [];  // For RUM-only projects

          // Extract from table rows (actual format: { format, headers, rows })
          if (projectsData.rows && Array.isArray(projectsData.rows)) {
            for (const row of projectsData.rows) {
              // Each row has avg_latency_ms as a string (APM)
              if (row.avg_latency_ms) {
                const latency = parseFloat(row.avg_latency_ms);
                if (!isNaN(latency) && latency > 0) {
                  latencyValues.push(latency);
                }
              }
              // Also extract average_load_ms for RUM-only projects
              if (row.average_load_ms) {
                const loadTime = parseFloat(row.average_load_ms);
                if (!isNaN(loadTime) && loadTime > 0) {
                  loadTimeValues.push(loadTime);
                }
              }
            }
          }

          if (latencyValues.length > 0) {
            // Calculate median for status determination (more robust to outliers)
            const sortedValues: number[] = [...latencyValues].sort((a, b) => a - b);
            const mid: number = Math.floor(sortedValues.length / 2);
            const median: number = sortedValues.length % 2 === 0
              ? ((sortedValues[mid - 1] ?? 0) + (sortedValues[mid] ?? 0)) / 2
              : (sortedValues[mid] ?? 0);

            // Calculate average for issue count (trend analysis)
            const average: number = latencyValues.reduce((sum, val) => sum + val, 0) / latencyValues.length;

            // Determine status color using centralized APM thresholds (using MEDIAN)
            // Red: > 500ms, Yellow: > 300ms, Green: <= 300ms (from PERF_THRESHOLDS.apm)
            if (median > PERF_THRESHOLDS.apm.red) {
              performanceGrade = "Red";
            } else if (median > PERF_THRESHOLDS.apm.yellow) {
              performanceGrade = "Yellow";
            } else {
              performanceGrade = "Green";
            }

            // Calculate trend for summary table using calculate_trend module
            let trendDirection = "Flat";
            let trendAnalysis = "No trend data";
            let trendSprints: any[] = [];
            let trendSprintDays = 14;
            try {
              const trendResult = calculateTrend(result.validatedData.projectsData);
              trendDirection = trendResult.trendDirection;
              trendAnalysis = trendResult.trendAnalysis;
              trendSprints = trendResult.sprints || [];
              trendSprintDays = trendResult.sprintDays;
              console.log(`📊 Trend calculated: ${trendDirection} - ${trendAnalysis} (${trendSprints.length} sprints)`);
            } catch (error: unknown) {
              const errMsg = error instanceof Error ? error.message : String(error);
              console.warn(`⚠️ Could not calculate trend: ${errMsg}`);
            }

            // Calculate average load time if available
            const avgLoadTime = loadTimeValues.length > 0
              ? loadTimeValues.reduce((sum, val) => sum + val, 0) / loadTimeValues.length
              : 0;

            // Store FULL validatedData for trend analysis + aggregated metrics for status
            // The merge function will store this in project_data, and formatPerformanceGrade will access the raw rows
            issueCountsRecord[result.toolName] = {
              ...result.validatedData,  // Include full data (projectsData.rows for trend)
              // Add computed metrics for backward compatibility
              _computed: {
                median_latency_ms: Math.round(median),
                average_latency_ms: Math.round(average),
                average_load_ms: Math.round(avgLoadTime),  // Include load time for fallback
                data_points: latencyValues.length,
                status: performanceGrade,
                trendDirection: trendDirection,  // Store trend direction for summary table
                trendAnalysis: trendAnalysis,
                sprints: trendSprints,  // Cache sprints to avoid recalculating
                sprintDays: trendSprintDays
              }
            };

            console.log(`✅ Datadog metrics: median=${median.toFixed(2)}ms, avg=${average.toFixed(2)}ms, load=${avgLoadTime.toFixed(2)}ms, status=${performanceGrade}, trend=${trendDirection}, ${latencyValues.length} data points`);
          } else if (loadTimeValues.length > 0) {
            // FALLBACK: RUM-only projects (no APM latency, but have page load times)
            console.log(`📊 RUM-only project: Using load time data (${loadTimeValues.length} data points)`);

            const avgLoadTime = loadTimeValues.reduce((sum, val) => sum + val, 0) / loadTimeValues.length;

            // Calculate trend using load time column
            let trendDirection = "Flat";
            let trendAnalysis = "No trend data";
            try {
              const trendResult = calculateTrend(result.validatedData.projectsData, { metricType: 'latency' });
              trendDirection = trendResult.trendDirection;
              trendAnalysis = trendResult.trendAnalysis;
              console.log(`📊 Load time trend calculated: ${trendDirection} - ${trendAnalysis}`);
            } catch (error: unknown) {
              const errMsg = error instanceof Error ? error.message : String(error);
              console.warn(`⚠️ Could not calculate load time trend: ${errMsg}`);
            }

            // Use centralized RUM thresholds for page load
            // Red: > 4000ms, Yellow: > 2500ms, Green: <= 2500ms (from PERF_THRESHOLDS.rum)
            if (avgLoadTime > PERF_THRESHOLDS.rum.red) {
              performanceGrade = "Red";
            } else if (avgLoadTime > PERF_THRESHOLDS.rum.yellow) {
              performanceGrade = "Yellow";
            } else {
              performanceGrade = "Green";
            }

            issueCountsRecord[result.toolName] = {
              ...result.validatedData,
              _computed: {
                median_latency_ms: 0,
                average_latency_ms: 0,
                average_load_ms: Math.round(avgLoadTime),
                data_points: loadTimeValues.length,
                status: performanceGrade,
                trendDirection: trendDirection,
                trendAnalysis: trendAnalysis,
                sprints: [],
                sprintDays: 14
              }
            };

            console.log(`✅ RUM-only Datadog metrics: load=${avgLoadTime.toFixed(2)}ms, status=${performanceGrade}, trend=${trendDirection}`);
          } else {
            console.warn('⚠️ No latency or load time values found in Datadog table data');
            performanceGrade = "NA";
            // Store proper structure with empty data (not just a message object)
            // This ensures merge logic can still process it correctly
            issueCountsRecord[result.toolName] = {
              ...result.validatedData,  // Keep the original structure
              _computed: {
                median_latency_ms: 0,
                average_latency_ms: 0,
                average_load_ms: 0,
                data_points: 0,
                status: "NA",
                trendDirection: "NA",
                trendAnalysis: "No latency data available",
                sprints: [],
                sprintDays: 14
              }
            };
          }
        } else if (
          result.validatedData.statusNExplanation &&
          result.validatedData.statusNExplanation.length > 0
        ) {
          // FALLBACK: Legacy format with pre-computed status (old tool)
          if (result.validatedData.statusNExplanation[0].status) {
            performanceGrade = result.validatedData.statusNExplanation[0].status
              ? result.validatedData.statusNExplanation[0].status
              : "NA";
          } else {
            performanceGrade = "NA";
          }
        } else {
          console.warn('⚠️ No Datadog data found (neither table nor statusNExplanation)');
          performanceGrade = "NA";
        }
      } else if (
        result.toolName.includes("sonar_query_sonarqube_natural_language") ||
        result.toolName.includes("query_sonarqube_natural_language")
      ) {
        // SQL Agent returns combined data from all 3 modes (issues, vulnerabilities, ratings)
        // Extract all ratings from statusNExplanation and issueCount.total_count_dict

        if (result.validatedData.statusNExplanation && result.validatedData.statusNExplanation.length > 0) {
          // Get overall code rating from first status
          sonarCodeRating = result.validatedData.statusNExplanation[0].status || "NA";

          // Look for specific metric ratings in statusNExplanation
          for (const status of result.validatedData.statusNExplanation) {
            const metricName = status.metric_name?.toLowerCase() || '';
            if (metricName.includes("reliability") || metricName === "w_reliability_rating") {
              sonarCodeRelaibilityRating = status.status;
            } else if (metricName.includes("security") || metricName === "w_security_rating") {
              sonarSecurityRating = status.status;
            } else if (metricName.includes("coverage") || metricName === "coverage") {
              sonarUnitTestRating = status.status;
            } else if (metricName.includes("maintainability") || metricName === "w_maintainability_rating") {
              sonarMaintainabilityRating = status.status;
            }
          }
        }

        // Fallback: Extract ratings from issueCount.total_count_dict
        const issueCount = result.validatedData.issueCount?.total_count_dict || {};
        if (issueCount) {
          // Map worst_* grades (A-E) to status colors (Green/Yellow/Red)
          const gradeToStatus: Record<string, string> = {
            'A': 'Green', 'B': 'Yellow', 'C': 'Yellow', 'D': 'Red', 'E': 'Red', 'Unknown': 'NA'
          };

          if (sonarCodeRelaibilityRating === "Green" || sonarCodeRelaibilityRating === "NA") {
            const worstReliability = issueCount.worst_reliability as string || 'A';
            sonarCodeRelaibilityRating = gradeToStatus[worstReliability] || sonarCodeRelaibilityRating;
          }
          if (sonarSecurityRating === "Green" || sonarSecurityRating === "NA") {
            const worstSecurity = issueCount.worst_security as string || 'A';
            sonarSecurityRating = gradeToStatus[worstSecurity] || sonarSecurityRating;
          }
          if (sonarMaintainabilityRating === "Green" || sonarMaintainabilityRating === "NA") {
            const worstMaintainability = issueCount.worst_maintainability as string || 'A';
            sonarMaintainabilityRating = gradeToStatus[worstMaintainability] || sonarMaintainabilityRating;
          }

          // Coverage: use coverage_avg to determine unit test rating
          if (sonarUnitTestRating === "Green" || sonarUnitTestRating === "NA") {
            const coverageAvg = issueCount.coverage_avg as number || 0;
            if (coverageAvg >= 85) sonarUnitTestRating = "Green";
            else if (coverageAvg >= 50) sonarUnitTestRating = "Yellow";
            else sonarUnitTestRating = "Red";
          }

          // Update sonarCodeRating based on vulnerability severity
          const criticalIssues = issueCount.critical_issues as number || 0;
          const highIssues = issueCount.high_issues as number || 0;
          if (criticalIssues > 0) {
            sonarCodeRating = "Red";
          } else if (highIssues > 10) {
            sonarCodeRating = sonarCodeRating === "Red" ? "Red" : "Yellow";
          }
        }

        console.log(`[SonarSQL] Extracted ratings: code=${sonarCodeRating}, reliability=${sonarCodeRelaibilityRating}, security=${sonarSecurityRating}, maintainability=${sonarMaintainabilityRating}, coverage=${sonarUnitTestRating}`);
      } else if (
        result.toolName.includes("snyk_query_snyk_natural_language")
      ) {
        //console.log('Snyk: ',result.validatedData.statusNExplanation)
        if (result.validatedData.statusNExplanation &&
            result.validatedData.statusNExplanation.length > 0) {
          snykRating = result.validatedData.statusNExplanation[0].status;
        } else {
          snykRating = "Unknown"; // Explicitly indicate missing data - never default to "safe"
          console.warn(`[Snyk] Missing status data, marking as Unknown`);
        }

        // Calculate CVSS trend using linear regression (same as Datadog latency)
        // Data format: { date, avg_cvss, max_cvss, critical_major_count, total_count }
        // C2 FIX: Use optional chaining for null safety
        if (result.validatedData.projectsData?.rows?.length >= 2) {
          try {
            // Calculate CVSS trend
            const cvssResult = calculateTrend(result.validatedData.projectsData, { metricType: 'cvss' });
            console.log(`📊 Snyk CVSS Trend: ${cvssResult.trendDirection} - ${cvssResult.trendAnalysis}`);

            // Calculate severity-weighted vulnerability trend
            // Weights: CRITICAL=0.9, HIGH=0.7, MEDIUM=0.5, LOW=0.3
            // This prioritizes high-severity vulns over low-severity ones
            const weightedVulnData = {
              ...result.validatedData.projectsData,
              rows: result.validatedData.projectsData.rows.map((row: any) => {
                const critical = row.critical_count || 0;
                const high = row.high_count || 0;
                const medium = row.medium_count || 0;
                const low = row.low_count || 0;
                // Calculate weighted severity score
                const weightedScore = (critical * 0.9) + (high * 0.7) + (medium * 0.5) + (low * 0.3);
                return {
                  date: row.date,
                  avg_cvss: weightedScore,  // Reuse avg_cvss column for weighted score
                };
              })
            };

            let vulnTrendDirection = "Flat";
            let vulnResult: any = null;
            try {
              vulnResult = calculateTrend(weightedVulnData, { metricType: 'cvss' });  // Use cvss type to allow 0 values
              vulnTrendDirection = vulnResult.trendDirection;
              console.log(`📊 Snyk Weighted Vuln Trend: ${vulnTrendDirection} - ${vulnResult.trendAnalysis}`);
            } catch {
              console.log(`⚠️ Could not calculate weighted vuln trend, using CVSS only`);
            }

            // Combine trends: 70% weighted vulnerability score + 30% CVSS
            // This prioritizes vulnerability severity changes over CVSS score changes
            // Direction values: Increasing=+1, Flat=0, Decreasing=-1
            const dirToScore = (dir: string) => dir === "Increasing" ? 1 : dir === "Decreasing" ? -1 : 0;
            const cvssScore = dirToScore(cvssResult.trendDirection);
            const vulnScore = dirToScore(vulnTrendDirection);
            const combinedScore = (0.3 * cvssScore) + (0.7 * vulnScore);

            // Determine overall direction (threshold adjusted for 70/30 split)
            if (combinedScore > 0.35) {
              snykTrendDirection = "Increasing";  // Security worsening
            } else if (combinedScore < -0.35) {
              snykTrendDirection = "Decreasing";  // Security improving
            } else {
              snykTrendDirection = "Flat";
            }

            // Build analysis string
            snykTrendAnalysis = `CVSS: ${cvssResult.trendDirection}, Vulns: ${vulnTrendDirection}`;
            console.log(`📊 Snyk Overall Security Trend: ${snykTrendDirection} (score=${combinedScore.toFixed(2)}, ${snykTrendAnalysis})`);

            // Store trend in issueCountsRecord with _computed for later use in formatSecurityQualityGrade
            // Calculate numeric deltas over 8 weeks (slope is per week)
            const cvssSlope = cvssResult.regression?.slope || 0;
            const vulnSlope = vulnResult?.regression?.slope || 0;
            const cvssDelta = cvssSlope * 8;  // Delta over 8 weeks
            const vulnDelta = vulnSlope * 8;  // Delta over 8 weeks (weighted severity score)

            // Flatten severity counts from issueCount.total_count_dict to top level for transformProjectDataByTool
            issueCountsRecord[result.toolName] = {
              ...result.validatedData,
              // Flatten severity counts to top level (transformProjectDataByTool needs flat numeric fields)
              blocker: result.validatedData.issueCount?.total_count_dict?.blocker || 0,
              critical: result.validatedData.issueCount?.total_count_dict?.critical || 0,
              major: result.validatedData.issueCount?.total_count_dict?.major || 0,
              minor: result.validatedData.issueCount?.total_count_dict?.minor || 0,
              low: result.validatedData.issueCount?.total_count_dict?.low || 0,
              _computed: {
                trendDirection: snykTrendDirection,
                trendAnalysis: snykTrendAnalysis,
                cvssDirection: cvssResult.trendDirection,
                vulnCountDirection: vulnTrendDirection,
                cvssDelta: cvssDelta,
                countDelta: vulnDelta,  // This is now the weighted severity delta
              }
            };
            console.log(`🔍 Flattened Snyk severity counts to top level: blocker=${result.validatedData.issueCount?.total_count_dict?.blocker}, critical=${result.validatedData.issueCount?.total_count_dict?.critical}, major=${result.validatedData.issueCount?.total_count_dict?.major}`);
          } catch (error: unknown) {
            const errMsg = error instanceof Error ? error.message : String(error);
            console.warn(`⚠️ Could not calculate Snyk security trend: ${errMsg}`);
            // Still store the severity counts even if trend calculation fails (no _computed)
            issueCountsRecord[result.toolName] = {
              ...result.validatedData,
              // Flatten severity counts to top level (transformProjectDataByTool needs flat numeric fields)
              blocker: result.validatedData.issueCount?.total_count_dict?.blocker || 0,
              critical: result.validatedData.issueCount?.total_count_dict?.critical || 0,
              major: result.validatedData.issueCount?.total_count_dict?.major || 0,
              minor: result.validatedData.issueCount?.total_count_dict?.minor || 0,
              low: result.validatedData.issueCount?.total_count_dict?.low || 0,
            };
            console.log(`🔍 Flattened Snyk severity counts (trend failed): blocker=${result.validatedData.issueCount?.total_count_dict?.blocker}, critical=${result.validatedData.issueCount?.total_count_dict?.critical}, major=${result.validatedData.issueCount?.total_count_dict?.major}`);
          }
        } else {
          console.log(`⚠️ Insufficient Snyk weekly data for trend calculation (need >= 2 weeks)`);
          // Still store the severity counts even without trend data (no _computed)
          issueCountsRecord[result.toolName] = {
            ...result.validatedData,
            // Flatten severity counts to top level (transformProjectDataByTool needs flat numeric fields)
            blocker: result.validatedData.issueCount?.total_count_dict?.blocker || 0,
            critical: result.validatedData.issueCount?.total_count_dict?.critical || 0,
            major: result.validatedData.issueCount?.total_count_dict?.major || 0,
            minor: result.validatedData.issueCount?.total_count_dict?.minor || 0,
            low: result.validatedData.issueCount?.total_count_dict?.low || 0,
          };
          console.log(`🔍 Flattened Snyk severity counts (no trend): blocker=${result.validatedData.issueCount?.total_count_dict?.blocker}, critical=${result.validatedData.issueCount?.total_count_dict?.critical}, major=${result.validatedData.issueCount?.total_count_dict?.major}`);
        }
      } else if (
        result.toolName.includes("statuspage_get_outage_summary")
      ) {
        //console.log('SN: ',result.validatedData.statusNExplanation)
        if (result.validatedData.statusNExplanation) {
          serviceNowIncidentRating = result.validatedData.statusNExplanation[0]
            .status
            ? result.validatedData.statusNExplanation[0].status
            : "NA";
        } else {
          serviceNowIncidentRating = "NA";
        }
      } else if (
        result.toolName.includes("servicenow_get_cmdb_application_summary")
      ) {
        //console.log("ServiceNow CMDB Data: ");
        //console.log(result.validatedData.projectsData);

        if (result.validatedData.projectsData) {
          for (const [key, value] of Object.entries(
            result.validatedData.projectsData,
          )) {
            //console.log(`Application data:\n${JSON.stringify(value, null, 2)}`);
            if (typeof value === "object" && value !== null) {
              // Extract App Owner if not already set
              if (
                "App Owner" in value &&
                value["App Owner"] !== "" &&
                !serviceNowAppOwner
              ) {
                serviceNowAppOwner = value["App Owner"] as string;
              }

              // Extract Business Owner if not already set
              if (
                "Business Owner" in value &&
                value["Business Owner"] !== "" &&
                !serviceNowBusinessOwner
              ) {
                serviceNowBusinessOwner = value["Business Owner"] as string;
              }

              // Break only when both owners are found
              if (serviceNowAppOwner && serviceNowBusinessOwner) {
                break;
              }
            }
          }
        } else {
          serviceNowAppOwner = null;
          serviceNowBusinessOwner = null;
        }

        console.log(
          `-- Tool ${result.toolName} executed successfully for project ${projectName}`,
        );
      }
    }
  }

  // GRADING LOGIC
  console.log(
    `=> Security grade, sonarSecurityRating: ${sonarCodeRating} and snykRating: ${snykRating}`,
  );
  securityGrade = getWorstGrade([sonarCodeRating, snykRating]);

  console.log(
    `=> Code grade, sonarMaintainabilityRating: ${sonarMaintainabilityRating} and sonarUnitTestRating: ${sonarUnitTestRating} and sonarCodeRelaibilityRating: ${sonarCodeRelaibilityRating}`,
  );
  codequalityGrade = getWorstGrade([
    sonarMaintainabilityRating,
    sonarUnitTestRating,
    sonarCodeRelaibilityRating,
  ]);

  console.log(
    `=> Operational grade, serviceNowIncidentRating: ${serviceNowIncidentRating}`,
  );

  // Determine trend arrows
  // Performance: Use actual Datadog trend data (stored in issueCountsRecord from datadog tool)
  // Others: NO arrows - only Performance column shows trend arrows

  // Extract performance trend from Datadog data
  let performanceTrend = "→"; // Default to stable
  let performanceTrendDirection = "Flat"; // Store direction for executive summary
  // H3 FIX: Use dynamic key detection instead of hardcoded string
  const datadogKey = Object.keys(issueCountsRecord).find(k =>
    k.includes("datadog_query_datadog_natural_language")
  );
  const datadogData = datadogKey ? issueCountsRecord[datadogKey] : null;
  if (datadogData && datadogData._computed) {
    const trendDirection = datadogData._computed.trendDirection;
    performanceTrendDirection = trendDirection; // Store for later use
    // Map trend direction to arrows
    // Decreasing latency = improving (↗)
    // Increasing latency = degrading (↘)
    // Flat = stable (→)
    if (trendDirection === "Decreasing") {
      performanceTrend = "↗";
    } else if (trendDirection === "Increasing") {
      performanceTrend = "↘";
    } else {
      performanceTrend = "→";
    }
    console.log(`Performance trend for ${projectName}: ${trendDirection} → ${performanceTrend}`);
  }

  // Extract Snyk security trend data
  let securityTrendText = "";
  const snykDataKey = Object.keys(issueCountsRecord).find(k => k.includes("snyk_query_snyk_natural_language"));
  if (snykDataKey && issueCountsRecord[snykDataKey] && issueCountsRecord[snykDataKey]._computed) {
    const computed = issueCountsRecord[snykDataKey]._computed;
    const trendDirection = computed.trendDirection;

    if (trendDirection && trendDirection !== "Unknown" && trendDirection !== "Insufficient Data") {
      // Map overall trend direction to arrows
      // For security: Increasing = worsening (↑), Decreasing = improving (↓), Flat = →
      const trendArrow = trendDirection === "Decreasing" ? "↓" : trendDirection === "Increasing" ? "↑" : "→";

      // Only show the overall trend arrow in top table (detailed breakdown stays in Security Quality section)
      securityTrendText = ` ${trendArrow}`;
      console.log(`Security trend for ${projectName}: ${trendDirection} → ${securityTrendText}`);
    }
  }

  const summaryTable = {
    appName: projectName,
    owner: serviceNowAppOwner || serviceNowBusinessOwner || "NA",
    functionalGrade: functionalGrade === "NA" ? "NA" : statusToStatusColor(functionalGrade),
    performanceGrade: performanceGrade === "NA" ? "NA" : `${statusToStatusColor(performanceGrade)} ${performanceTrend}`,
    operationalGrade: serviceNowIncidentRating === "NA" ? "NA" : statusToStatusColor(serviceNowIncidentRating),
    codequalityGrade: codequalityGrade === "NA" ? "NA" : statusToStatusColor(codequalityGrade),
    securityGrade: securityGrade === "NA" ? "NA" : `${statusToStatusColor(securityGrade)}${securityTrendText}`,
  } as z.infer<typeof SummaryTableSchema>;

  return {
    summaryTableData: summaryTable,
    projectIssueCounts: issueCountsRecord,
  };
};

export const handleMergeForTools = (
  toolName: string,
  newToolResult: Record<string, any>,
  currentToolResult: Record<string, any> | null | undefined,
  projectName?: string,
) => {
  // Null safety: initialize currentToolResult if not provided
  if (!currentToolResult) {
    currentToolResult = {};
  }

  // Issue type tools - check with .includes() to handle both demo_ and non-demo_ prefixes
  // Note: SonarQube SQL Agent is handled separately for merging all 3 modes (issues, vulnerabilities, ratings)
  const isIssueTypeTool = (toolName: string) => {
    return toolName.includes("jira_jira_query_natural_language") ||
           toolName.includes("snyk_query_snyk_natural_language") ||
           toolName.includes("statuspage_get_outage_summary") ||
           toolName.includes("statuspage_get_incident_summary");
  };

  const sonarWMetrics: string[] = [
    "w_reliability_rating",
    "w_security_rating",
    "coverage",
    "w_maintainability_rating",
    "duplicated_lines_density",
  ];

  console.log(`Merging tool data for tool: ${toolName}`);

  if (isIssueTypeTool(toolName)) {
    console.log(`Merging issue type - Keys:`, Object.keys(newToolResult));

    // BUG FIX: Only merge severity fields, not metadata like _computed, project_data, etc.
    const validSeverities = ["blocker", "critical", "major", "high", "minor", "low", "info", "p1", "p2", "p3", "p4", "p5"];

    for (const [severity, count] of Object.entries(newToolResult)) {
      // Skip non-severity fields and only merge numeric values
      if (!validSeverities.includes(severity) || typeof count !== 'number') {
        continue;
      }

      currentToolResult[severity] = (currentToolResult[severity] || 0) + count;
    }

    // NEW: For Snyk, also store per-project data for trend display (similar to Datadog)
    if (toolName.includes("snyk_query_snyk_natural_language") && projectName) {
      if (!currentToolResult["project_data"]) {
        currentToolResult["project_data"] = {};
      }
      currentToolResult["project_data"][projectName] = newToolResult;
      console.log(`✅ Stored Snyk per-project data for "${projectName}"`);
    }
  } else if (
    toolName.includes("sonar_query_sonarqube_natural_language") ||
    toolName.includes("query_sonarqube_natural_language")
  ) {
    // SQL Agent returns combined data from all 3 modes: issues, vulnerabilities, ratings
    console.log(`Merging SonarQube SQL Agent data - Keys:`, Object.keys(newToolResult));

    const initialLineOfCode = currentToolResult["ncloc"] || 0;
    const newLineOfCode = newToolResult["ncloc"] || 0;

    // Fields to sum
    const sumFields = [
      "total_projects", "bugs", "code_smells", "ncloc", "vulnerabilities",
      "total_issues", "critical_issues", "high_issues", "medium_issues", "low_issues",
      "critical", "high", "medium", "low",  // Flattened severity
      "sqale_index", "lines_to_cover", "uncovered_lines", "duplicated_blocks", "duplicated_lines"
    ];

    // Fields to weighted average (by lines of code)
    const avgFields = [
      "w_reliability_rating", "w_security_rating", "w_maintainability_rating",
      "coverage", "coverage_avg", "duplicated_lines_density", "duplicated_lines_density_avg"
    ];

    for (const [key, value] of Object.entries(newToolResult)) {
      if (sumFields.includes(key)) {
        // Sum these fields
        currentToolResult[key] = (currentToolResult[key] || 0) + (value as number);
      } else if (avgFields.includes(key)) {
        // Weighted average by lines of code
        const totalLines = initialLineOfCode + newLineOfCode;
        if (totalLines > 0) {
          const sum_value =
            (currentToolResult[key] || 0) * initialLineOfCode +
            ((value as number) || 0) * newLineOfCode;
          currentToolResult[key] = sum_value / totalLines;
        } else {
          currentToolResult[key] = value || currentToolResult[key] || 0;
        }
      } else if (key.endsWith("_ratings") && typeof value === "object" && value !== null) {
        // Handle rating distribution objects (reliability_ratings, security_ratings, etc.)
        if (!currentToolResult[key]) currentToolResult[key] = {};
        for (const [grade, count] of Object.entries(value)) {
          currentToolResult[key][grade] = (currentToolResult[key][grade] || 0) + (count as number);
        }
      } else if (key.startsWith("worst_")) {
        // For worst_* fields (A-E grades), keep the worst one
        const gradeOrder: Record<string, number> = { 'E': 5, 'D': 4, 'C': 3, 'B': 2, 'A': 1, 'Unknown': 0 };
        const currentGrade = currentToolResult[key] as string || 'A';
        const newGrade = value as string || 'A';
        if ((gradeOrder[newGrade] || 0) > (gradeOrder[currentGrade] || 0)) {
          currentToolResult[key] = newGrade;
        } else if (!currentToolResult[key]) {
          currentToolResult[key] = newGrade;
        }
      } else if (typeof value === "object" && value !== null) {
        // Handle other nested objects
        if (!currentToolResult[key]) currentToolResult[key] = {};
        for (const [subKey, subValue] of Object.entries(value)) {
          if (typeof subValue === 'number') {
            currentToolResult[key][subKey] = (currentToolResult[key][subKey] || 0) + subValue;
          }
        }
      } else if (typeof value === "number") {
        // Default: sum numeric values
        currentToolResult[key] = (currentToolResult[key] || 0) + value;
      }
    }

    // Store per-project data for deep dive analysis
    if (projectName) {
      if (!currentToolResult["project_data"]) {
        currentToolResult["project_data"] = {};
      }
      currentToolResult["project_data"][projectName] = newToolResult;
      console.log(`✅ Stored SonarQube per-project data for "${projectName}"`);
    }
  } else if (toolName.includes("datadog_query_datadog_natural_language")) {
    console.log(`\n🔍 Merging Datadog data - Keys:`, Object.keys(newToolResult));

    // Store per-project performance+trend data (don't aggregate across projects)
    // This unified data will be used for BOTH performance calculations AND trend analysis
    if (!currentToolResult["project_data"]) {
      currentToolResult["project_data"] = {};
    }

    // Use projectName passed from reportsApi.ts
    // Store the entire result to be processed later in formatPerformanceGrade
    const projectKey = projectName || newToolResult.projectsData?.project_name || "Unknown";
    console.log(`🔍 DEBUG MERGE: Using project key: "${projectKey}" (passed=${!!projectName})`);

    if (projectKey) {
      currentToolResult["project_data"][projectKey] = newToolResult;

      // DEBUG: Verify we have the raw rows for trend analysis
      const rowCount = newToolResult.projectsData?.rows?.length || 0;
      const hasComputed = !!newToolResult._computed;
      console.log(`✅ Stored Datadog data for "${projectKey}": ${rowCount} rows, computed=${hasComputed}`);
    } else {
      console.warn(`⚠️ No project key found for Datadog merge`);
    }
  } else {
    console.log(`No merging logic defined for tool: ${toolName}`);
  }

  return currentToolResult;
};

const formatFunctionalGrade = (
  issueCount: Array<Record<string, Record<string, number>>>,
  projectsData: TransformedByTool,
): z.infer<typeof DeepDiveArrayAndStatusSchema> => {
  const responseArray: Array<z.infer<typeof DeepDiveSchema>> = [];
  let criticalDefectsCountPROD = 0;
  let majorDefectsCountPROD = 0;
  let criticalDefectsCountQA = 0;
  let majorDefectsCountQA = 0;
  let primaryKey_P_CoB = "critical";
  let primaryKey_Q_CoB = "critical";
  let primaryKey_P_MoH = "major";
  let primaryKey_Q_MoH = "major";
  let status = "green";

  for (const singleTool of issueCount) {
    for (const [tool, issues] of Object.entries(singleTool)) {
      if (tool.includes("jira_jira_query_natural_language") && tool.includes("Prod")) {
        for (const [severity, count] of Object.entries(issues)) {
          if (severity === "blocker" || severity === "critical") {
            if (severity === "blocker") {
              primaryKey_P_CoB = "blocker";
            } else {
              primaryKey_P_CoB = "critical";
            }
            criticalDefectsCountPROD += count;
          } else if (severity === "major") {
            majorDefectsCountPROD += count;
          }
        }
      }

      if (tool.includes("jira_jira_query_natural_language") && tool.includes("QA")) {
        for (const [severity, count] of Object.entries(issues)) {
          if (severity === "blocker" || severity === "critical") {
            if (severity === "blocker") {
              primaryKey_Q_CoB = "blocker";
            } else {
              primaryKey_Q_CoB = "critical";
            }
            criticalDefectsCountQA += count;
          } else if (severity === "major") {
            majorDefectsCountQA += count;
          }
        }
      }
    }
  }

  // Find actual tool name key in projectsData
  const findToolKey = (data: TransformedByTool, searchStr: string) => {
    return Object.keys(data).find(key => key.includes(searchStr)) || searchStr;
  };

  const prodJiraKey = findToolKey(projectsData, "jira_jira_query_natural_language-Prod");
  const qaJiraKey = findToolKey(projectsData, "jira_jira_query_natural_language-QA");

  const detailBestProdC = getBestPerformer(
    projectsData,
    prodJiraKey,
    primaryKey_P_CoB,
  );
  const detailBestProdM = getBestPerformer(
    projectsData,
    prodJiraKey,
    primaryKey_P_MoH,
  );

  const detailBestQAC = getBestPerformer(
    projectsData,
    qaJiraKey,
    primaryKey_Q_CoB,
  );
  const detailBestQAM = getBestPerformer(
    projectsData,
    qaJiraKey,
    primaryKey_Q_MoH,
  );

  if (criticalDefectsCountPROD === 0 && majorDefectsCountPROD === 0) {
    responseArray.push({
      metric: `Critical/Major Defect Leakage`,
      status: "0",
      details: "--",
    });
  } else {
    if (criticalDefectsCountPROD > 0) {
      const allProjectsFormatted = getAllPerformersFormatted(
        projectsData,
        prodJiraKey,
        primaryKey_P_CoB,
      );
      responseArray.push({
        metric: `Critical Defects Leakage`,
        status: criticalDefectsCountPROD.toString(),
        details: allProjectsFormatted,
      });
    }
    if (majorDefectsCountPROD > 0) {
      const allProjectsFormatted = getAllPerformersFormatted(
        projectsData,
        prodJiraKey,
        primaryKey_P_MoH,
      );
      responseArray.push({
        metric: `Major Defects Leakage`,
        status: majorDefectsCountPROD.toString(),
        details: allProjectsFormatted,
      });
    }
  }

  if (criticalDefectsCountQA === 0 && majorDefectsCountQA === 0) {
    responseArray.push({
      metric: `Critical/Major Bug Count`,
      status: "0",
      details: "--",
    });
  } else {
    if (criticalDefectsCountQA > 0) {
      const allProjectsFormatted = getAllPerformersFormatted(
        projectsData,
        qaJiraKey,
        primaryKey_Q_CoB,
      );
      responseArray.push({
        metric: `Critical Bug Count`,
        status: criticalDefectsCountQA.toString(),
        details: allProjectsFormatted,
      });
    }
    if (majorDefectsCountQA > 0) {
      const allProjectsFormatted = getAllPerformersFormatted(
        projectsData,
        qaJiraKey,
        primaryKey_Q_MoH,
      );
      responseArray.push({
        metric: `Major Bug Count`,
        status: majorDefectsCountQA.toString(),
        details: allProjectsFormatted,
      });
    }
  }

  /*responseArray.push({
      metric: `Automation Test Coverage`,
      status: "PH",
      details: "PH",
    });*/

  if (criticalDefectsCountQA > 0 || criticalDefectsCountPROD > 0) {
    status = "red";
  } else if (majorDefectsCountQA >= 3 || majorDefectsCountPROD >= 3) {
    status = "yellow";
  }

  return {
    status: statusToStatusColor(status),
    data: responseArray,
  };
};

/**
 * Calculate sprint averages from daily metrics
 * Sprint = 14 days (2 weeks)
 *
 * Expected input format from datadog_sql_agent (table format):
 * {
 *   format: "table",
 *   headers: ["Date", "Application Name", "Metric Type", "Avg Latency Ms", "Category"],
 *   rows: [
 *     {"Date": "2025-11-19", "Application Name": "service:cmdm-api", "Avg Latency Ms": "635.95", ...},
 *     ...
 *   ]
 * }
 */

const formatPerformanceGrade = (
  issueCount: Record<string, any>,
  projectsData: TransformedByTool,
  performanceAndTrendData?: Record<string, any>,  // Unified performance+trend data from single MCP call
): z.infer<typeof DeepDiveArrayAndStatusSchema> => {
  const responseArray: Array<z.infer<typeof DeepDiveSchema>> = [];
  let avgLatencyTime = issueCount["average_latency_ms"] ?? 0;
  avgLatencyTime = avgLatencyTime / 1000;
  let avgLoadTime = issueCount["average_load_ms"] ?? 0;
  avgLoadTime = avgLoadTime / 1000;  // FIX: Use avgLoadTime instead of avgLatencyTime
  let status = "green";

  const datadogKey = Object.keys(projectsData).find(key => key.includes("datadog_query_datadog_natural_language")) || "datadog_query_datadog_natural_language";

  const details = getWorstPerformer(
    projectsData,
    datadogKey,
    "average_latency_ms",
  );
  const detailsB = getBestPerformer(
    projectsData,
    datadogKey,
    "average_latency_ms",
  );

  const detailsLoad = getWorstPerformer(
    projectsData,
    datadogKey,
    "average_load_ms",
  );
  const detailsLoadB = getBestPerformer(
    projectsData,
    datadogKey,
    "average_load_ms",
  );

  // Calculate the total sum for each metric using the reduce function.
  const dataDict = projectsData[datadogKey] as Record<string, any>;

  // Defensive check: Handle missing Datadog performance data
  if (!dataDict || typeof dataDict !== 'object') {
    console.warn("⚠️ No Datadog performance data available, skipping performance calculations");
    console.warn("⚠️ dataDict:", dataDict);
    console.warn("⚠️ typeof dataDict:", typeof dataDict);
    responseArray.push({
      metric: "Performance Metrics",
      status: "Unknown",
      details: "No Datadog performance data available",
    });

    // Still process trend data if available from unified tool
    if (performanceAndTrendData && performanceAndTrendData.project_data) {
      // ... (trend processing code will still execute below)
    }

    console.log(`🔍 ===== END FORMAT PERFORMANCE GRADE (NO DATA) =====\n`);
    return {
      status: "Unknown",
      data: responseArray
    };
  }

  // Calculate LATEST sprint average using calculate_trend module
  let averageLatency = 0;
  let averageLoad = 0;
  let latestSprintAvg = 0;
  let trendDirection = "Unknown";
  let trendAnalysis = "No trend data available";
  const perProjectTrends: string[] = [];  // Collect per-project trend info for details column
  let trendDays = 60;  // Default, will be updated from actual data

  // If we have trend data, use calculate_trend module
  if (performanceAndTrendData && performanceAndTrendData.project_data) {
    const allProjectTrends = Object.entries(performanceAndTrendData.project_data);

    if (allProjectTrends.length > 0) {
      let totalLatestSprintAvg = 0;
      let totalLoadTime = 0;
      let projectCount = 0;
      let loadTimeCount = 0;

      for (const [projectName, projectTrendData] of allProjectTrends) {
        const toolData = projectTrendData as any;

        // Extract table data from tool response
        let tableData = null;
        if (toolData.projectsData) {
          tableData = toolData.projectsData; // Pass entire projectsData to calculateTrend
        }

        // Check for cached trend result in _computed first (from summaryTable)
        // This avoids duplicate calculateTrend() calls
        if (toolData._computed && toolData._computed.trendDirection) {
          console.log(`📦 Using cached trend for ${projectName}: ${toolData._computed.trendDirection}`);
          trendDirection = toolData._computed.trendDirection;
          trendAnalysis = toolData._computed.trendAnalysis || "";

          // Collect per-project trend for details column - skip projects with no data
          if (trendAnalysis !== "No latency data available") {
            const arrow = trendDirection === "Decreasing" ? "↓" : trendDirection === "Increasing" ? "↑" : "→";
            // Extract delta value - match both 's' and 'ms' suffixes (e.g., "-8.74s" or "+500ms")
            const deltaMatch = trendAnalysis.match(/\(([+-]?\d+\.?\d*(?:ms|s))/);
            const delta = deltaMatch ? deltaMatch[1] : "";
            // For flat trends or empty delta, don't show parentheses
            if (arrow === "→" || !delta) {
              perProjectTrends.push(`${projectName}: ${arrow}`);
            } else {
              perProjectTrends.push(`${projectName}: ${arrow} (${delta})`);
            }
            // Extract actual days from trend analysis (e.g., "50" from "over 50 days")
            const daysMatch = trendAnalysis.match(/over (\d+) days/);
            if (daysMatch && daysMatch[1]) {
              trendDays = parseInt(daysMatch[1], 10);
            }
          }

          // Use cached metrics - track latency and load separately (don't mix them)
          if (toolData._computed.average_latency_ms && toolData._computed.average_latency_ms > 0) {
            totalLatestSprintAvg += toolData._computed.average_latency_ms;
            projectCount++;
          }
          // Track load time separately - don't add to latency average
          if (toolData._computed.average_load_ms && toolData._computed.average_load_ms > 0) {
            totalLoadTime += toolData._computed.average_load_ms;
            loadTimeCount++;
            console.log(`📊 Load time for ${projectName}: ${toolData._computed.average_load_ms.toFixed(0)}ms`);
          }
        }
        // Fall back to calculateTrend if no cached data
        else if (tableData && (tableData.rows || tableData.data)) {
          try {
            const trendResult = calculateTrend(tableData);

            totalLatestSprintAvg += trendResult.currentAverage;
            projectCount++;

            // Store trend info for reporting
            trendDirection = trendResult.trendDirection;
            trendAnalysis = trendResult.trendAnalysis;

            // Collect per-project trend for details column - skip projects with no data
            if (trendAnalysis !== "No latency data available") {
              const arrow = trendDirection === "Decreasing" ? "↓" : trendDirection === "Increasing" ? "↑" : "→";
              // Extract delta value - match both 's' and 'ms' suffixes (e.g., "-8.74s" or "+500ms")
              const deltaMatch = trendAnalysis.match(/\(([+-]?\d+\.?\d*(?:ms|s))/);
              const delta = deltaMatch ? deltaMatch[1] : "";
              // For flat trends or empty delta, don't show parentheses
              if (arrow === "→" || !delta) {
                perProjectTrends.push(`${projectName}: ${arrow}`);
              } else {
                perProjectTrends.push(`${projectName}: ${arrow} (${delta})`);
              }
              // Extract actual days from trend analysis (e.g., "50" from "over 50 days")
              const daysMatch = trendAnalysis.match(/over (\d+) days/);
              if (daysMatch && daysMatch[1]) {
                trendDays = parseInt(daysMatch[1], 10);
              }
            }

            // Collect load time if available from trend result
            if (trendResult.average_load_ms !== undefined && trendResult.average_load_ms > 0) {
              totalLoadTime += trendResult.average_load_ms;
              loadTimeCount++;
              console.log(`🔍 LOAD TIME for ${projectName}: ${trendResult.average_load_ms.toFixed(0)}ms`);
            }

            console.log(`🔍 TREND RESULT for ${projectName}:`);
            console.log(`   Current Average: ${trendResult.currentAverage.toFixed(0)}ms`);
            console.log(`   Trend: ${trendResult.trendDirection}`);
            console.log(`   Analysis: ${trendResult.trendAnalysis}`);
          } catch (error: unknown) {
            const errMsg = error instanceof Error ? error.message : String(error);
            console.error(`❌ Error calculating trend for ${projectName}: ${errMsg}`);
          }
        }
      }

      if (projectCount > 0) {
        latestSprintAvg = totalLatestSprintAvg / projectCount;
        averageLatency = latestSprintAvg / 1000; // Convert to seconds (from calculate_trend module)
        console.log(`🔍 AGGREGATED: Avg latest sprint = ${latestSprintAvg.toFixed(0)}ms (${projectCount} projects)`);
      } else {
        console.log("⚠️ No trend data available from calculate_trend module");
      }

      // Use load time from calculate_trend module if available
      if (loadTimeCount > 0) {
        averageLoad = (totalLoadTime / loadTimeCount) / 1000; // Convert to seconds
        console.log(`🔍 AGGREGATED LOAD: Avg load time = ${(totalLoadTime / loadTimeCount).toFixed(0)}ms (${loadTimeCount} projects)`);
      }
    }
  }

  const latencyAllProjects = getAllPerformersFormatted(
    projectsData,
    datadogKey,
    "average_latency_ms",
  );

  responseArray.push({
    metric: `Avg. Latency (sec)`,
    status: averageLatency.toFixed(1),
    details: latencyAllProjects,
  });

  const loadAllProjects = getAllPerformersFormatted(
    projectsData,
    datadogKey,
    "average_load_ms",
  );

  responseArray.push({
    metric: `Avg. Load (sec)`,
    status: averageLoad.toFixed(1),
    details: loadAllProjects,
  });

  // Add trend row with per-project details
  // Status = overall trend direction, Details = per-project breakdown
  const perProjectDetails = perProjectTrends.length > 0
    ? perProjectTrends.join(", ")
    : trendAnalysis;

  responseArray.push({
    metric: `Latency Trend (${trendDays} days)`,
    status: trendDirection,
    details: perProjectDetails,
  });

  if (averageLatency >= 4) {
    status = "red";
  } else if (averageLatency >= 2.5) {
    status = "yellow";
  }

  return {
    status: statusToStatusColor(status),
    data: responseArray,
  };
};

const formatCodeQualityGrade = (
  issueCount: Record<string, any>,
  projectsData: TransformedByTool,
): z.infer<typeof DeepDiveArrayAndStatusSchema> => {
  const responseArray: Array<z.infer<typeof DeepDiveSchema>> = [];
  let status = "green";

  let securityRating = "PH";
  let reliabilityRating = "PH";
  let maintainabilityRating = "PH";
  let coverage = 0;

  //console.log("=> code Quality count: ", issueCount)

  const sonarMetricKey = Object.keys(projectsData).find(key =>
    key.includes("sonar_query_sonarqube_natural_language") || key.includes("query_sonarqube_natural_language")
  ) || "sonar_query_sonarqube_natural_language";

  for (const [severity, count] of Object.entries(issueCount)) {
    if (severity === "w_reliability_rating") {
      // FIX: Add bounds check to prevent undefined lookup
      const numValue = typeof count === 'number' ? count : parseFloat(String(count));
      const rounded = isNaN(numValue) ? 3 : Math.round(numValue);
      const validKey = Math.max(1, Math.min(5, rounded)) as keyof typeof SCORE_TO_RATINGS_DICT;
      reliabilityRating = SCORE_TO_RATINGS_DICT[validKey] ?? "Unknown";
      //JSON.stringify(count);
      const allProjectsFormatted = getAllPerformersFormatted(
        projectsData,
        sonarMetricKey,
        "w_reliability_rating",
      );
      responseArray.push({
        metric: `Wtd. Reliability Rating`,
        status: reliabilityRating,
        details: allProjectsFormatted,
      });
    } else if (severity === "w_security_rating") {
      // FIX: Add bounds check to prevent undefined lookup
      const numValue = typeof count === 'number' ? count : parseFloat(String(count));
      const rounded = isNaN(numValue) ? 3 : Math.round(numValue);
      const validKey = Math.max(1, Math.min(5, rounded)) as keyof typeof SCORE_TO_RATINGS_DICT;
      securityRating = SCORE_TO_RATINGS_DICT[validKey] ?? "Unknown";
      const allProjectsFormatted = getAllPerformersFormatted(
        projectsData,
        sonarMetricKey,
        "w_security_rating",
      );
      responseArray.push({
        metric: `Wtd. Security Rating`,
        status: securityRating,
        details: allProjectsFormatted,
      });
    } else if (severity === "w_maintainability_rating") {
      // FIX: Add bounds check to prevent undefined lookup
      const numValue = typeof count === 'number' ? count : parseFloat(String(count));
      const rounded = isNaN(numValue) ? 3 : Math.round(numValue);
      const validKey = Math.max(1, Math.min(5, rounded)) as keyof typeof SCORE_TO_RATINGS_DICT;
      maintainabilityRating = SCORE_TO_RATINGS_DICT[validKey] ?? "Unknown";
      const allProjectsFormatted = getAllPerformersFormatted(
        projectsData,
        sonarMetricKey,
        "w_maintainability_rating",
      );
      responseArray.push({
        metric: `Wtd. Maintainability Rating`,
        status: maintainabilityRating,
        details: allProjectsFormatted,
      });
    } else if (severity === "coverage") {
      coverage = count as number;
      const allProjectsFormatted = getAllPerformersFormatted(
        projectsData,
        sonarMetricKey,
        "coverage",
      );
      responseArray.push({
        metric: `Coverage %`,
        status: count.toFixed(2),
        details: allProjectsFormatted,
      });
    }
  }

  console.log("=> Current securityRating: ", securityRating);
  console.log("=> Current reliabilityRating: ", reliabilityRating);
  // FIX: Removed incorrect rating overwrite - these values should be used for status determination
  // securityRating = "--";
  // reliabilityRating = "--";

  if (
    securityRating.includes("E") ||
    reliabilityRating.includes("E") ||
    maintainabilityRating.includes("E")
  ) {
    status = "red";
  } else if (
    securityRating.includes("D") ||
    reliabilityRating.includes("D") ||
    maintainabilityRating.includes("D")
  ) {
    console.log("rating are D");
    status = "red";
  } else if (coverage < 50) {
    status = "red";
  } else if (
    securityRating.includes("C") ||
    (reliabilityRating.includes("C") && maintainabilityRating.includes("C"))
  ) {
    status = "yellow";
  } else if (
    securityRating.includes("B") ||
    (reliabilityRating.includes("B") && maintainabilityRating.includes("B"))
  ) {
    status = "yellow";
  } else if (coverage < 80) {
    status = "yellow";
  }

  return {
    status: statusToStatusColor(status),
    data: responseArray,
  };
};

const formatSecurityQualityGrade = (
  issueCount: Array<Record<string, Record<string, any>>>,
  projectsData: TransformedByTool,
): z.infer<typeof DeepDiveArrayAndStatusSchema> => {
  const responseArray: Array<z.infer<typeof DeepDiveSchema>> = [];
  let status = "green";

  // FIX: Use separate counters for Sonar vs Snyk to avoid cumulative bug
  let sonarCriticalCount = 0;
  let sonarMajorCount = 0;
  let snykCriticalCount = 0;
  let snykMajorCount = 0;

  let primary_CoB = "blocker";
  let primary_MoH = "high";

  const sonarVulnKey = Object.keys(projectsData).find(key =>
    key.includes("sonar_query_sonarqube_natural_language") || key.includes("query_sonarqube_natural_language")
  ) || "sonar_query_sonarqube_natural_language";
  const snykKey = Object.keys(projectsData).find(key => key.includes("snyk_query_snyk_natural_language")) || "snyk_query_snyk_natural_language";

  // FIX C1: Track which primary keys to use for getAllPerformersFormatted
  // SQL Agent uses: critical_issues, high_issues, medium_issues, low_issues (or flattened critical, high, medium, low)
  let sonarPrimaryCoB = "critical";  // SQL Agent uses "critical" (from critical_issues)
  let sonarPrimaryMoH = "high";      // SQL Agent uses "high" (from high_issues)
  let snykPrimaryCoB = "blocker";
  let snykPrimaryMoH = "major";

  for (const singleTool of issueCount) {
    for (const [tool, issues] of Object.entries(singleTool)) {
      if (tool.includes("sonar_query_sonarqube_natural_language") || tool.includes("query_sonarqube_natural_language")) {
        // SQL Agent returns vulnerability severity as: critical_issues, high_issues, medium_issues, low_issues
        // Also flattened as: critical, high, medium, low
        const validSeverities = ["critical", "high", "medium", "low", "critical_issues", "high_issues", "medium_issues", "low_issues"];

        // Null safety check
        if (!issues || typeof issues !== 'object') {
          console.warn(`[formatSecurityQualityGrade] Invalid issues object for SonarQube SQL Agent`);
          continue;
        }

        for (const [severity, count] of Object.entries(issues)) {
          // Skip non-severity fields
          if (!validSeverities.includes(severity)) {
            continue;
          }

          // BUG FIX: Explicitly convert to number (handles string counts from some sources)
          const numericCount = Number(count) || 0;

          if (severity === "critical" || severity === "critical_issues") {
            sonarPrimaryCoB = "critical";
            sonarCriticalCount += numericCount;
          } else if (severity === "high" || severity === "high_issues") {
            sonarPrimaryMoH = "high";
            sonarMajorCount += numericCount;
          }
        }
      }

      if (tool.includes("snyk_query_snyk_natural_language")) {
        // BUG FIX: Only iterate over severity fields, not all fields (excludes _computed, project_data, etc.)
        const validSeverities = ["blocker", "critical", "major", "high", "minor", "low"];

        // Null safety check
        if (!issues || typeof issues !== 'object') {
          console.warn(`[formatSecurityQualityGrade] Invalid issues object for Snyk tool`);
          continue;
        }

        for (const [severity, count] of Object.entries(issues)) {
          // Skip non-severity fields like _computed, project_data, status, etc.
          if (!validSeverities.includes(severity)) {
            continue;
          }

          // BUG FIX: Explicitly convert to number (handles string counts from some sources)
          const numericCount = Number(count) || 0;

          if (severity === "blocker" || severity === "critical") {
            if (severity === "critical") {
              snykPrimaryCoB = "critical";
            } else {
              snykPrimaryCoB = "blocker";
            }
            snykCriticalCount += numericCount;
          } else if (severity === "major" || severity === "high") {
            if (severity === "major") {
              snykPrimaryMoH = "major";
            } else {
              snykPrimaryMoH = "high";
            }
            snykMajorCount += numericCount;
          }
        }
      }
    }
  }

  // FIX C1: Push entries AFTER loops complete (not inside loops)
  if (sonarCriticalCount > 0) {
    const allProjectsFormatted = getAllPerformersFormatted(
      projectsData,
      sonarVulnKey,
      sonarPrimaryCoB,
    );
    responseArray.push({
      metric: `Sonar Critical Defects Count`,
      status: sonarCriticalCount.toString(),
      details: allProjectsFormatted,
    });
  }

  if (sonarMajorCount > 0) {
    const allProjectsFormatted = getAllPerformersFormatted(
      projectsData,
      sonarVulnKey,
      sonarPrimaryMoH,
    );
    responseArray.push({
      metric: `Sonar Major Defects Count`,
      status: sonarMajorCount.toString(),
      details: allProjectsFormatted,
    });
  }

  if (snykCriticalCount > 0) {
    const allProjectsFormatted = getAllPerformersFormatted(
      projectsData,
      snykKey,
      snykPrimaryCoB,
    );
    responseArray.push({
      metric: `Snyk Critical Defects Count`,
      status: snykCriticalCount.toString(),
      details: allProjectsFormatted,
    });
  }

  if (snykMajorCount > 0) {
    const allProjectsFormatted = getAllPerformersFormatted(
      projectsData,
      snykKey,
      snykPrimaryMoH,
    );
    responseArray.push({
      metric: `Snyk Major Defects Count`,
      status: snykMajorCount.toString(),
      details: allProjectsFormatted,
    });
  }

  // Calculate totals for status determination
  const totalCriticalCount = sonarCriticalCount + snykCriticalCount;
  const totalMajorCount = sonarMajorCount + snykMajorCount;

  if (totalCriticalCount === 0 && totalMajorCount === 0) {
    responseArray.push({
      metric: `Critical or Major Defects`,
      status: "0",
      details: "--",
    });
  }

  if (totalCriticalCount > 0) {
    status = "red";
  } else if (totalMajorCount > 0) {
    status = "yellow";
  }

  // Add per-project CVSS trend row (similar to latency trend in Performance)
  // Find the Snyk data in the issueCount array that contains project_data
  const snykToolData = issueCount.find(item =>
    Object.keys(item).some(k => k.includes("snyk_query_snyk_natural_language"))
  );
  if (snykToolData) {
    const snykDataKey = Object.keys(snykToolData).find(k => k.includes("snyk_query_snyk_natural_language"));
    const snykData = snykDataKey ? snykToolData[snykDataKey] : null;

    if (snykData && snykData.project_data) {
      // BUG FIX #1: Calculate trend deltas FIRST before displaying
      // This was missing - deltas were always 0 so trends never displayed
      for (const [projName, projData] of Object.entries(snykData.project_data)) {
        const data = projData as any;

        // Get weekly trend data for this project
        const weeklyData = data.weekly_trend;
        if (!weeklyData || !Array.isArray(weeklyData) || weeklyData.length < 2) {
          console.log(`[Snyk Trend Calc] No trend data for ${projName}`);
          continue;
        }

        try {
          // Calculate CVSS trend (use avg_cvss column)
          const cvssResult = calculateTrend(
            { rows: weeklyData },
            {
              metricType: 'cvss',
              metricColumnName: 'avg_cvss',
              dateColumnName: 'date'
            }
          );

          // Calculate vulnerability count trend (use total_count column)
          const countResult = calculateTrend(
            { rows: weeklyData },
            {
              metricType: 'latency',  // Use latency type for count (numeric metric)
              metricColumnName: 'total_count',
              dateColumnName: 'date'
            }
          );

          // Initialize _computed if not exists
          if (!data._computed) {
            data._computed = {};
          }

          // Store deltas (slope × time period for total change)
          const numPeriods = weeklyData.length - 1;
          data._computed.cvssDelta = (cvssResult.regression?.slope || 0) * numPeriods;
          data._computed.countDelta = (countResult.regression?.slope || 0) * numPeriods;
          data._computed.trendDirection = cvssResult.trendDirection;

          console.log(`[Snyk Trend Calc] ${projName}: CVSS Δ=${data._computed.cvssDelta.toFixed(2)}, Count Δ=${data._computed.countDelta.toFixed(1)}, Direction=${data._computed.trendDirection}`);

        } catch (error) {
          console.warn(`[Snyk Trend Calc] Failed to calculate trend for ${projName}:`, error);
          if (!data._computed) data._computed = {};
          data._computed.trendDirection = "Error";
        }
      }

      // NOW display the trends (using the calculated deltas)
      const perProjectTrends: string[] = [];
      let validTrendCount = 0;

      for (const [projName, projData] of Object.entries(snykData.project_data)) {
        const data = projData as any;
        const dir = data._computed?.trendDirection;

        // Skip projects with no trend data or "Unknown" trend
        // FIX #6: Add logging for debugging when trends are missing
        if (!dir || dir === "Unknown" || dir === "Insufficient Data") {
          console.log(`[Snyk Trend Display] Skipping ${projName}: trend=${dir || 'undefined'}, hasComputed=${!!data._computed}`);
          continue;
        }

        // Get numeric deltas
        const cvssDelta = data._computed?.cvssDelta || 0;
        const countDelta = data._computed?.countDelta || 0;

        // FIX #5: Display threshold - filters what gets shown in reports
        // Note: This is intentionally set to 0.01 to show all non-trivial changes
        // Alternative: Use 0.1 for CVSS and 1.0 for vulns to match calculation thresholds
        // Current setting (0.01) shows more detail; higher values filter more aggressively
        const CVSS_DISPLAY_THRESHOLD = 0.01;   // Show if CVSS changed by > 0.01
        const VULN_COUNT_DISPLAY_THRESHOLD = 0.01;  // Show if vuln count changed by > 0.01

        // Build trend components - only show metrics with actual changes
        const trendParts: string[] = [];

        // CVSS: Show arrow + absolute value if changed, omit if flat
        if (Math.abs(cvssDelta) > CVSS_DISPLAY_THRESHOLD) {
          const cvssArrow = cvssDelta > 0 ? "↑" : "↓";
          const cvssValue = Math.abs(cvssDelta).toFixed(1);
          trendParts.push(`CVSS ${cvssArrow}${cvssValue}`);
        }

        // Vulns: Show arrow + absolute value if changed, omit if flat
        if (Math.abs(countDelta) > VULN_COUNT_DISPLAY_THRESHOLD) {
          const vulnArrow = countDelta > 0 ? "↑" : "↓";
          const vulnValue = Math.abs(countDelta).toFixed(1);
          trendParts.push(`Vulns ${vulnArrow}${vulnValue}`);
        }

        // Only show project if at least one metric changed
        if (trendParts.length > 0) {
          // Format: ProjectName: {CVSS ↑0.4, Vulns ↓2.8} or {Vulns ↓2.8} or {CVSS ↑0.4}
          const trendText = `<strong>${projName}</strong>: {${trendParts.join(", ")}}`;
          perProjectTrends.push(trendText);
        }

        validTrendCount++;
      }

      // Only show Trend row if at least one project has valid trend data
      // Note: No overall trend status - just show per-project trends
      if (validTrendCount > 0) {
        responseArray.push({
          metric: `Trend`,
          status: "--",
          details: perProjectTrends.join(", "),
        });
      }
    }
  }

  return {
    status: statusToStatusColor(status),
    data: responseArray,
  };
};

const formatOperationalGrade = (
  issueCount: Array<Record<string, Record<string, any>>>,
  projectsData: TransformedByTool,
): z.infer<typeof DeepDiveArrayAndStatusSchema> => {
  const responseArray: Array<z.infer<typeof DeepDiveSchema>> = [];
  let criticalDefectsCount = 0;
  let majorDefectsCount = 0;
  let emergencyChangeRequestCount = 0;
  let status = "green";

  let detailIncidentCount: Record<string, number> = {};
  let totalOutageTime = 0;

  const statuspageKey = Object.keys(projectsData).find(key => key.includes("statuspage_get_outage_summary")) || "statuspage_get_outage_summary";

  const incidentCount =
    projectsData[statuspageKey];
  console.log("Data: ", issueCount);

  for (const singleTool of issueCount) {
    for (const [tool, issues] of Object.entries(singleTool)) {
      if (tool.includes("statuspage_get_outage_summary")) {
        detailIncidentCount = {
          ...issues,
        };
        totalOutageTime = (detailIncidentCount[
          "TotalDurationAllAssets_Hours"
        ] as number) || 0;
        delete detailIncidentCount["TotalDurationAllAssets_Hours"];
        delete detailIncidentCount["TotalProjects"];

        //delete detailIncidentCount['TotalDurationAllAssets_Hours']
        console.log("Detailed count: ", detailIncidentCount);
        for (const [severity, count] of Object.entries(issues)) {
          if (severity === "p1") {
            criticalDefectsCount += count as number;
          } else if (severity === "p2" || severity === "p3") {
            majorDefectsCount += count as number;
          }
        }
      }

      if (
        tool.includes("servicenow_get_emergency_change_summary_by_application")
      ) {
        for (const [severity, count] of Object.entries(issues)) {
          emergencyChangeRequestCount += count as number;
        }
      }
    }
  }

  if (criticalDefectsCount === 0 && majorDefectsCount === 0) {
    responseArray.push({
      metric: `P1 and P2/P3 Incidents`,
      status: JSON.stringify(detailIncidentCount).toUpperCase(),
      details: "Outage Time (Hrs): " + totalOutageTime.toFixed(2),
    });
  } else {
    if (criticalDefectsCount > 0) {
      responseArray.push({
        metric: `P1 Incident Count`,
        status: JSON.stringify(detailIncidentCount).toUpperCase(),
        details: "Outage Time (Hrs): " + totalOutageTime.toFixed(2),
      });
    }

    if (majorDefectsCount > 0) {
      responseArray.push({
        metric: `P2/P3 Incident Count`,
        status: JSON.stringify(detailIncidentCount).toUpperCase(),
        details: "Outage Time (Hrs): " + totalOutageTime.toFixed(2),
      });
    }
  }

  if (emergencyChangeRequestCount > 0) {
    responseArray.push({
      metric: `Emergency Change Request Count`,
      status: emergencyChangeRequestCount.toString(),
      details: "--",
    });
  } else {
    responseArray.push({
      metric: `Emergency Change Request Count`,
      status: "0",
      details: "--",
    });
  }

  if (criticalDefectsCount > 0) {
    status = "red";
  } else if (emergencyChangeRequestCount > 2) {
    status = "red";
  } else if (majorDefectsCount > 0) {
    status = "yellow";
  } else if (emergencyChangeRequestCount > 0) {
    status = "yellow";
  }

  return {
    status: statusToStatusColor(status),
    data: responseArray,
  };
};

/**
 * Converts an array of objects into an HTML table string.
 * The table headers are dynamically generated from the keys of the first object.
 * @param data The array of objects to convert.
 * @returns An HTML string representing the table.
 */
function arrayToHtmlTable(data: Array<Record<string, any>>): string {
  // Return an empty string if the array is empty to avoid errors.
  if (!data || data.length === 0) {
    return "";
  }

  // 2. Get the headers from the keys of the first object in the array.
  const headers = Object.keys(data[0] ?? {});
  const headerMapping = {
    appName: "Application Name",
    owner: "Owner",
    overallGrade: "Overall Grade",
    functionalGrade: "Functional",
    performanceGrade: "Performance",
    operationalGrade: "Operational",
    codequalityGrade: "Code Quality",
    securityGrade: "Security",
    last90DayTrend: "90-Day Trend",
    metric: "Metric",
    status: "Current Status",
    trend: "Q3 Trend",
    details: "Details",
  };
  const mappedHeaders = headers.map(
    (header: string) =>
      headerMapping[header as keyof typeof headerMapping] ?? header,
  );

  // 3. Create the table header row (<thead>).
  const headerRow = `<thead><tr>${mappedHeaders.map((header) => `<th>${header}</th>`).join("")}</tr></thead>`;

  // 4. Create the table body rows (<tbody>).
  // BUG FIX #2: Use escapeHtml to prevent XSS from user/database data
  // Exception: Allow HTML in "details" column for bold project names in security trends
  const bodyRows = data
    .map((row) => {
      // Map over the headers to ensure the cell order matches the header order.
      const cells = headers.map((header) => {
        const value = String(row[header] ?? '');
        // Allow HTML in "details" column (contains safe, generated HTML like <strong> tags)
        if (header === 'details') {
          return `<td>${value}</td>`;
        }
        return `<td>${escapeHtml(value)}</td>`;
      }).join("");
      return `<tr>${cells}</tr>`;
    })
    .join("");

  const tableBody = `<tbody>${bodyRows}</tbody>`;

  // 5. Assemble the full table and return it.
  return `<table border="1">${headerRow}${tableBody}</table>`;
}

export const formatReport = async (
  summaryTableArray: Array<z.infer<typeof SummaryTableSchema>>,
  totalIssueCountsRecord: Record<string, Record<string, any>>,
  issueCountByProject: TransformedByTool,
  teamName: string,
  performanceAndTrendData?: Record<string, any>,  // Unified performance+trend data from single MCP call
): Promise<string> => {
  // Find actual keys in totalIssueCountsRecord
  const findRecordKey = (record: Record<string, any>, searchStr: string) => {
    return Object.keys(record).find(key => key.includes(searchStr)) || searchStr;
  };

  const prodJiraRecordKey = findRecordKey(totalIssueCountsRecord, "jira_jira_query_natural_language-Prod");
  const qaJiraRecordKey = findRecordKey(totalIssueCountsRecord, "jira_jira_query_natural_language-QA");
  const statuspageRecordKey = findRecordKey(totalIssueCountsRecord, "statuspage_get_outage_summary");
  const servicenowEmergencyRecordKey = findRecordKey(totalIssueCountsRecord, "servicenow_get_emergency_change_summary_by_application");
  // SonarQube SQL Agent: Single tool for all code quality data (issues, vulnerabilities, ratings)
  const sonarSqlAgentKey = findRecordKey(totalIssueCountsRecord, "sonar_query_sonarqube_natural_language") ||
                           findRecordKey(totalIssueCountsRecord, "query_sonarqube_natural_language");
  const snykRecordKey = findRecordKey(totalIssueCountsRecord, "snyk_query_snyk_natural_language");

  // BUG FIX #8: Use dynamic keys consistently instead of hardcoded prefixes
  const functionalDeepDive = formatFunctionalGrade(
    [
      {
        [prodJiraRecordKey]: totalIssueCountsRecord[prodJiraRecordKey] ?? {},
      },
      {
        [qaJiraRecordKey]: totalIssueCountsRecord[qaJiraRecordKey] ?? {},
      },
    ],
    issueCountByProject,
  );
  const performanceDeepDive = formatPerformanceGrade(
    totalIssueCountsRecord["datadog_query_datadog_natural_language"] ?? {},
    issueCountByProject,
    performanceAndTrendData,  // Pass unified performance+trend data to formatPerformanceGrade
  );
  const operationalDeepDive = formatOperationalGrade(
    [
      {
        demo_statuspage_get_outage_summary:
          totalIssueCountsRecord[statuspageRecordKey] ?? {},
      },
      {
        demo_servicenow_get_emergency_change_summary_by_application:
          totalIssueCountsRecord[servicenowEmergencyRecordKey] ?? {},
      },
    ],
    issueCountByProject,
  );
  const codeQualityDeepDive = formatCodeQualityGrade(
    totalIssueCountsRecord[sonarSqlAgentKey] ?? {},
    issueCountByProject,
  );
  const securityDeepDive = formatSecurityQualityGrade(
    [
      {
        // SonarQube SQL Agent contains vulnerability severity data (critical_issues, high_issues, etc.)
        [sonarSqlAgentKey]: totalIssueCountsRecord[sonarSqlAgentKey] ?? {},
      },
      {
        [snykRecordKey]: totalIssueCountsRecord[snykRecordKey] ?? {},
      },
    ],
    issueCountByProject,
  );

  // Extract trend information from performance data for executive summary
  // Trend Highlights will be generated by LLM using granularTrendData (not programmatically)
  let trendDirection = "Flat";
  let trendAnalysis = "";
  let granularTrendData: string[] = []; // Weekly/Sprint averages per service for LLM context

  if (performanceAndTrendData && performanceAndTrendData.project_data) {
    const projectTrends = Object.entries(performanceAndTrendData.project_data);

    for (const [projectName, projectData] of projectTrends) {
      const toolData = projectData as any;

      // Use cached sprints from _computed if available (avoids recalculating)
      if (toolData._computed && toolData._computed.sprints && toolData._computed.sprints.length > 0) {
        console.log(`📦 Using cached sprints for ${projectName}: ${toolData._computed.sprints.length} sprints`);
        const sprints = toolData._computed.sprints;
        const sprintDays = toolData._computed.sprintDays || 14;
        const sprintLabel = sprintDays === 7 ? "Week" : "Sprint";

        const sprintDetails = sprints.map((sprint: any) =>
          `${sprintLabel} ${sprint.sprint_num} (${sprint.start_date} to ${sprint.end_date}): ${(sprint.average_latency_ms / 1000).toFixed(2)}s`
        ).join(", ");

        granularTrendData.push(`${projectName}: ${sprintDetails}`);

        // Use cached trend direction
        const dir = toolData._computed.trendDirection;
        const analysis = toolData._computed.trendAnalysis || "";
        if (dir && dir !== "Flat" && dir !== "Insufficient Data") {
          trendDirection = dir;
          trendAnalysis = analysis;
        }
      }
      // Fallback: Calculate trend if no cached sprints (shouldn't happen normally)
      else if (toolData.projectsData) {
        try {
          console.log(`⚠️ No cached sprints for ${projectName}, recalculating...`);
          const trendResult = calculateTrend(toolData.projectsData);

          if (trendResult.sprints && trendResult.sprints.length > 0) {
            const sprintLabel = trendResult.sprintDays === 7 ? "Week" : "Sprint";
            const sprintDetails = trendResult.sprints.map((sprint: any) =>
              `${sprintLabel} ${sprint.sprint_num} (${sprint.start_date} to ${sprint.end_date}): ${(sprint.average_latency_ms / 1000).toFixed(2)}s`
            ).join(", ");

            granularTrendData.push(`${projectName}: ${sprintDetails}`);

            if (trendResult.trendDirection !== "Flat" && trendResult.trendDirection !== "Insufficient Data") {
              trendDirection = trendResult.trendDirection;
              trendAnalysis = trendResult.trendAnalysis;
            }
          }
        } catch (error: unknown) {
          const errMsg = error instanceof Error ? error.message : String(error);
          console.warn(`⚠️ Could not extract sprint data for ${projectName}: ${errMsg}`);
        }
      }
    }
  }

  // Build granular trend context for LLM (weekly averages per service)
  const granularTrendContext = granularTrendData.length > 0
    ? `\n  **Granular Performance Trend Data (Weekly/Sprint Averages by Service):**\n  ${granularTrendData.join("\n  ")}\n`
    : "";

  // Build trend summary for LLM
  const trendSummaryContext = trendDirection !== "Flat"
    ? `\n  **Overall Trend Summary:** Performance is ${trendDirection === "Decreasing" ? "IMPROVING (latency decreasing)" : "DEGRADING (latency increasing)"}. ${trendAnalysis}\n`
    : "";

  // Determine if we have trend data to include in the prompt
  const hasTrendData = granularTrendData.length > 0 && trendDirection !== "Flat";

  const systemPrompt = `
  Create an executive summary analyzing the provided dataset. Focus on clear, actionable insights without simply quoting raw data.
${granularTrendContext}${trendSummaryContext}
  **Instructions:**
  - Provide an overall assessment first, then key focus areas
  - Use a straightforward grading scale (A-F or numerical 1-10)
  - Highlight business implications, not just technical metrics
  - Keep it concise - each point should be 1-2 sentences
  - Use plain text only - no markdown, headers, bold, or special formatting
  - Base analysis strictly on the provided data - no speculation
  - Do NOT use arrows (↗, ↘, ↑, ↓) or emojis - use natural language only
  - IMPORTANT: End each numbered point with <br><br> for HTML line breaks

  **Required Structure:**

  1. Overall Health: [Grade] [Brief assessment] <br><br>
  2. Key Focus: [Primary concern with business impact] <br><br>
  3. Additional Highlights: [Other critical observations] <br><br>${hasTrendData ? `
  4. Trend Highlights: [Natural language summary of improving vs degrading services] <br><br>` : ""}

  **Example 1:**
  1. Overall Health: B+ Strong operational stability with minor gaps in monitoring coverage. <br><br>
  2. Key Focus: Performance data missing for 3 services limits visibility into user experience. <br><br>
  3. Additional Highlights: All projects maintain A ratings for code quality and zero critical security issues. <br><br>${hasTrendData ? `
  4. Trend Highlights: Latency improving in CMDM and SFDC, while Core Services shows slight degradation. <br><br>` : ""}

  **Example 2:**
  1. Overall Health: C The portfolio has elevated risk due to open vulnerabilities and latency issues. <br><br>
  2. Key Focus: 12 critical Snyk vulnerabilities in payment services require immediate remediation. <br><br>
  3. Additional Highlights: Code coverage improved to 78% but P95 latency exceeds 4 seconds on checkout flow. <br><br>${hasTrendData ? `
  4. Trend Highlights: ASO latency reduced by 40% over the past 8 weeks, while Stored Value needs optimization. <br><br>` : ""}

  **Now analyze this dataset:**
  `;

  // BUG FIX #10: Wrap LLM call in try-catch to handle failures gracefully
  let executiveSummary: string;
  try {
    const resp = await AgentQnA.generate([
      {
        role: "system",
        content: systemPrompt,
      },
      {
        role: "user",
        content: `${JSON.stringify(totalIssueCountsRecord, null, 2)} `,
      },
    ]);
    executiveSummary = sanitizeLLMOutput(resp.text);
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    console.error(`[formatReport] LLM generation failed: ${errMsg}`);
    executiveSummary = "Executive summary generation temporarily unavailable. Please refer to the detailed metrics below.";
  }

  const finalReport = `
  <!DOCTYPE html>
  <html lang="en">
  <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>HTML Page</title>
      <style>
        table {
          border-collapse: collapse; /* This merges the cell borders */
          width: 100%;
          table-layout: fixed;
          word-wrap: break-word; 
        }
        
        th, td {
          border: 2px solid black; /* Apply a single border to cells and headers */
          padding: 8px;
          text-align: left;
        }
        
        th {
          background-color: #f2f2f2;
        }

        /* Setting font sizes for headings and paragraphs */
        h1 {
            font-size: 28px; /* Example font size for h1 */
        }

        h2 {
            font-size: 22px; /* Example font size for h2 */
        }

        h3 {
            font-size: 18px; /* Example font size for h3 */
        }

        p {
            font-size: 15px; /* Example font size for paragraphs */
        }
        
        /* Aligning text to the left in table columns (already present, but confirmed here) */
        th, td {
            text-align: left;
        }

        /* Making the first column of the table bold */
        table td:first-child {
            font-weight: bold;
        }
    </style>
  </head>
  <body>
      <h1>Application ${teamName} Quality Posture: Q${getQuarter(new Date())} ${getDateString(new Date()).split("-")[0]}</h1>
      <p>Report Generated: ${getDateString(new Date())}</p>
      <hr>
      <h2>Executive Summary</h2>
      <p>${executiveSummary}</p>

      <h2>1 Enterprise Application Portfolio Overview</h2>
      <p>This table provides a high-level grade for each application based on an aggregate of all quality metrics.</p>
      ${arrayToHtmlTable(summaryTableArray)}

      <hr class="solid">
      
      <h2>2 Deep Dive: Quality Pillars & Trends</h2>
      <h3>A Functional Quality ${functionalDeepDive.status}</h3>
      <p><em>Focus: The correctness and reliability of application features.</em></p>
      ${arrayToHtmlTable(functionalDeepDive.data)}

      <hr class="solid">

      <h3>B Performance Quality ${performanceDeepDive.status}</h3>
      <p><em>Focus: The speed, scalability, and responsiveness of applications.</em></p>
      ${arrayToHtmlTable(performanceDeepDive.data)}

      <hr class="solid">

      <h3>C Operational Quality ${operationalDeepDive.status}</h3>
      <p><em>Focus: The stability and maintainability of applications in production.</em></p>
      ${arrayToHtmlTable(operationalDeepDive.data)}

      <hr class="solid">

      <h3>D Code Quality ${codeQualityDeepDive.status}</h3>
      <p><em>Focus: The security, maintainability, and health of the underlying codebase.</em></p>
      ${arrayToHtmlTable(codeQualityDeepDive.data)}

      <hr class="solid">

      <h3>E Security Quality ${securityDeepDive.status}</h3>
      <p><em>Focus: The security, maintainability, and health of the underlying codebase.</em></p>
      ${arrayToHtmlTable(securityDeepDive.data)}

      <hr class="solid">

      <h2>3 AI Agent Insights & Recommendations</h2>
      <p>&lt; -- Placeholder for executive summary -- &gt;</p>

  </body>
  </html>
  `;

  return finalReport;
};
