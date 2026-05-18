// ====================================================================
//  PART 1 — IMPORTS + HELPERS + CMDB → UI CARD MAPPER
// ====================================================================

import { Hono } from "hono";
import { z } from "zod/v4";
import { validator as zValidator, resolver, describeRoute } from "hono-openapi";
import { mastraMCPClient } from "../setup";
import { withTimeoutLegacy, TimeoutError } from "../utils/timeoutWrapper";
import { validateProjectName, validateCardName } from "../utils/validation";
import { allSettledWithConcurrency } from "../utils/concurrency";
import { requireAuth } from "./middleware/auth";
import { extractJWTUser } from "./middleware/jwtAuth";
// H6 FIX: Removed dead import `isMetricCategoryAllowed` (never used in this file)
import { enforceOPA } from "./middleware/opaAuthz";
import { resolvePermissions, checkPermission } from "./middleware/permissionGate";
import { createRequestLogger } from "./middleware/requestLogger";
import {
  extractIntentWithLLM,
  applyFuzzyMatching,
} from "./helpers/intentExtraction";
import { getMsgHist } from "./handler";
import { getWorstGrade } from "../helpers";

// Direct DB client for Datadog (consistent data, no MCP/LLM)
import { DatadogPerformanceClient } from "../databases/DatadogPerformanceClient";
import { JiraDataDirectClient } from "../databases/JiraDataDirectClient";
import { ServiceNowDirectClient } from "../databases/ServiceNowDirectClient";
import { PERF_THRESHOLDS } from "../constants/thresholds";
import type { Sprint } from "./calculate_trend";
import { calculateSprintAveragesWithFallback, detectTrendDirection } from "./calculate_trend";

// Sprint Data imports
import { SprintDataClient, type SprintDataResult } from "../databases/SprintDataClient";
import { JiraDefectsClient, type SprintDefectRow, type SprintDefectQAProdRow, type SprintDefectStackedRow } from "../databases/JiraDefectsClient";
import { JiraProjectClient, type JiraProjectInfo } from "../databases/JiraProjectClient";
import { buildSprintDataCard, getSprintsFromTimePeriod } from "../services/SprintDataService";

// Code Quality Metrics imports
import { CodeQualityMetricsClient, type CodeQualityMetricsResult } from "../databases/CodeQualityMetricsClient";
import { getSharedPoolManager } from "../databases/SharedPoolManager";

// Card Rating Utils - Functions for badge types and labels
// (Thresholds are defined in cardRatingConfig.ts)
import {
  getCodeCoverageBadgeType,
  getCodeCoverageLabel,
  getCodeReliabilityBadgeType,
  getCodeReliabilityLabel,
  getCodeMaintainabilityBadgeType,
  getCodeMaintainabilityLabel,
  getDuplicatedLinesBadgeType,
  getDuplicatedLinesLabel,
  getUptimeBadgeType,
  getUptimeLabel,
  getMttrBadgeType,
  getMttrLabel,
  getMttaBadgeType,
  getMttaLabel,
  getIncidentCountBadgeType,
  getIncidentCountLabel,
  getOverallQualityRatingBadgeType,
  getOverallQualityRatingLabel,
  getRatingColor,
  getRatingLabel,
  type BadgeType,
} from "./cardRatingUtils";

// Vulnerability Metrics imports
import { VulnerabilityMetricsClient, type VulnerabilityMetricsResult } from "../databases/VulnerabilityMetricsClient";
import { VulnerabilityRemediationInsightsClient } from "../databases/VulnerabilityRemediationInsightsClient";
import { serializeCVETeamMapping } from "../types/serialization";
import { validateCVEArray, logInvalidCVEs } from "../utils/cveValidation";

// Vulnerability Analysis Service imports
import { getVulnerabilityAnalysisService } from "../services/VulnerabilityAnalysisService";
// Vulnerability Trend Analysis Service imports (team-specific remediation progress)
import {
  getVulnerabilityTrendAnalysisService,
  VulnerabilityTrendAnalysisService,
} from "../services/VulnerabilityTrendAnalysisService";
// Remediation Progress Service imports (cross-platform remediation analysis)
import {
  getRemediationProgressService,
  RemediationProgressService,
} from "../services/RemediationProgressService";
// NOTE: VulnerabilityRemediationService import removed - remediation data now fetched in /v1/insights endpoint
// Vulnerability Question Generation imports (for bulb icon suggested questions per card)
import {
  generatePlatformOverviewQuestion,
  generateVulnerabilitySummaryQuestion,
  generateLocationChartQuestion,
  generateAgingChartQuestion,
  generateTrendsChartQuestion,
  generateAgingDeepDiveQuestion,
  // Data-driven card-specific question generators (generates 3 questions per card)
  generateAllVulnerabilityCardQuestions,
  type VulnerabilityPlatformData,
  type VulnerabilitySummaryData,
  type VulnerabilityLocationData,
  type VulnerabilityAgingData,
  type VulnerabilityTrendsData,
  type VulnerabilityAgingDeepDiveData,
  type VulnerabilitySummaryExtendedData,
  type VulnerabilityTrendsExtendedData,
} from "../utils/vulnerabilityQuestionGeneration";
// Functional Defects Analysis Service imports
import { getFunctionalDefectsAnalysisService } from "../services/FunctionalDefectsAnalysisService";
// Functional Defects Question Generation imports (for bulb icon suggested questions)
import {
  // Data-driven card-specific question generators (LLM-based)
  generateFunctionalMetricsCardQuestions,
  generateFunctionalChartCardQuestions,
  type FunctionalDefectsExtendedData,
  type FunctionalDefectsChartExtendedData,
} from "../utils/questionGeneration";
// Code Quality Question Generation imports (for bulb icon suggested questions)
import {
  generateCodeQualityAppInfoQuestion,
  generateCodeQualityMetricsQuestion,
  generateCodeQualityTrendsQuestion,
  generateCodeCoverageQuestion,
  generateCodeReliabilityQuestion,
  generateCodeMaintainabilityQuestion,
  generateDuplicatedLinesQuestion,
  // Data-driven card-specific question generators (generates 3 questions per card)
  generateAllCodeQualityCardQuestions,
  type CodeQualityMetricsExtendedData,
  type CodeQualityTrendsExtendedData,
  type CodeCoverageData,
  type CodeReliabilityData,
  type CodeMaintainabilityData,
  type DuplicatedLinesData,
} from "../utils/codeQualityQuestionGeneration";
// Operational Question Generation imports (for bulb icon suggested questions)
import {
  generateOperationalAppInfoQuestion,
  generateOperationalMetricsQuestion,
  generateOperationalTrendsQuestion,
  generateProductionIncidentsQuestion,
  generateUptimeQuestion,
  generateMttrMttaQuestion,
  generateBackupStatusQuestion,
  // Data-driven card-specific question generators (generates 3 questions per card)
  generateAllOperationalCardQuestions,
  type OperationalAppInfoData,
  type OperationalMetricsData,
  type OperationalTrendsData,
  type OperationalMetricsExtendedData,
  type OperationalTrendsExtendedData,
  type ProductionIncidentsData,
  type UptimeData,
  type MttrMttaData,
  type BackupStatusData,
} from "../utils/operationalQuestionGeneration";
// Sprint Question Generation imports (for bulb icon suggested questions)
import {
  generateSprintTeamInfoQuestion,
  generateSprintMetricsQuestion,
  generateVelocityTrendQuestion,
  generateSprintRankingQuestion,
  generateWorkDistributionQuestion,
  generateCommitmentAccuracyQuestion,
  // Data-driven card-specific question generators
  generateSprintMetricsCardQuestions,
  generateSprintVelocityChartCardQuestions,
  type SprintTeamInfoData,
  type SprintMetricsData,
  type SprintMetricsExtendedData,
  type SprintVelocityTrendData,
  type SprintVelocityTrendExtendedData,
  type SprintRankingData,
  type WorkDistributionData,
  type CommitmentAccuracyData,
} from "../utils/sprintQuestionGeneration";
// Performance Question Generation imports (for bulb icon suggested questions)
import {
  generatePerformanceAppInfoQuestion,
  generatePerformanceMetricsQuestion,
  generatePerformanceTrendQuestion,
  generatePagePerformanceQuestion,
  generateServicePerformanceQuestion,
  // Data-driven card-specific question generators
  generatePerformanceMetricsCardQuestions,
  generatePerformanceChartCardQuestions,
  type PerformanceAppInfoData,
  type PerformanceMetricsCardData,
  type PerformanceMetricsExtendedData,
  type PerformanceTrendData,
  type PerformanceTrendExtendedData,
  type PagePerformanceData,
  type ServicePerformanceData,
} from "../utils/performanceQuestionGeneration";
// Code Quality Analysis Service imports
import { getCodeQualityAnalysisService } from "../services/CodeQualityAnalysisService";
// Performance Analysis Service imports
import { getPerformanceAnalysisService } from "../services/PerformanceAnalysisService";
// Operational Analysis Service imports (MTTR, MTTA, Incidents)
import { getOperationalAnalysisService } from "../services/OperationalAnalysisService";
// Sprint Data Analysis Service imports
import { getSprintDataAnalysisService } from "../services/SprintDataAnalysisService";
// Umbrella (Cisco DNS Security) Analysis Service imports
import { getUmbrellaAnalysisService } from "../services/UmbrellaAnalysisService";
// Umbrella Direct DB Client (replaces MCP tool calls — 12-75x faster)
import { getUmbrellaMetricsClient } from "../databases/UmbrellaMetricsClient";
import { getSentinelOneMetricsClient, type SentinelOneMetricsResult } from "../databases/SentinelOneMetricsClient";
// Umbrella Question Generation imports (for bulb icon suggested questions)
import {
  generateAllUmbrellaCardQuestions,
  type UmbrellaKpiData,
  type UmbrellaFootprintData,
  type UmbrellaComplianceData,
  type UmbrellaTrendData,
  type UmbrellaNoncompliantData,
  type UmbrellaSecurityData,
  type UmbrellaThreatData,
} from "../utils/umbrellaQuestionGeneration";
// Team Comparison Service imports
import { getTeamComparisonService, toTitleCase } from "../services/TeamComparisonService";
// Note: generateTeamComparisonHTML removed - now using structured JSON instead of HTML
// Performance Comparison Service imports
import { getPerformanceComparisonService } from "../services/PerformanceComparisonService";
// Note: generatePerformanceComparisonHTML removed - now using structured JSON instead of HTML
import type { SupportedModel } from "./apiSchema";

// Card Cache imports
import { CardCacheClient } from "../databases/CardCacheClient";

// keep whatever style you already use in UI
import { v4 as uuidv4 } from "uuid";

// Card Context Storage imports (for follow-up questions)
import { CardContextClient } from "../databases/CardContextClient";
import { extractAllCardData } from "./cardDataExtractors";
import type { CardType } from "../types/cardContext";
// Conversation Coordinator (ensures parallel chat + cards APIs use same conversation_id)
import { getCoordinatedConversationId } from "../databases/ConversationCoordinator";

// ====================================================================
//  SINGLETON DATABASE CLIENTS (Fix #1: Prevent connection pool leaks)
// ====================================================================
// BUG FIX: Create DatadogPerformanceClient once at module level instead of
// recreating on every request. This prevents:
// - Connection pool exhaustion (each instance creates pool with 2-10 connections)
// - Memory leaks (~50-100MB per pool)
// - 10-30ms initialization overhead per request
// - Test timeouts from accumulated connections preventing clean shutdown
let sharedDatadogClient: DatadogPerformanceClient | null = null;

function getDatadogClient(): DatadogPerformanceClient {
  if (!sharedDatadogClient) {
    console.log("[CardsAPI] Initializing singleton DatadogPerformanceClient...");
    sharedDatadogClient = new DatadogPerformanceClient();
  }
  return sharedDatadogClient;
}

let sharedJiraDataDirectClient: JiraDataDirectClient | null = null;
let sharedServiceNowDirectClient: ServiceNowDirectClient | null = null;

function getCardsJiraDataDirectClient(): JiraDataDirectClient {
  if (!sharedJiraDataDirectClient) {
    sharedJiraDataDirectClient = new JiraDataDirectClient();
  }
  return sharedJiraDataDirectClient;
}

function getCardsServiceNowDirectClient(): ServiceNowDirectClient {
  if (!sharedServiceNowDirectClient) {
    sharedServiceNowDirectClient = new ServiceNowDirectClient();
  }
  return sharedServiceNowDirectClient;
}

// Singleton clients for Sprint Data (prevent connection pool leaks)
let sharedSprintDataClient: SprintDataClient | null = null;
let sharedJiraDefectsClient: JiraDefectsClient | null = null;
let sharedJiraProjectClient: JiraProjectClient | null = null;
let sharedCodeQualityMetricsClient: CodeQualityMetricsClient | null = null;
let sharedVulnerabilityMetricsClient: VulnerabilityMetricsClient | null = null;

function getSprintDataClient(): SprintDataClient {
  if (!sharedSprintDataClient) {
    console.log("[CardsAPI] Initializing singleton SprintDataClient...");
    sharedSprintDataClient = new SprintDataClient();
  }
  return sharedSprintDataClient;
}

function getJiraDefectsClient(): JiraDefectsClient {
  if (!sharedJiraDefectsClient) {
    console.log("[CardsAPI] Initializing singleton JiraDefectsClient...");
    sharedJiraDefectsClient = new JiraDefectsClient();
  }
  return sharedJiraDefectsClient;
}

function getJiraProjectClient(): JiraProjectClient {
  if (!sharedJiraProjectClient) {
    console.log("[CardsAPI] Initializing singleton JiraProjectClient...");
    sharedJiraProjectClient = new JiraProjectClient();
  }
  return sharedJiraProjectClient;
}

function getCodeQualityMetricsClient(): CodeQualityMetricsClient {
  if (!sharedCodeQualityMetricsClient) {
    console.log("[CardsAPI] Initializing singleton CodeQualityMetricsClient...");
    sharedCodeQualityMetricsClient = new CodeQualityMetricsClient();
  }
  return sharedCodeQualityMetricsClient;
}

// Singleton client for Card Context Storage (prevent connection pool leaks)
// KEPT FROM DEVELOP: Used for follow-up question functionality
let sharedCardContextClient: CardContextClient | null = null;

function getCardContextClient(): CardContextClient {
  if (!sharedCardContextClient) {
    console.log("[CardsAPI] Initializing singleton CardContextClient...");
    sharedCardContextClient = new CardContextClient();
  }
  return sharedCardContextClient;
}

function getVulnerabilityMetricsClient(): VulnerabilityMetricsClient {
  if (!sharedVulnerabilityMetricsClient) {
    console.log("[CardsAPI] Initializing singleton VulnerabilityMetricsClient...");
    sharedVulnerabilityMetricsClient = new VulnerabilityMetricsClient();
  }
  return sharedVulnerabilityMetricsClient;
}

// Singleton for Card Cache
function getCardCacheClient(): CardCacheClient {
  return CardCacheClient.getInstance();
}

// ✅ FIX CRITICAL-3: Singleton client for Vulnerability Remediation Insights
// Prevent connection pool leak (was 4 new pools per request)
let sharedVulnerabilityRemediationInsightsClient: VulnerabilityRemediationInsightsClient | null = null;

function getVulnerabilityRemediationInsightsClient(): VulnerabilityRemediationInsightsClient {
  if (!sharedVulnerabilityRemediationInsightsClient) {
    console.log("[CardsAPI] Initializing singleton VulnerabilityRemediationInsightsClient...");
    sharedVulnerabilityRemediationInsightsClient = new VulnerabilityRemediationInsightsClient();
  }
  return sharedVulnerabilityRemediationInsightsClient;
}

/**
 * Cleanup function for graceful shutdown
 * Called by index.ts shutdown hook
 */
export async function cleanupVulnerabilityRemediationInsightsClient(): Promise<void> {
  if (sharedVulnerabilityRemediationInsightsClient) {
    console.log("[CardsAPI] Closing VulnerabilityRemediationInsightsClient singleton...");
    await sharedVulnerabilityRemediationInsightsClient.close();
    sharedVulnerabilityRemediationInsightsClient = null;
    console.log("[CardsAPI] VulnerabilityRemediationInsightsClient singleton closed");
  }
}

const cardsAPI = new Hono();

// Apply authentication middleware (non-breaking: disabled by default via AUTH_ENABLED env var)
cardsAPI.use(requireAuth());
cardsAPI.use(createRequestLogger());   // Global: consistent request logging for all card routes
cardsAPI.use(extractJWTUser());        // Global: JWT extraction for all card routes (no-op when JWT_ENABLED=false)

// ====================================================================
//  REQUEST SCHEMA (Enhanced with query parameter)
// ====================================================================
const AppInfoRequestSchema = z.object({
  // NEW: Optional query parameter (overrides other params if present)
  query: z.string().optional(),

  // EXISTING: Optional if query is provided, required otherwise
  projectName: z.string().optional(),
  metricName: z.string().optional(),
  timePeriod: z.union([z.number().int().positive(), z.literal("NA")]).optional(),

  // Vulnerability type filter (e.g., "OS", "NON-OS", "Others")
  vulnerabilityType: z.string().optional(),

  // Hosting location filter (e.g., "OnPrem", "Oracle", "Invia", "Cloud", "AWS") — NOTE: Hadoop and Appliance are platform types, not hosting locations
  hostedAt: z.string().optional(),

  // Severity filter (e.g., "Critical", "High", "Medium", "Low")
  severity: z.string().optional(),

  // Aging filter (e.g., "0-60 Days", "60-90 Days", "90+ Days")
  aging: z.string().optional(),

  // Session tracking for card context storage (optional)
  session_id: z.string().optional(),
  conversation_id: z.string().optional(), // Alternative to session_id
  user_email: z.string().optional(),

  // User role for authorization (defaults to SSO_AnnotetPulse_Admin)
  user_role: z
    .string()
    .optional()
    .default("SSO_AnnotetPulse_Admin")
    .describe("User role for authorization. Defaults to SSO_AnnotetPulse_Admin."),
}).refine(
  (data) => {
    // Either query OR (projectName + metricName) must be provided
    // Special case: vulnerability card can work without projectName (defaults to "all")
    if (data.query && data.query.trim() !== '') return true;
    if (data.projectName && data.metricName) return true;
    // Allow vulnerability card without projectName
    const cardLower = data.metricName?.toLowerCase?.() || '';
    if (cardLower === 'vulnerability' || cardLower === 'vulnerabilities' || cardLower === 'vuln') {
      return true;
    }
    return false;
  },
  {
    message: "Either 'query' or both 'projectName' and 'metricName' must be provided",
  }
);

// Default time period for performance graph (6 months = 180 days)
const DEFAULT_PERFORMANCE_GRAPH_MONTHS = 6;

// ====================================================================
//  HELPER — TIME PERIOD TO MONTHS CONVERSION
//  Converts timePeriod (in days) to number of months for graph display
// ====================================================================
function getMonthsFromTimePeriod(timePeriod: number | "NA" | undefined): number {
  if (timePeriod === "NA" || timePeriod === undefined) {
    return DEFAULT_PERFORMANCE_GRAPH_MONTHS;
  }
  // Convert days to months (approximate: 30 days per month)
  const months = Math.ceil(timePeriod / 30);
  // Ensure at least 1 month, max 12 months
  return Math.max(1, Math.min(months, 12));
}

// ====================================================================
//  HELPER — GET ACTUAL DAYS FROM TIME PERIOD
//  Returns the actual number of days requested (not converted to months)
// ====================================================================
function getDaysFromTimePeriod(timePeriod: number | "NA" | undefined): number {
  if (timePeriod === "NA" || timePeriod === undefined) {
    return DEFAULT_PERFORMANCE_GRAPH_MONTHS * 30; // Default 6 months = 180 days
  }
  // Return actual days, min 1 day, max 365 days
  return Math.max(1, Math.min(timePeriod, 365));
}

// ====================================================================
//  HELPER — GENERATE MONTH LABELS FOR GRAPH
//  Generates array of month labels going back N months from current date
// ====================================================================
function generateMonthLabels(numMonths: number): string[] {
  const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const labels: string[] = [];
  const now = new Date();

  for (let i = numMonths - 1; i >= 0; i--) {
    const date = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const monthLabel = monthNames[date.getMonth()];
    if (monthLabel) {
      labels.push(monthLabel);
    }
  }

  return labels;
}

// ====================================================================
//  HELPER — SAFE EXTRACTOR
// ====================================================================
function extractProjectsData(toolResp: any): any {
  return (
    toolResp?.structuredContent?.data?.projectsData ||
    toolResp?.data?.validatedData?.projectsData ||
    toolResp?.validatedData?.projectsData ||
    toolResp?.data?.projectsData ||
    toolResp?.structuredContent?.data ||
    toolResp?.data ||
    toolResp
  );
}

// ====================================================================
//  HELPER — STATUS BADGE COLOR MAPPER
//  Maps badge types to colors: Critical-Red, Warning-Amber, Good-Green, Info-Blue
// ====================================================================
function getBadgeColor(type: string): string {
  const colorMap: Record<string, string> = {
    error: "Red",      // Critical
    warning: "Amber",  // Warning
    success: "Green",  // Good
    info: "Blue",      // Info
  };
  return colorMap[type] || "Blue";
}

// ====================================================================
//  HELPER — SAFE VALUE EXTRACTOR WITH GRACEFUL NA HANDLING
//  Returns "NA" for null/undefined/empty values instead of crashing
// ====================================================================
export function safeValue(value: any, fallback: string = "NA"): string {
  if (value === null || value === undefined || value === "") {
    return fallback;
  }
  if (typeof value === "number") {
    return value.toString();
  }
  return String(value);
}

export function safeNumber(value: any, fallback: number = 0): number {
  if (value === null || value === undefined || value === "") {
    return fallback;
  }
  const parsed = typeof value === "string" ? parseFloat(value) : Number(value);
  return isNaN(parsed) ? fallback : parsed;
}

// ====================================================================
//  HELPER — MCP TOOL TIMEOUT WRAPPER
//  Prevents hung requests by enforcing 30s timeout on all MCP tool calls
// ====================================================================
const MCP_TOOL_TIMEOUT_MS = 30000; // 30 seconds (conservative)

/**
 * Wraps MCP tool execution with timeout protection.
 * Falls back to error object on timeout instead of hanging.
 *
 * @param toolName - Name of the MCP tool for logging
 * @param executePromise - The tool.execute() promise
 * @returns Tool result or error object on timeout
 */
async function executeMCPToolWithTimeout<T>(
  toolName: string,
  executePromise: Promise<T>
): Promise<T | { error: string }> {
  try {
    return await withTimeoutLegacy(
      executePromise,
      MCP_TOOL_TIMEOUT_MS,
      `MCP tool: ${toolName}`
    );
  } catch (error) {
    if (error instanceof TimeoutError) {
      console.error(`[CardsAPI] ${error.message}`);
      return { error: `${toolName} timed out after ${MCP_TOOL_TIMEOUT_MS / 1000}s` };
    }
    throw error; // Re-throw non-timeout errors
  }
}

// Default time period for cards when not specified or NA
const DEFAULT_TIME_PERIOD_DAYS = 7;

// ====================================================================
//  UI CARD MAPPER — APPLICATION INFORMATION
//  Converts CMDB Raw MCP → exact UI block structure
// ====================================================================
function buildApplicationInfoCard(cmdb: any, projectName: string) {
  const {
    application_owner,
    business_owner,
    install_status,
    data_hosting,
    business_criticality,
    data_classification,
  } = cmdb;

  const criticalityType = business_criticality?.toUpperCase().includes("CRITICAL") ? "critical" : "good";
  const classificationType = "info";

  return [
    {
      id: uuidv4(),
      type: "data",
      category: 2,
      title: `Application Information - ${toTitleCase(projectName)}`,
      contentType: "multi-field-two-column",
      fields: [
        { label: "Application Owner", value: application_owner || "-" },
        {
          label: "Business Criticality",
          value: business_criticality || "-",
          type: business_criticality ? criticalityType : undefined,
        },
        { label: "Business Owner", value: business_owner || "-" },
        {
          label: "Data Classification",
          value: data_classification || "-",
          type: data_classification ? classificationType : undefined,
        },
        { label: "Install Status", value: install_status || "-" },
        { label: "Data Hosting", value: data_hosting || "-" },
      ],
    },
  ];
}

// ====================================================================
//  CMDB FUNCTION (returns raw normalized CMDB data)
// ====================================================================
async function getAppInfo(projectName: string, toolsMap: any) {
  try {
    const tool =
      toolsMap["demo_servicenow_get_cmdb_application_summary"] ||
      toolsMap["servicenow_get_cmdb_application_summary"];

    if (!tool) return { error: "CMDB tool missing" };

    let toolResp = null;
    let lastError = null;

    // The server's get_cmdb_application_summary expects projectID and does its own
    // mapping via check_for_project_name_mapping(projectID, 'servicenow')
    // So we just pass the project name as projectID
    console.log(`[getAppInfo] Querying ServiceNow CMDB for projectID: "${projectName}"`);

    try {
      const resp = await executeMCPToolWithTimeout(
        `servicenow_get_cmdb (${projectName})`,
        tool.execute({
          context: { input_data: { projectID: projectName } },
        })
      );
      console.log(`[getAppInfo] Response:`, JSON.stringify(resp).substring(0, 500));

      // Check for valid response: must have data AND status must not be 'error'
      const sc = (resp as any)?.structuredContent;
      if (sc?.data && sc?.status !== 'error' && !sc?.data?.error) {
        toolResp = resp;
        console.log(`[getAppInfo] ✅ Found CMDB data for: ${projectName}`);
      } else {
        // ✅ FIX: Extract actual error message from sc.errorMsg (from APIResponseModel)
        const errorMsg = sc?.errorMsg || sc?.data?.error || (sc?.status === 'error' ? 'ServiceNow CMDB lookup failed' : sc?.status) || 'No data';
        console.log(`[getAppInfo] ❌ ServiceNow returned error: ${errorMsg}`);
        lastError = errorMsg;
      }
    } catch (err: any) {
      console.log(`[getAppInfo] ❌ Error: ${err.message}`);
      lastError = err.message;
    }

    if (!toolResp)
      return { error: lastError || "No CMDB data found for " + projectName };

    const cmdbData = extractProjectsData(toolResp);

    let appOwner = "-";
    let businessOwner = "-";
    let installStatus = "-";
    let dataHosting = "-";
    let businessCriticality = "-";
    let dataClassification = "-";

    // FIX: Add null/undefined safety for CMDB data extraction
    if (cmdbData && typeof cmdbData === 'object') {
      for (const [, raw] of Object.entries(cmdbData)) {
        // FIX: Check if raw is a valid object before accessing properties
        if (!raw || typeof raw !== 'object') continue;

        const obj = raw as Record<string, any>;
        if (obj["App Owner"]) appOwner = obj["App Owner"];
        if (obj["Business Owner"]) businessOwner = obj["Business Owner"];
        if (obj["Install Status"]) installStatus = obj["Install Status"];
        if (obj["Data Hosting"]) dataHosting = obj["Data Hosting"];
        if (obj["Business Criticality"])
          businessCriticality = obj["Business Criticality"];
        if (obj["Data Classification"])
          dataClassification = obj["Data Classification"];
      }
    }

    return {
      application_owner: appOwner,
      business_owner: businessOwner,
      install_status: installStatus,
      data_hosting: dataHosting,
      business_criticality: businessCriticality,
      data_classification: dataClassification,
    };
  } catch (err: any) {
    return { error: err.message };
  }
}

export {
  buildApplicationInfoCard,
  getAppInfo,
  cardsAPI,
  AppInfoRequestSchema,
};
// ====================================================================
//  PART 2 — OPERATIONAL METRICS (MCP → UI CARD)
// ====================================================================

// --------------------------------------------------------------
//  UI CARD MAPPER — OPERATIONAL METRICS
//  Converts Live MCP Output → EXACT operationalResponse UI block
//  Data sources:
//  - StatusPage: Uptime, Production Incidents (P1-P5), Downtime
//  - OpsGenie: MTTR, MTTA
// --------------------------------------------------------------
function buildOperationalCard(operational: any, cmdb: any, projectName: string) {
  // Extract values from operational metrics (from StatusPage + OpsGenie)
  const uptime = operational.uptime_30d || "0%";
  const uptimeRaw = operational.uptime_raw || parseFloat(uptime) || 0;
  const totalIncidents = operational.total_incidents_30d ?? 0;
  const totalDowntimeHours = operational.total_downtime_hours || 0;
  const mtta = operational.avg_mtta_min || "0 mins";
  const mttr = operational.avg_mttr_min || "0 mins";
  const mttrRaw = operational.mttr_raw || 0;
  const mttaRaw = operational.mtta_raw || 0;
  const sysStatus = operational.system_status || "OPERATIONAL";

  // Incident counts by priority (from StatusPage)
  const p1Critical = operational.p1_critical ?? 0;
  const p2High = operational.p2_high ?? 0;
  const p3Medium = operational.p3_medium ?? 0;
  const p4Low = operational.p4_low ?? 0;

  const {
    application_owner,
    business_owner,
    install_status,
    data_hosting,
    business_criticality,
    data_classification,
  } = cmdb;

  const criticalityType = business_criticality?.toUpperCase().includes("CRITICAL") ? "critical" : "good";
  const classificationType = "info";

  // Determine status badge type based on system status
  const statusType =
    sysStatus === "CRITICAL" ? "critical" :
    sysStatus === "DEGRADED" ? "warning" : "good";

  // Use centralized config for badge types (see cardRatingConfig.ts)
  const uptimeBadgeType = getUptimeBadgeType(uptimeRaw);
  const mttrBadgeType = getMttrBadgeType(mttrRaw);
  const mttaBadgeType = getMttaBadgeType(mttaRaw);
  const incidentBadgeType = getIncidentCountBadgeType(totalIncidents);

  // Calculate uptime trend (compare to target 99.90%)
  const uptimeTrend = uptimeRaw >= 99.9 ? "up" : uptimeRaw >= 99.5 ? "stable" : "down";
  const uptimeTrendValue = Math.abs(uptimeRaw - 99.9).toFixed(2);

  // Format downtime for display
  const downtimeDisplay = totalDowntimeHours > 0
    ? `${totalDowntimeHours.toFixed(1)} hours`
    : "0 hours";

  return [
    // ----------------------------------------------------------
    // Top-level application info block (dynamic from CMDB)
    // ----------------------------------------------------------
    {
      id: uuidv4(),
      type: "data",
      category: 2,
      title: `Application Information - ${toTitleCase(projectName)}`,
      contentType: "multi-field-two-column",
      fields: [
        { label: "Application Owner", value: application_owner || "-" },
        {
          label: "Business Criticality",
          value: business_criticality || "-",
          type: business_criticality ? criticalityType : undefined,
        },
        { label: "Business Owner", value: business_owner || "-" },
        {
          label: "Data Classification",
          value: data_classification || "-",
          type: data_classification ? classificationType : undefined,
        },
        { label: "Install Status", value: install_status || "-" },
        { label: "Data Hosting", value: data_hosting || "-" },
      ],
    },

    // ----------------------------------------------------------
    // Primary Operational Metrics Block (LIVE DATA from StatusPage + OpsGenie)
    // ----------------------------------------------------------
    {
      id: uuidv4(),
      type: "data",
      category: 2,
      cardKey: "operational_metrics",
      title: "Operational Metrics",
      contentType: "metric-list",
      primaryMetric: {
        label: "Current Uptime (30D)",
        value: uptime,
        valueColor: getRatingColor(uptimeBadgeType),
        trend: uptimeTrend,
        trendValue: `${uptimeTrend === "up" ? "+" : uptimeTrend === "down" ? "-" : ""}${uptimeTrendValue}% vs last month`,
      },
      metrics: [
        {
          name: "Production Incidents (30d)",
          value: `${totalIncidents}`,
          valueColor: getRatingColor(incidentBadgeType),
          trend: incidentBadgeType === "good" ? "down" : incidentBadgeType === "critical" ? "up" : "stable",
        },
        {
          name: "Mean Time to Recover",
          value: mttr,
          valueColor: getRatingColor(mttrBadgeType),
          trend: mttrBadgeType === "good" ? "down" : "up",
        },
        {
          name: "Mean Time to Acknowledge",
          value: mtta,
          valueColor: getRatingColor(mttaBadgeType),
          trend: mttaBadgeType === "good" ? "stable" : "up",
        },
        {
          name: "System Status",
          value: sysStatus.toUpperCase(),
          type: statusType,
        },
      ],
    },

    // ----------------------------------------------------------
    // Uptime & Incident Trend Chart (LIVE DATA)
    // Note: Historical data would require storing metrics over time
    // ----------------------------------------------------------
    {
      id: uuidv4(),
      type: "chart",
      category: 1,
      cardKey: "operational_chart",
      title: "Uptime & Incident Count Trend - Last 6 Months",
      subtitle: "Current month shows live StatusPage metrics",
      xAxisLabel: "Month",
      yAxisLabel: "Uptime Percentage (%)",
      yAxisLabel2: "Number of Incidents",
      graphType: "multi-line-dual-axis",
      data: {
        series: (() => {
          const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
          const now = new Date();
          // Current month live data only — no simulated history
          return [{
            x: months[now.getMonth()],
            uptime: uptimeRaw,
            incidents: totalIncidents,
          }];
        })(),
        lines: [
          {
            key: "uptime",
            name: "Uptime (%)",
            color: "#10b981",
            yAxisId: "left",
          },
          {
            key: "incidents",
            name: "Incident Count",
            color: "#ef4444",
            yAxisId: "right",
          },
        ],
      },
    },

    // ----------------------------------------------------------
    // Production Incidents Summary (LIVE DATA from StatusPage)
    // Shows breakdown by priority level
    // ----------------------------------------------------------
    {
      id: uuidv4(),
      type: "data",
      category: 4,
      cardKey: "operational_incidents",
      title: "Production Incidents",
      contentType: "operational-metric",
      mainValue: `${totalIncidents}`,
      mainValueColor: getRatingColor(incidentBadgeType),
      badge: {
        label: getIncidentCountLabel(incidentBadgeType)
      },
      badgeType: incidentBadgeType,
      metrics: [
        { label: "CRITICAL (P1)", value: `${p1Critical}`, labelColor: "#ef4444" },
        { label: "HIGH (P2)", value: `${p2High}`, labelColor: "#f59e0b" },
        { label: "MEDIUM/LOW", value: `${p3Medium + p4Low}`, labelColor: "#6b7280" },
      ],
    },

    // ----------------------------------------------------------
    // Uptime Summary (LIVE DATA from StatusPage)
    // ----------------------------------------------------------
    {
      id: uuidv4(),
      type: "data",
      category: 4,
      cardKey: "operational_uptime",
      title: "Uptime",
      contentType: "operational-metric",
      mainValue: uptime,
      mainValueColor: getRatingColor(uptimeBadgeType),
      badge: {
        label: getUptimeLabel(uptimeBadgeType)
      },
      badgeType: uptimeBadgeType,
      metrics: [
        { label: "TARGET SLA", value: "99.90%" },
        { label: "TOTAL DOWNTIME", value: downtimeDisplay },
        { label: "STATUS", value: sysStatus, type: statusType },
      ],
    },

    // ----------------------------------------------------------
    // MTTR / MTTA Summary (LIVE DATA from OpsGenie)
    // ----------------------------------------------------------
    {
      id: uuidv4(),
      type: "data",
      category: 4,
      cardKey: "operational_mttr_mtta",
      title: "MTTR / MTTA",
      contentType: "operational-metric",
      topLabel: "MEAN TIME TO RECOVER",
      mainValue: mttr,
      mainValueColor: getRatingColor(mttrBadgeType),
      badge: {
        label: getMttrLabel(mttrBadgeType)
      },
      badgeType: mttrBadgeType,
      metrics: [
        {
          label: "MEAN TIME TO ACKNOWLEDGE",
          value: mtta,
          valueColor: getRatingColor(mttaBadgeType)
        },
        { label: "PERIOD", value: "LAST 30 DAYS", valueColor: "#6b7280" },
      ],
    },

    // ----------------------------------------------------------
    // Backup Status (STATIC - future enhancement: integrate with backup system)
    // ----------------------------------------------------------
    {
      id: uuidv4(),
      type: "data",
      category: 4,
      cardKey: "operational_backup",
      title: "Backup Status",
      contentType: "operational-metric",
      mainValue: "✓",
      mainValueColor: "#10b981",
      badgeType: "good",
      metrics: [
        { label: "LAST BACKUP", value: "2 hours ago" },
        { label: "BACKUP FREQUENCY", value: "Every 4 hours" },
        { label: "SUCCESS RATE (30D)", value: "100%" },
      ],
    },
  ];
}

// --------------------------------------------------------------
//  FETCH RAW OPERATIONAL METRICS FROM MCP
//  Fetches incidents from StatusPage and MTTR/MTTA from OpsGenie
//  for the last 30 days
// --------------------------------------------------------------
async function getOperationalMetrics(projectName: string, toolsMap: any) {
  try {
    const statuspageTool =
      toolsMap["demo_statuspage_get_outage_summary"] ||
      toolsMap["statuspage_get_outage_summary"];

    const opsgenieTool =
      toolsMap["demo_opsgenie_get_opsgenie_alert_metrics"] ||
      toolsMap["opsgenie_get_opsgenie_alert_metrics"];

    if (!statuspageTool || !opsgenieTool)
      return { error: "Statuspage/Opsgenie tools missing" };

    // STATUSPAGE — Use 30 days for comprehensive view
    const periodDays = 30;
    console.log(`[getOperationalMetrics] Fetching StatusPage data for ${projectName} (${periodDays} days)`);

    const statusResp = await executeMCPToolWithTimeout(
      'statuspage_get_outage_summary',
      statuspageTool.execute({
        context: {
          input_data: { asset_filter: projectName, lookback_days: periodDays },
        },
      })
    );

    // Debug: Log full StatusPage response structure
    console.log(`[getOperationalMetrics] StatusPage response:`, JSON.stringify(statusResp).substring(0, 500));

    // Extract issue counts from StatusPage response
    const statusData = (
      (statusResp as any)?.structuredContent?.data?.issueCount?.total_count_dict ||
      (statusResp as any)?.data?.data?.issueCount?.total_count_dict ||
      (statusResp as any)?.data?.issueCount?.total_count_dict ||
      {}
    ) as Record<string, number>;

    console.log(`[getOperationalMetrics] StatusPage statusData:`, statusData);

    // Extract incident counts by priority (P1=Critical, P2=High/Major, P3=Medium, P4/P5=Low)
    const p1Count = statusData.P1 || 0;  // Critical incidents
    const p2Count = statusData.P2 || 0;  // High/Major incidents
    const p3Count = statusData.P3 || 0;  // Medium incidents
    const p4Count = statusData.P4 || 0;  // Low/Maintenance
    const p5Count = statusData.P5 || 0;  // Informational

    // Calculate total incidents (exclude duration fields)
    const totalIncidents = p1Count + p2Count + p3Count + p4Count + p5Count;

    // Get total downtime hours
    const totalHours =
      statusData.TotalDurationAllAssets_Hours ||
      statusData.total_outage_hours ||
      0;

    // Calculate uptime percentage
    const outageMinutes = totalHours * 60;
    const totalMinutes = periodDays * 24 * 60;
    const uptimePercent = (1 - outageMinutes / totalMinutes) * 100;
    const uptime = Math.round(uptimePercent * 100) / 100; // 2 decimal places

    console.log(`[getOperationalMetrics] Calculated uptime: ${uptime}%, incidents: ${totalIncidents} (P1:${p1Count}, P2:${p2Count}, P3:${p3Count})`);

    // OPSGENIE — 1 month for MTTA/MTTR
    const normalizedProj = projectName.toLowerCase();
    console.log(`[getOperationalMetrics] Fetching OpsGenie data for ${normalizedProj}`);

    const opsResp = await executeMCPToolWithTimeout(
      'opsgenie_get_opsgenie_alert_metrics',
      opsgenieTool.execute({
        context: {
          project_name: normalizedProj,
          period: "1m",
          metric_type: "both",
        },
      })
    );

    // Debug: Log OpsGenie response
    console.log(`[getOperationalMetrics] OpsGenie response:`, JSON.stringify(opsResp).substring(0, 500));

    const projectsData = (
      (opsResp as any)?.structuredContent?.data?.projectsData ||
      (opsResp as any)?.data?.data?.projectsData ||
      (opsResp as any)?.data?.projectsData ||
      {}
    ) as Record<string, any>;

    // Find the relevant project data (try exact match first, then any key)
    const opsData =
      projectsData[normalizedProj] ||
      projectsData[projectName] ||
      Object.values(projectsData)[0] ||
      {};

    console.log(`[getOperationalMetrics] OpsGenie opsData:`, opsData);

    // Extract MTTA (Mean Time to Acknowledge) - in minutes
    // OpsGenie returns: avg_chm_mtta_min (Critical/High/Medium), avg_low_mtta_min (Low priority)
    const mttaRaw =
      opsData.avg_chm_mtta_min ||
      opsData.avg_alert_mtta_min ||
      opsData.avg_low_mtta_min ||
      0;

    // Extract MTTR (Mean Time to Recover/Resolve) - in minutes
    // OpsGenie returns: avg_ch_mttr_min (Critical/High priority)
    const mttrRaw =
      opsData.avg_ch_mttr_min ||
      opsData.avg_alert_mttr_min ||
      0;

    // Format MTTA/MTTR for display
    const mtta = typeof mttaRaw === 'number' ? Math.round(mttaRaw) : 0;
    const mttr = typeof mttrRaw === 'number' ? Math.round(mttrRaw) : 0;

    // Get total alerts from OpsGenie
    const totalAlerts = opsData.total_alerts || 0;

    // Determine system status based on incidents and response times
    // RED: Any P1 incidents or MTTR > 240 mins (4 hours)
    // YELLOW: P2 incidents > 3 or MTTR > 60 mins
    // GREEN: Otherwise
    let systemStatus = "OPERATIONAL";
    if (p1Count > 0 || mttr > 240) {
      systemStatus = "CRITICAL";
    } else if (p2Count >= 3 || mttr > 60) {
      systemStatus = "DEGRADED";
    }

    console.log(`[getOperationalMetrics] Final: uptime=${uptime}%, mtta=${mtta}mins, mttr=${mttr}mins, status=${systemStatus}`);

    return {
      // Uptime and overall status
      uptime_30d: `${uptime}%`,
      uptime_raw: uptime,
      total_downtime_hours: totalHours,
      system_status: systemStatus,

      // Incident counts from StatusPage (last 30 days)
      total_incidents_30d: totalIncidents,
      p1_critical: p1Count,
      p2_high: p2Count,
      p3_medium: p3Count,
      p4_low: p4Count + p5Count,  // Combine P4 and P5 as "Low"

      // MTTR/MTTA from OpsGenie (last 30 days)
      avg_mtta_min: `${mtta} mins`,
      avg_mttr_min: `${mttr} mins`,
      mtta_raw: mtta,
      mttr_raw: mttr,
      total_alerts: totalAlerts,

      // Period info
      period_days: periodDays,
    };
  } catch (err: any) {
    console.error(`[getOperationalMetrics] Error:`, err);
    return { error: err.message };
  }
}

export { buildOperationalCard, getOperationalMetrics };

// ====================================================================
//  PART 2A-UMBRELLA — CISCO UMBRELLA DNS SECURITY (MCP → UI CARD)
//  Org-wide (no project name), 3 MCP tools called in parallel
// ====================================================================

// --------------------------------------------------------------
//  FETCH UMBRELLA METRICS — Direct PostgreSQL (replaces 3 MCP tool calls)
//  Performance: 100-400ms (vs 5-30s with MCP→API)
// --------------------------------------------------------------
async function getUmbrellaMetrics(_toolsMap?: any) {
  try {
    console.log(`[getUmbrellaMetrics] Fetching from PostgreSQL (direct DB)...`);
    const client = getUmbrellaMetricsClient();
    const data = await client.getUmbrellaMetrics();

    if (data.error) {
      return { error: data.error };
    }

    console.log(`[getUmbrellaMetrics] Results: endpoints=${data.total_endpoints}, coverage=${data.coverage_percent}%, compliance=${data.version_compliance_percent}%, threats=${data.threat_rows.length}`);
    return data;
  } catch (err: any) {
    console.error(`[getUmbrellaMetrics] Error:`, err);
    return { error: err.message };
  }
}

// Helper: Compute how many minor versions behind a device is
function computeVersionsBehind(deviceVer: string, latestVer: string): number | null {
  if (!deviceVer || deviceVer === "—" || deviceVer === "--") return null;
  if (!latestVer || latestVer === "Unknown") return null;
  const dv = deviceVer.split('.').map(Number);
  const lv = latestVer.split('.').map(Number);
  if (dv.some(isNaN) || lv.some(isNaN)) return null;
  // Compare segment by segment: return distance at first diverging point
  for (let i = 0; i < Math.max(dv.length, lv.length); i++) {
    const d = dv[i] ?? 0, l = lv[i] ?? 0;
    if (d < l) return l - d;
    if (d > l) return 0; // device is ahead (shouldn't happen)
  }
  return 0;
}

// --------------------------------------------------------------
//  DATA FETCHER — SENTINELONE ENDPOINT SECURITY
// --------------------------------------------------------------
async function getSentinelOneMetrics(): Promise<SentinelOneMetricsResult & { error?: string }> {
  try {
    console.log(`[getSentinelOneMetrics] Fetching from PostgreSQL (direct DB)...`);
    const client = getSentinelOneMetricsClient();
    const data = await client.getSentinelOneMetrics();
    console.log(`[getSentinelOneMetrics] Results: active=${data.agent_counts.active}, coverage=${data.compliance_summary.coverage_pct}%, compliance=${data.compliance_summary.version_compliance_pct}%`);
    return data;
  } catch (error) {
    console.error(`[getSentinelOneMetrics] Failed:`, error);
    return {
      error: error instanceof Error ? error.message : String(error),
    } as any;
  }
}

// --------------------------------------------------------------
//  UI CARD MAPPER — SENTINELONE ENDPOINT SECURITY
//  Converts SentinelOneMetricsResult → 5 UI blocks
// --------------------------------------------------------------
function buildSentinelOneCard(raw: SentinelOneMetricsResult) {
  const cs = raw.compliance_summary;
  const coverageColor = cs.coverage_pct >= 95 ? "#10b981" : cs.coverage_pct >= 90 ? "#f59e0b" : "#ef4444";
  const complianceColor = cs.version_compliance_pct >= 90 ? "#10b981" : cs.version_compliance_pct >= 87 ? "#f59e0b" : "#ef4444";
  type BadgeType = "good" | "warning" | "critical" | "info";
  const coverageBadge: BadgeType = cs.coverage_pct >= 95 ? "good" : cs.coverage_pct >= 90 ? "warning" : "critical";
  const complianceBadge: BadgeType = cs.version_compliance_pct >= 90 ? "good" : cs.version_compliance_pct >= 87 ? "warning" : "critical";

  // Ground-truth counts from non-compliant workstations table (source of truth)
  const allNonCompliant = [...(raw.non_compliant_workstations || []), ...(raw.no_cmdb_match_agents || [])];
  const gt = {
    version_outdated: allNonCompliant.filter(w => w.compliance_status === "version_outdated").length,
    not_installed: allNonCompliant.filter(w => w.compliance_status === "not_installed").length,
    inactive: allNonCompliant.filter(w => w.compliance_status === "inactive").length,
    decommissioned: allNonCompliant.filter(w => w.compliance_status === "decommissioned").length,
    no_cmdb_match: allNonCompliant.filter(w => w.compliance_status === "no_cmdb_match").length,
  };
  // Coverage compliance: deployed & active (even if version outdated)
  const totalCmdb = cs.total_cmdb_workstations || 0;
  const coveredCount = Math.max(0, totalCmdb - gt.not_installed - gt.inactive - gt.decommissioned);
  const gtCompliant = Math.max(0, coveredCount - gt.version_outdated);

  return [
    // Block 1: KPI Strip
    {
      id: uuidv4(),
      type: "data",
      category: 2,
      cardKey: "sentinelone_kpi_strip",
      title: "SentinelOne - Endpoint Security Overview",
      contentType: "metric-list",
      primaryMetric: {
        label: "CMDB Coverage",
        value: `${cs.coverage_pct?.toFixed(1) || 0}%`,
        valueColor: coverageColor,
        trend: cs.coverage_pct >= 95 ? "up" : "down",
        trendValue: cs.coverage_pct >= 95 ? "Above 95% target" : "Below 95% target",
        badge: { label: cs.coverage_pct >= 95 ? "Above Target" : "Below Target", type: coverageBadge },
        thresholdText: "Target: 95%",
      },
      metrics: [
        {
          name: "Version Compliance",
          value: `${cs.version_compliance_pct?.toFixed(1) || 0}%`,
          valueColor: complianceColor,
          trend: cs.version_compliance_pct >= 90 ? "up" : "down",
          trendValue: cs.version_compliance_pct >= 90 ? "Above 90% target" : "Below 90% target",
          badge: { label: cs.version_compliance_pct >= 90 ? "Above Target" : "Below Target", type: complianceBadge },
          thresholdText: "Target: 90%",
        },
        // Per-OS latest GA versions (matches Umbrella format: Windows / macOS / Linux)
        ...raw.latest_versions.filter(v => v.latest_version).map(v => ({
          name: `Latest GA (${(v.os_type || "").charAt(0).toUpperCase() + (v.os_type || "").slice(1)})`,
          value: v.latest_version || "Unknown",
          valueColor: "#3b82f6",
        })),
        { name: "Infected Agents", value: `${raw.threat_summary.infected_agents}`, valueColor: raw.threat_summary.infected_agents > 0 ? "#ef4444" : "#10b981" },
      ],
    },

    // Block 2: Endpoint Footprint
    {
      id: uuidv4(),
      type: "data",
      category: 2,
      cardKey: "sentinelone_endpoint_footprint",
      title: "Endpoint Footprint",
      titleBadge: { label: "Enterprise Coverage", type: "info" },
      contentType: "multi-field-two-column",
      fields: [
        { label: "CMDB Workstations", value: cs.total_cmdb_workstations.toLocaleString() },
        { label: "Active S1 Agents", value: (cs.total_cmdb_workstations - cs.count_not_installed).toLocaleString(), type: "good" as const },
        { label: "Not Installed", value: cs.count_not_installed.toLocaleString(), type: cs.count_not_installed > 0 ? "critical" as const : "good" as const },
        { label: "Machine Types", value: "desktop, laptop" },
        ...(raw.site_counts || []).map((s: any) => ({
          label: s.site_name, value: s.count.toLocaleString(),
        })),
      ],
    },

    // Block 3: Compliance Summary — coverage compliance, ground truth from non-compliant table
    {
      id: uuidv4(),
      type: "data",
      category: 2,
      cardKey: "sentinelone_compliance_summary",
      title: "Compliance Summary",
      titleBadge: { label: coverageBadge === "good" ? "Healthy" : coverageBadge === "warning" ? "Needs Attention" : "Critical", type: coverageBadge },
      contentType: "operational-metric",
      mainValue: coveredCount.toLocaleString(),
      mainValueColor: coverageColor,
      badgeType: coverageBadge,
      badge: { label: coverageBadge === "good" ? "Healthy" : coverageBadge === "warning" ? "Needs Attention" : "Critical" },
      topLabel: "COVERED ENDPOINTS",
      metrics: [
        { label: "Compliant", value: gtCompliant.toLocaleString(), color: "#10b981" },
        { label: "Ver. Outdated", value: gt.version_outdated.toLocaleString(), color: "#f59e0b" },
        { label: "Not Installed", value: gt.not_installed.toLocaleString(), color: "#ef4444" },
        { label: "Inactive", value: gt.inactive.toLocaleString(), color: "#94a3b8" },
        { label: "Decomm.", value: gt.decommissioned.toLocaleString(), color: "#1e1b4b" },
        { label: "No CMDB Match", value: gt.no_cmdb_match.toLocaleString(), color: "#7c3aed" },
      ],
    },

    // Block 4: Trend Chart (real compliance_history data)
    (() => {
      const trendData = generateSentinelOneTrendDataMultiView({
        compliant: cs.count_compliant, outdated: cs.count_version_outdated,
        notInstalled: cs.count_not_installed, inactive: cs.count_inactive || 0,
        coveragePercent: cs.coverage_pct, compliancePercent: cs.version_compliance_pct,
        total: cs.total_cmdb_workstations,
      }, raw.compliance_history);
      return {
        id: uuidv4(),
        type: "chart",
        category: 2,
        cardKey: "sentinelone_trend_chart",
        title: "Coverage & Compliance Trend",
        contentType: "chart",
        chartConfig: {
          type: "multi-line-dual-axis",
          leftAxis: { label: "Endpoints", stacked: true, bars: [
            { key: "compliant", label: "Compliant", color: "#10b981" },
            { key: "outdated", label: "Outdated", color: "#f59e0b" },
            { key: "notInstalled", label: "Not Installed", color: "#ef4444" },
            { key: "inactive", label: "Inactive", color: "#94a3b8" },
          ]},
          rightAxis: { label: "Percentage (%)", lines: [
            { key: "coverage", label: "Coverage %", color: "#5b21b6" },
            { key: "compliance", label: "Compliance %", color: "#0ea5e9" },
          ]},
          thresholdLines: [
            { value: 95, label: "Coverage Target", color: "#5b21b6", style: "dashed" },
            { value: 90, label: "Compliance Target", color: "#0ea5e9", style: "dashed" },
          ],
        },
        tabs: ["Overall", "By Compliance Status"],
        tabData: {
          "Overall": trendData.overall,
          "By Compliance Status": trendData.compliance,
        },
        data: trendData.overall,
      };
    })(),

    // Block 5: Non-Compliant Workstations Table
    (() => {
      const allNonCompliant = [
        ...raw.non_compliant_workstations,
        ...raw.no_cmdb_match_agents,
      ];
      return {
      id: uuidv4(),
      type: "data",
      category: 2,
      cardKey: "sentinelone_noncompliant_table",
      title: "Non-Compliant Workstations",
      subtitle: `${allNonCompliant.length} total (${cs.count_version_outdated} outdated, ${cs.count_not_installed} not installed)`,
      titleBadge: { label: `${allNonCompliant.length} items`, type: allNonCompliant.length > 0 ? "warning" : "info" },
      contentType: "filterable-table",
      filters: [
        { label: "All", count: allNonCompliant.length },
        { label: "Not Installed", count: allNonCompliant.filter(w => w.compliance_status === "not_installed").length },
        { label: "Version Outdated", count: allNonCompliant.filter(w => w.compliance_status === "version_outdated").length },
        { label: "Inactive", count: allNonCompliant.filter(w => w.compliance_status === "inactive").length },
        { label: "Decommissioned", count: allNonCompliant.filter(w => w.compliance_status === "decommissioned").length },
        { label: "No CMDB Match", count: allNonCompliant.filter(w => w.compliance_status === "no_cmdb_match").length },
      ],
      columns: [
        { key: "cmdb_computer_name", label: "Computer Name" },
        { key: "cmdb_os_type", label: "OS" },
        { key: "compliance_status", label: "Status", render: "badge" },
        { key: "s1_agent_version", label: "Agent Version" },
        { key: "latest_version_for_os", label: "Latest for OS" },
        { key: "versions_behind", label: "Versions Behind", render: "number" },
        { key: "s1_last_active_date", label: "Last Active", render: "relative-date" },
      ],
      rows: allNonCompliant.map(w => {
        const raw_date = w.s1_last_active_date;
        let lastActiveDisplay = "—";
        if (raw_date && raw_date !== "—" && raw_date !== "--") {
          const dateOnly = raw_date.substring(0, 10);
          const parsed = new Date(dateOnly);
          const daysDiff = Math.floor((Date.now() - parsed.getTime()) / 86400000);
          if (!isNaN(daysDiff) && daysDiff >= 0 && daysDiff <= 365) {
            lastActiveDisplay = `${dateOnly} (${daysDiff}d ago)`;
          } else {
            lastActiveDisplay = dateOnly;
          }
        }
        return {
          ...w,
          s1_agent_version: w.s1_agent_version || "—",
          latest_version_for_os: w.latest_version_for_os || "—",
          versions_behind: w.versions_behind ?? "—",
          s1_last_active_date: lastActiveDisplay,
        };
      }),
      pagination: { pageSize: 10, enabled: true },
      export: { csv: true },
    };
    })(),
  ];
}

// Helper: Build per-OS scope data for SentinelOne frontend scope selector
function buildSentinelOnePerOsScopeData(raw: SentinelOneMetricsResult) {
  const cs = raw.compliance_summary;
  const scopes: Record<string, any> = {};

  // "all" scope = current top-level values
  scopes.all = {
    total: cs.total_cmdb_workstations,
    active: cs.total_cmdb_workstations - cs.count_not_installed,
    notInstalled: cs.count_not_installed,
    compliant: cs.count_compliant,
    outdated: cs.count_version_outdated,
    inactive: cs.count_inactive || 0,
    decommissioned: cs.count_decommissioned || 0,
    noCmdbMatch: raw.cmdb_classification.count_cmdb_mismatch,
    coveragePercent: cs.coverage_pct,
    compliancePercent: cs.version_compliance_pct,
    osDistribution: Object.fromEntries(raw.os_distribution.map(o => [o.os_type, o.count])),
  };

  // Per-OS scopes: use compliance table ground truth (not agent counts which include no-CMDB-match)
  for (const osName of ["windows", "macos", "linux"]) {
    const osCmp = (raw.per_os_compliance || []).find(
      (c: any) => c.cmdb_os_type?.toLowerCase() === osName
    ) || { compliant: 0, outdated: 0, not_installed: 0, inactive: 0, total: 0 };

    const osCompliant = osCmp.compliant;
    const osOutdated = osCmp.outdated;
    const osNotInstalled = osCmp.not_installed;
    const osInactive = osCmp.inactive;
    const osActive = osCompliant + osOutdated;   // CMDB-matched deployed agents
    const osTotal = osActive + osNotInstalled;    // CMDB-matched total
    const osNoCmdb = (raw.no_cmdb_match_agents || []).filter(
      (a: any) => (a.cmdb_os_type || "").toLowerCase() === osName
    ).length;

    scopes[osName] = {
      total: osTotal,
      active: osActive,
      notInstalled: osNotInstalled,
      compliant: osCompliant,
      outdated: osOutdated,
      inactive: osInactive,
      decommissioned: 0,
      noCmdbMatch: osNoCmdb,
      coveragePercent: osTotal > 0 ? +((osActive / osTotal) * 100).toFixed(1) : 0,
      compliancePercent: osActive > 0 ? +((osCompliant / osActive) * 100).toFixed(1) : 0,
      osDistribution: { [osName]: osActive },
    };
  }
  return scopes;
}

// Helper: Generate multi-view trend data for SentinelOne (uses compliance_history when available)
function generateSentinelOneTrendDataMultiView(scopeValues: {
  compliant: number; outdated: number; notInstalled: number; inactive: number;
  coveragePercent: number; compliancePercent: number; total: number;
}, complianceHistory?: SentinelOneMetricsResult["compliance_history"]) {
  const now = new Date();
  const overallSeries: any[] = [];
  const complianceSeries: any[] = [];

  // If we have real history data with 2+ months, use it; otherwise show current month only
  if (complianceHistory && complianceHistory.length >= 2) {
    // History comes DESC (newest first), reverse for chronological
    const sorted = [...complianceHistory].reverse();
    for (const h of sorted) {
      const d = new Date(h.month + "-01");
      const monthLabel = d.toLocaleString("en-US", { month: "short" });
      overallSeries.push({
        x: monthLabel,
        coverage: h.coverage_pct,
        compliance: h.version_compliance_pct,
        compliant: h.count_compliant,
        outdated: h.count_version_outdated,
        notInstalled: h.count_not_installed,
        inactive: h.count_inactive || 0,
      });
      complianceSeries.push({
        x: monthLabel,
        compliant: h.count_compliant,
        outdated: h.count_version_outdated,
        notInstalled: h.count_not_installed,
      });
    }
    // If current month not in history, append live data
    const currentMonth = now.toISOString().slice(0, 7);
    const hasCurrentMonth = sorted.some(h => h.month.startsWith(currentMonth));
    if (!hasCurrentMonth) {
      const monthLabel = now.toLocaleString("en-US", { month: "short" });
      overallSeries.push({
        x: monthLabel,
        coverage: scopeValues.coveragePercent,
        compliance: scopeValues.compliancePercent,
        compliant: scopeValues.compliant,
        outdated: scopeValues.outdated,
        notInstalled: scopeValues.notInstalled,
        inactive: scopeValues.inactive,
      });
      complianceSeries.push({
        x: monthLabel,
        compliant: scopeValues.compliant,
        outdated: scopeValues.outdated,
        notInstalled: scopeValues.notInstalled,
      });
    }
  } else {
    // No history: show current month only — no simulation
    const monthLabel = now.toLocaleString("en-US", { month: "short" });
    overallSeries.push({
      x: monthLabel,
      coverage: scopeValues.coveragePercent,
      compliance: scopeValues.compliancePercent,
      compliant: scopeValues.compliant,
      outdated: scopeValues.outdated,
      notInstalled: scopeValues.notInstalled,
      inactive: scopeValues.inactive,
    });
    complianceSeries.push({
      x: monthLabel, compliant: scopeValues.compliant,
      outdated: scopeValues.outdated, notInstalled: scopeValues.notInstalled,
    });
  }

  return { overall: overallSeries, compliance: complianceSeries };
}

export { buildSentinelOneCard, getSentinelOneMetrics, buildSentinelOnePerOsScopeData, generateSentinelOneTrendDataMultiView };

// ==============================================================
//  UI CARD MAPPER — SILVERFORT IDENTITY SECURITY
//  Converts SilverfortMetricsResult → 5 UI blocks
// ==============================================================

import { getSilverfortMetricsClient, type SilverfortMetricsResult } from "../databases/SilverfortMetricsClient";

async function getSilverfortMetrics(): Promise<SilverfortMetricsResult & { error?: string }> {
  try {
    console.log(`[getSilverfortMetrics] Fetching from PostgreSQL (direct DB)...`);
    const client = getSilverfortMetricsClient();
    const data = await client.getSilverfortMetrics();
    if (data.error) return { ...data, error: data.error };
    console.log(`[getSilverfortMetrics] Results: total=${data.total_service_accounts}, protected=${data.protected_count}, coverage=${data.protection_pct}%`);
    return data;
  } catch (err: any) {
    console.error(`[getSilverfortMetrics] Error:`, err);
    return { error: err.message } as any;
  }
}

function buildSilverfortCard(raw: SilverfortMetricsResult) {
  const covPct = raw.protection_pct;
  // KPI thresholds from requirements doc Section 10.4
  const covColor = covPct >= 95 ? "#10b981" : covPct >= 88 ? "#f59e0b" : "#ef4444";
  type BadgeType = "good" | "warning" | "critical" | "info";
  const covBadge: BadgeType = covPct >= 95 ? "good" : covPct >= 88 ? "warning" : "critical";
  const highCritCount = raw.risk_high + raw.risk_critical;

  return [
    // Block 1: KPI Strip
    {
      id: uuidv4(), type: "data", category: 2,
      cardKey: "silverfort_kpi_strip",
      title: "Silverfort — Service Account Protection",
      titleBadge: { label: "MFA & Block Policy Coverage", type: "info" },
      contentType: "metric-list",
      primaryMetric: {
        label: "Protection Coverage",
        value: `${covPct.toFixed(1)}%`,
        valueColor: covColor,
        trend: covPct >= 95 ? "up" : "down",
        trendValue: covPct >= 95 ? "Above 95% target" : `Below 95% target`,
        badge: { label: covPct >= 95 ? "Above Target" : covPct >= 88 ? "Below Target" : "Critical", type: covBadge },
        thresholdText: "Target: 95%",
      },
      metrics: [
        { name: "Unprotected", value: raw.unprotected_count.toLocaleString(), valueColor: "#ef4444" },
        { name: "High / Critical Risk", value: highCritCount.toLocaleString(), valueColor: "#f59e0b" },
        { name: "Open Incidents", value: raw.total_open_incidents.toLocaleString(), valueColor: raw.total_open_incidents > 0 ? "#ef4444" : "#10b981" },
      ],
    },
    // Block 2: SA Footprint
    {
      id: uuidv4(), type: "data", category: 2,
      cardKey: "silverfort_sa_footprint",
      title: "Service Account Footprint",
      titleBadge: { label: "Enterprise Coverage", type: "info" },
      contentType: "multi-field-two-column",
      fields: [
        { label: "Total Service Accounts", value: raw.total_service_accounts.toLocaleString() },
        { label: "Protected (MFA/Block)", value: raw.protected_count.toLocaleString(), type: "good" as const },
        { label: "Unprotected", value: raw.unprotected_count.toLocaleString(), type: raw.unprotected_count > 0 ? "critical" as const : "good" as const },
        { label: "Highly Privileged", value: raw.highly_privileged_count.toLocaleString(), type: raw.highly_privileged_count > 10 ? "warning" as const : "info" as const },
        { label: "Policies Enabled", value: `${raw.policies_enabled} / ${raw.total_policies}` },
        { label: "Categories", value: `M2M: ${raw.category_m2m}, Dormant: ${raw.category_dormant}, Hybrid: ${raw.category_hybrid}` },
      ],
    },
    // Block 3: Protection Status Matrix
    {
      id: uuidv4(), type: "data", category: 2,
      cardKey: "silverfort_status_matrix",
      title: "Protection Status",
      titleBadge: { label: covBadge === "good" ? "Healthy" : covBadge === "warning" ? "Needs Attention" : "Critical", type: covBadge },
      contentType: "operational-metric",
      mainValue: raw.protected_count.toLocaleString(),
      mainValueColor: "#10b981",
      badgeType: covBadge,
      badge: { label: covBadge === "good" ? "Healthy" : covBadge === "warning" ? "Needs Attention" : "Critical" },
      topLabel: "PROTECTED SERVICE ACCOUNTS",
      metrics: (() => {
        // Doc Section 5.3: Protection Status Matrix (6 buckets)
        const notInSf = raw.service_account_rows.filter(r => !r.last_seen || r.last_seen === "Not seen").length;
        const visibleCount = raw.service_account_rows.filter(r => r.last_seen && r.last_seen !== "Not seen" && !r.is_protected).length;
        return [
          { label: "Protected", value: raw.protected_count.toLocaleString(), color: "#10b981" },
          { label: "Visible", value: visibleCount.toLocaleString(), color: "#3b82f6" },
          { label: "High/Critical", value: highCritCount.toLocaleString(), color: "#ef4444" },
          { label: "Unprotected", value: notInSf.toLocaleString(), color: "#94a3b8" },
          { label: "Inactive", value: raw.category_dormant.toLocaleString(), color: "#f59e0b" },
          { label: "Not in CMDB", value: "0", color: "#7c3aed" },
        ];
      })(),
    },
    // Block 4: Coverage Trend Chart
    (() => {
      const trendData = generateSilverfortTrendData(raw);
      return {
        id: uuidv4(), type: "chart", category: 2,
        cardKey: "silverfort_trend_chart",
        title: "Protection Coverage Trend",
        contentType: "chart",
        chartConfig: {
          type: "multi-line-dual-axis",
          leftAxis: { label: "Service Accounts", stacked: true, bars: [
            { key: "protected", label: "Protected", color: "#10b981" },
            { key: "unprotected", label: "Unprotected", color: "#ef4444" },
          ]},
          rightAxis: { label: "Percentage (%)", lines: [
            { key: "coverage", label: "Coverage %", color: "#5b21b6" },
          ]},
          thresholdLines: [
            { value: 95, label: "Coverage Target", color: "#5b21b6", style: "dashed" },
          ],
        },
        tabs: ["Coverage %", "Risk Breakdown", "Incidents"],
        tabData: {
          "Coverage %": trendData.coverage,
          "Risk Breakdown": trendData.risk,
          "Incidents": trendData.incidents,
        },
        data: trendData.coverage,
      };
    })(),
    // Block 5: SA Details Table
    {
      id: uuidv4(), type: "data", category: 2,
      cardKey: "silverfort_sa_table",
      title: "Service Account Details",
      subtitle: `${raw.service_account_rows.length} total service accounts`,
      titleBadge: { label: `${raw.service_account_rows.length} items`, type: raw.unprotected_count > 0 ? "warning" as BadgeType : "info" as BadgeType },
      contentType: "filterable-table",
      filters: (() => {
        // Doc Section 8: derive status for each SA to compute filter counts
        const withStatus = raw.service_account_rows.map(r => {
          let s = "Discovered";
          if (!r.last_seen || r.last_seen === "Not seen") s = "Not in Silverfort";
          else if (r.is_protected) s = "Protected";
          else if (r.account_type === "User") s = "Service Account";
          return { ...r, _status: s };
        });
        return [
          { label: "All", count: withStatus.length },
          { label: "Protected", count: withStatus.filter(r => r._status === "Protected").length },
          { label: "Visible", count: withStatus.filter(r => ["Discovered","Service Account"].includes(r._status)).length },
          { label: "High / Critical Risk", count: withStatus.filter(r => r.risk_level === "high" || r.risk_level === "critical").length },
          { label: "Unprotected", count: withStatus.filter(r => r._status === "Not in Silverfort").length },
          { label: "Inactive", count: withStatus.filter(r => r.category === "dormant").length },
          { label: "Not in CMDB", count: 0 },
        ];
      })(),
      columns: [
        { key: "display_name", label: "Resource / Hostname" },
        { key: "category", label: "Type", render: "badge" },
        { key: "protection_status", label: "Protection Status", render: "badge" },
        { key: "risk_level", label: "Risk Level", render: "badge" },
        { key: "policy_count", label: "policy_count" },
        { key: "last_seen", label: "last_seen", render: "relative-date" },
        { key: "user", label: "last_access_user" },
      ],
      rows: raw.service_account_rows.map(r => {
        let ps = "Discovered";
        if (!r.last_seen || r.last_seen === "Not seen") ps = "Not in Silverfort";
        else if (r.is_protected) ps = "Protected";
        else if (r.account_type === "User") ps = "Service Account";
        return {
        ...r,
        protection_status: ps,
        policy_count: r.is_protected ? 1 : 0,
        user: r.upn || r.display_name,
        is_protected: r.is_protected ? "Yes" : "No",
        auth_count: r.auth_count.toLocaleString(),
        last_seen: r.last_seen || "—",
      };}),
      pagination: { pageSize: 10, enabled: true },
      export: { csv: true },
    },
    // Block 6: Server Protection (CMDB Cross-Reference)
    ...(raw.total_cmdb_servers > 0 ? [{
      cardKey: "silverfort_server_protection",
      title: "Server Protection (CMDB)",
      type: "data" as const,
      data: {
        type: "kpi_strip",
        primary: {
          label: "Servers Monitored",
          value: raw.servers_monitored,
          total: raw.total_cmdb_servers,
          percent: raw.total_cmdb_servers > 0
            ? +((raw.servers_monitored / raw.total_cmdb_servers) * 100).toFixed(1) : 0,
          color: raw.total_cmdb_servers > 0
            ? ((raw.servers_monitored / raw.total_cmdb_servers) >= 0.95 ? "green"
              : (raw.servers_monitored / raw.total_cmdb_servers) >= 0.88 ? "yellow" : "red")
            : "gray",
        },
        secondary: [
          { label: "Not in Silverfort", value: raw.servers_not_in_silverfort },
          { label: "Risk: High/Critical", value: raw.server_risk_high + raw.server_risk_critical },
          { label: "Total CMDB Servers", value: raw.total_cmdb_servers },
        ],
      },
    }] : []),
  ];
}

function buildSilverfortScopeData(raw: SilverfortMetricsResult) {
  const scopes: Record<string, any> = {};
  // "all" scope
  scopes.all = {
    total: raw.total_service_accounts,
    protected: raw.protected_count,
    unprotected: raw.unprotected_count,
    riskLow: raw.risk_low,
    riskMedium: raw.risk_medium,
    riskHigh: raw.risk_high,
    riskCritical: raw.risk_critical,
    highlyPrivileged: raw.highly_privileged_count,
    dormant: raw.category_dormant,
    coveragePercent: raw.protection_pct,
    openIncidents: raw.total_open_incidents,
    // Server compliance (CMDB cross-reference)
    totalServersCmdb: raw.total_cmdb_servers,
    serversMonitored: raw.servers_monitored,
    serversNotInSilverfort: raw.servers_not_in_silverfort,
    serverRiskLow: raw.server_risk_low,
    serverRiskMedium: raw.server_risk_medium,
    serverRiskHigh: raw.server_risk_high,
    serverRiskCritical: raw.server_risk_critical,
  };
  // Per-category scopes
  for (const cat of ["machine_to_machine", "hybrid", "dormant", "scanners"]) {
    const rows = raw.service_account_rows.filter(r => r.category === cat);
    const protectedRows = rows.filter(r => r.is_protected);
    const total = rows.length;
    scopes[cat] = {
      total,
      protected: protectedRows.length,
      unprotected: total - protectedRows.length,
      riskLow: rows.filter(r => r.risk_level === "low").length,
      riskMedium: rows.filter(r => r.risk_level === "medium").length,
      riskHigh: rows.filter(r => r.risk_level === "high").length,
      riskCritical: rows.filter(r => r.risk_level === "critical").length,
      highlyPrivileged: rows.filter(r => r.is_highly_privileged).length,
      dormant: cat === "dormant" ? total : 0,
      coveragePercent: total > 0 ? +((protectedRows.length / total) * 100).toFixed(1) : 0,
      openIncidents: 0,
    };
  }
  return scopes;
}

function generateSilverfortTrendData(raw: SilverfortMetricsResult) {
  const now = new Date();
  const coverageSeries: any[] = [];
  const riskSeries: any[] = [];
  const incidentSeries: any[] = [];

  if (raw.trend_history.length >= 2) {
    // Use real history
    for (const snap of raw.trend_history) {
      const monthLabel = new Date(snap.month + "-15").toLocaleString("default", { month: "short" });
      coverageSeries.push({ month: monthLabel, protected: snap.protected_count, unprotected: snap.unprotected_count, coverage: snap.protection_pct, target95: 95 });
      riskSeries.push({ month: monthLabel, low: snap.risk_low, medium: snap.risk_medium, high: snap.risk_high, critical: snap.risk_critical });
      incidentSeries.push({ month: monthLabel, total: snap.total_open_incidents, critical: snap.incidents_critical, high: snap.incidents_high });
    }
  } else {
    // No history: show current month only — no simulation
    const monthLabel = now.toLocaleString("default", { month: "short" });
    coverageSeries.push({
      month: monthLabel,
      protected: raw.protected_count,
      unprotected: raw.unprotected_count,
      coverage: raw.protection_pct,
      target95: 95,
    });
    riskSeries.push({
      month: monthLabel,
      low: raw.risk_low,
      medium: raw.risk_medium,
      high: raw.risk_high,
      critical: raw.risk_critical,
    });
    incidentSeries.push({
      month: monthLabel,
      total: raw.total_open_incidents,
      critical: raw.incidents_critical,
      high: raw.incidents_high,
    });
  }

  return { coverage: coverageSeries, risk: riskSeries, incidents: incidentSeries };
}

export { buildSilverfortCard, getSilverfortMetrics, buildSilverfortScopeData, generateSilverfortTrendData };

// --------------------------------------------------------------
//  REFERENCE FORMAT HELPERS (UI spec alignment)
//  Converts internal scopeData/trendData → frontend-expected format
// --------------------------------------------------------------

function toRefScopeData(scope: any): any {
  const osDist = scope.osDistribution || {};
  return {
    total: (scope.total || 0).toLocaleString(),
    active: (scope.active || 0).toLocaleString(),
    notInst: `${scope.notInstalled || 0} endpoints`,
    win: osDist.windows || osDist.Windows || 0,
    mac: osDist.macos || osDist.macOS || 0,
    linux: osDist.linux || osDist.Linux || 0,
    none: scope.notInstalled || 0,
    cov: `${(scope.coveragePercent || 0).toFixed(1)}%`,
    covPct: parseFloat((scope.coveragePercent || 0).toFixed(1)),
    ver: `${(scope.compliancePercent || 0).toFixed(1)}%`,
    verPct: parseFloat((scope.compliancePercent || 0).toFixed(1)),
    c: scope.compliant || 0,
    o: scope.outdated || 0,
    ni: scope.notInstalled || 0,
    inactive: scope.inactive || 0,
    stale: scope.stale || 0,
    d: scope.decommissioned || 0,
    nd: scope.noCmdbMatch || 0,
    u: scope.uninstalled || 0,
  };
}

function toRefTrendData(trendDataByScope: Record<string, any>): any {
  const scopes = ["all", "windows", "macos", "linux"];
  const result: any = { overall: {} as any, compliance: {} as any };
  for (const scope of scopes) {
    const scopeTrend = trendDataByScope[scope] || {};
    result.overall[scope] = (scopeTrend.overall || []).map((pt: any) => ({
      month: pt.x,
      compliant: pt.compliant,
      outdated: pt.outdated,
      notInstalled: pt.notInstalled,
      inactive: pt.inactive || 0,
      coveragePct: pt.coverage,
      versionCompliancePct: pt.compliance,
      threshold95: 95,
      threshold90: 90,
    }));
    result.compliance[scope] = (scopeTrend.compliance || []).map((pt: any) => ({
      month: pt.x,
      compliant: pt.compliant,
      outdated: pt.outdated,
      notInstalled: pt.notInstalled,
    }));
  }
  return result;
}

// --------------------------------------------------------------
//  UI CARD MAPPER — UMBRELLA DNS SECURITY
//  Converts 3 MCP Tool outputs → 7 UI blocks
// --------------------------------------------------------------
function buildUmbrellaCard(raw: any) {
  // Use CMDB-based coverage (installed / CMDB total excl kiosk), not Umbrella-only (active/total)
  const coveragePct = raw.cmdb_coverage_pct || raw.coverage_percent || 0;
  const compliancePct = raw.cmdb_compliance_pct || raw.version_compliance_percent || 0;
  const coverageColor = coveragePct >= 95 ? "#10b981" : coveragePct >= 90 ? "#f59e0b" : "#ef4444";
  const complianceColor = compliancePct >= 90 ? "#10b981" : compliancePct >= 87 ? "#f59e0b" : "#ef4444";
  const coverageBadge: BadgeType = coveragePct >= 95 ? "good" : coveragePct >= 90 ? "warning" : "critical";
  const complianceBadge: BadgeType = compliancePct >= 90 ? "good" : compliancePct >= 87 ? "warning" : "critical";

  // Compute OS distribution for footprint block
  const osDist = raw.os_distribution || {};
  const osEntries = Object.entries(osDist).sort((a: any, b: any) => b[1] - a[1]);

  // Build non-compliant device rows from device_rows
  const nonCompliantDevices = (raw.device_rows || []).filter(
    (d: any) => d.status !== "Encrypted" // non-compliant = not in Encrypted (active+compliant) state
  );

  // Derive latest version per OS — start with authoritative source (umbrella_agent_versions table)
  const globalLatest = raw.latest_client_version || "Unknown";
  const latestVersionByOs: Record<string, string> = {};
  if (raw.latest_version_per_os) {
    for (const [os, ver] of Object.entries(raw.latest_version_per_os)) {
      if (ver) latestVersionByOs[os] = ver as string;
    }
  }
  // Enrich with device_rows (won't overwrite authoritative data)
  for (const d of (raw.device_rows || [])) {
    if (d.os && d.client_version && d.client_version !== "--" && d.client_version !== "—") {
      const existing = latestVersionByOs[d.os];
      if (!existing || d.client_version > existing) {
        latestVersionByOs[d.os] = d.client_version;
      }
    }
  }

  // Generate trend data from real DB history
  const trendData = generateUmbrellaTrendData(raw);
  // Generate compliance-only view (subset: no inactive, no lines)
  const complianceViewSeries = trendData.map((pt: any) => ({
    x: pt.x,
    compliant: pt.compliant,
    outdated: pt.outdated,
    notInstalled: pt.notInstalled,
  }));

  // Ground-truth counts from non-compliant devices table (source of truth)
  const umbGt = {
    version_outdated: nonCompliantDevices.filter((d: any) => d.status === "version_outdated" || d.status === "Ver. Outdated").length,
    not_installed: nonCompliantDevices.filter((d: any) => d.status === "not_installed" || d.status === "Not Installed").length,
    inactive: nonCompliantDevices.filter((d: any) => d.status === "inactive").length,
    decommissioned: nonCompliantDevices.filter((d: any) => d.status === "decommissioned").length,
    no_cmdb_match: nonCompliantDevices.filter((d: any) => d.status === "no_cmdb_match").length,
  };
  const umbTotalCmdb = raw.total_cmdb_workstations || raw.cmdb_workstations || 0;
  const umbCoveredCount = Math.max(0, umbTotalCmdb - umbGt.not_installed - umbGt.inactive - umbGt.decommissioned);
  const umbGtCompliant = Math.max(0, umbCoveredCount - umbGt.version_outdated);

  return [
    // ----------------------------------------------------------
    // Block 1: KPI Strip (Coverage, Compliance, Latest Version)
    // ----------------------------------------------------------
    {
      id: uuidv4(),
      type: "data",
      category: 2,
      cardKey: "umbrella_kpi_strip",
      title: "Cisco Umbrella - DNS Security Overview",
      contentType: "metric-list",
      primaryMetric: {
        label: "Endpoint Coverage",
        value: `${coveragePct?.toFixed(1) || 0}%`,
        valueColor: coverageColor,
        trend: coveragePct >= 95 ? "up" : "down",
        trendValue: coveragePct >= 95 ? "Above threshold" : "Below threshold",
      },
      metrics: [
        {
          name: "Version Compliance",
          value: `${compliancePct?.toFixed(1) || 0}%`,
          valueColor: complianceColor,
          trend: compliancePct >= 90 ? "up" : "down",
          trendValue: compliancePct >= 90 ? "Above threshold" : "Below threshold",
        },
        {
          name: "Latest Client Version",
          value: raw.latest_client_version || "Unknown",
          valueColor: "#3b82f6",
        },
        {
          name: "Installed",
          value: `${(raw.total_endpoints || 0).toLocaleString()}`,
          valueColor: "#6b7280",
        },
      ],
    },

    // ----------------------------------------------------------
    // Block 2: Endpoint Footprint
    // ----------------------------------------------------------
    {
      id: uuidv4(),
      type: "data",
      category: 2,
      cardKey: "umbrella_endpoint_footprint",
      title: "Endpoint Footprint",
      titleBadge: { label: "Enterprise Coverage", type: "info" },
      contentType: "multi-field-two-column",
      fields: [
        { label: "Installed", value: (raw.total_endpoints || 0).toLocaleString() },
        { label: "Not Installed", value: (raw.cmdb_not_installed || 0).toLocaleString(), type: (raw.cmdb_not_installed || 0) > 0 ? "critical" as const : "good" as const },
        { label: "Protected", value: (raw.protected_count || 0).toLocaleString(), type: "good" as const },
        { label: "Not Protecting", value: (raw.not_protecting_count || 0).toLocaleString(), type: (raw.not_protecting_count || 0) > 0 ? "warning" as const : "good" as const },
        ...osEntries.slice(0, 4).map(([os, count]: any) => ({
          label: os, value: count.toLocaleString(),
        })),
      ],
    },

    // ----------------------------------------------------------
    // Block 3: Compliance Summary — coverage compliance, ground truth from non-compliant table
    // ----------------------------------------------------------
    {
      id: uuidv4(),
      type: "data",
      category: 2,
      cardKey: "umbrella_compliance_summary",
      title: "Compliance Summary",
      contentType: "operational-metric",
      mainValue: umbCoveredCount.toLocaleString(),
      mainValueColor: coverageColor,
      badgeType: coverageBadge,
      badge: {
        label: coveragePct >= 90 ? "Compliant" : coveragePct >= 87 ? "Needs Attention" : "Non-Compliant",
      },
      topLabel: "COVERED ENDPOINTS",
      metrics: [
        { label: "COMPLIANT", value: umbGtCompliant.toLocaleString(), color: "#10b981" },
        { label: "VER. OUTDATED", value: umbGt.version_outdated.toLocaleString(), color: "#f59e0b" },
        { label: "NOT INSTALLED", value: umbGt.not_installed.toLocaleString(), color: "#ef4444" },
        { label: "INACTIVE", value: umbGt.inactive.toLocaleString(), color: "#94a3b8" },
        { label: "DECOMM.", value: umbGt.decommissioned.toLocaleString(), color: "#1e293b" },
        { label: "NO CMDB MATCH", value: umbGt.no_cmdb_match.toLocaleString(), color: "#7c3aed" },
      ],
    },

    // ----------------------------------------------------------
    // Block 4: Coverage & Compliance Trend Chart (6 months)
    // ----------------------------------------------------------
    {
      id: uuidv4(),
      type: "chart",
      category: 2,
      cardKey: "umbrella_trend_chart",
      title: "Coverage & Compliance Trend - Last 6 Months",
      subtitle: "Current month shows live data from Umbrella API",
      contentType: "chart",
      chartConfig: {
        type: "multi-line-dual-axis",
        leftAxis: { label: "Endpoints", stacked: true, bars: [
          { key: "compliant", label: "Compliant", color: "rgba(13,148,136,0.8)" },
          { key: "outdated", label: "Ver. Outdated", color: "rgba(217,119,6,0.8)" },
          { key: "notInstalled", label: "Not Installed", color: "rgba(225,29,72,0.8)" },
          { key: "inactive", label: "Inactive", color: "rgba(148,163,184,0.8)" },
        ]},
        rightAxis: { label: "Percentage (%)", lines: [
          { key: "coverage", label: "Coverage %", color: "#0369a1" },
          { key: "compliance", label: "Compliance %", color: "#0d9488" },
        ]},
        thresholdLines: [
          { value: 95, label: "Coverage Target", color: "#0369a1", style: "dashed" },
          { value: 90, label: "Compliance Target", color: "#0d9488", style: "dashed" },
        ],
      },
      tabs: ["Overall", "By Compliance Status"],
      tabData: {
        "Overall": trendData,
        "By Compliance Status": complianceViewSeries,
      },
      data: trendData,
    },

    // ----------------------------------------------------------
    // Block 5: Non-Compliant Workstations Table
    // ----------------------------------------------------------
    {
      id: uuidv4(),
      type: "data",
      category: 2,
      cardKey: "umbrella_noncompliant_table",
      title: "Non-Compliant Workstations",
      subtitle: `${nonCompliantDevices.length} total non-compliant workstations`,
      contentType: "filterable-table",
      titleBadge: { label: `${nonCompliantDevices.length} items`, type: nonCompliantDevices.length > 0 ? "warning" as BadgeType : "info" as BadgeType },
      filters: [
        { label: "All", count: nonCompliantDevices.length },
        { label: "Not Installed", count: nonCompliantDevices.filter((d: any) => d.status === "not_installed" || d.status === "Not Installed").length },
        { label: "Ver. Outdated", count: nonCompliantDevices.filter((d: any) => d.status === "version_outdated" || d.status === "Ver. Outdated").length },
        { label: "Inactive", count: nonCompliantDevices.filter((d: any) => d.status === "inactive").length },
        { label: "Decommissioned", count: nonCompliantDevices.filter((d: any) => d.status === "decommissioned").length },
        { label: "No CMDB Match", count: nonCompliantDevices.filter((d: any) => d.status === "no_cmdb_match").length },
      ],
      columns: [
        { key: "name", label: "Computer Name" },
        { key: "os", label: "OS" },
        { key: "status", label: "Status", render: "badge" },
        { key: "client_version", label: "Client Version" },
        { key: "latest_for_os", label: "Latest for OS" },
        { key: "versions_behind", label: "Versions Behind", render: "number" },
        { key: "last_seen", label: "Last Seen", render: "relative-date" },
      ],
      rows: nonCompliantDevices.map((d: any) => {
        const osLatest = d.latest_for_os || latestVersionByOs[d.os] || globalLatest;
        let versionsBehind = "—";
        if (d.versions_behind != null) {
          versionsBehind = d.versions_behind === 0 ? "Current" : `${d.versions_behind}`;
        } else {
          const computed = computeVersionsBehind(d.client_version, osLatest);
          if (computed !== null) {
            versionsBehind = computed === 0 ? "Current" : `${computed}`;
          } else if (d.client_version && osLatest && d.client_version !== osLatest && d.client_version !== "--" && d.client_version !== "—") {
            versionsBehind = "Outdated";
          }
        }
        const lastSeenRaw = (d.last_sync && d.last_sync !== "—" && d.last_sync !== "--") ? d.last_sync.substring(0, 10) : null;
        let lastSeenDisplay = lastSeenRaw || "—";
        if (lastSeenRaw) {
          const parsedDate = new Date(lastSeenRaw);
          const daysDiff = Math.floor((Date.now() - parsedDate.getTime()) / 86400000);
          if (!isNaN(daysDiff) && daysDiff >= 0 && daysDiff <= 365) {
            lastSeenDisplay = `${lastSeenRaw} (${daysDiff}d ago)`;
          }
        }
        return {
          name: d.name || "Unknown",
          os: d.os || "Unknown",
          department: d.department || "—",
          status: d.status || "Unknown",
          client_version: d.client_version || "--",
          latest_for_os: osLatest,
          versions_behind: versionsBehind,
          last_seen: lastSeenDisplay,
        };
      }),
      pagination: { pageSize: 10, enabled: true },
      export: { csv: true },
    },

    // ----------------------------------------------------------
    // Block 6: Security Posture (enriched with SWG breakdown, drift, staleness)
    // ----------------------------------------------------------
    {
      id: uuidv4(),
      type: "data",
      category: 2,
      cardKey: "umbrella_security_posture",
      title: "Security Posture",
      contentType: "metric-list",
      primaryMetric: {
        label: "SWG Coverage",
        value: `${raw.swg_coverage_percent?.toFixed(1) || 0}%`,
        valueColor: raw.swg_coverage_percent >= 90 ? "#10b981" : raw.swg_coverage_percent >= 80 ? "#f59e0b" : "#ef4444",
      },
      metrics: [
        { name: "SWG Protected", value: (raw.swg_distribution?.protected || raw.swg_protected_endpoints || 0).toLocaleString() },
        { name: "SWG Off", value: (raw.swg_distribution?.off || 0).toLocaleString(), valueColor: (raw.swg_distribution?.off || 0) > 0 ? "#f59e0b" : "#6b7280" },
        { name: "SWG N/A", value: (raw.swg_distribution?.na || 0).toLocaleString() },
        { name: "Protection Drift", value: (raw.protection_lost_count || 0).toLocaleString(), valueColor: (raw.protection_lost_count || 0) > 0 ? "#ef4444" : "#6b7280" },
        { name: "Stale >30d", value: (raw.staleness_distribution?.stale_over_30d || 0).toLocaleString(), valueColor: (raw.staleness_distribution?.stale_over_30d || 0) > 0 ? "#f59e0b" : "#6b7280" },
        { name: "Synced <24h", value: (raw.staleness_distribution?.last_24h || 0).toLocaleString() },
        { name: "Protected Networks", value: (raw.protected_networks || 0).toLocaleString() },
        { name: "Security Categories", value: (raw.security_categories_count || 0).toLocaleString() },
        { name: "Content Categories", value: (raw.content_categories_count || 0).toLocaleString() },
      ],
    },

    // ----------------------------------------------------------
    // Block 7: Destination Lists (all 25 — block + allow + policy, with filter tabs)
    // ----------------------------------------------------------
    (() => {
      const allRows = raw.threat_rows || [];
      const blockCount = allRows.filter((t: any) => t.list_type === "block").length;
      const allowCount = allRows.filter((t: any) => t.list_type === "allow").length;
      const policyCount = allRows.filter((t: any) => t.list_type === "policy").length;
      return {
        id: uuidv4(),
        type: "data",
        category: 2,
        cardKey: "umbrella_threat_intelligence",
        title: "Destination Lists",
        contentType: "filterable-table",
        filters: [
          { label: "All", count: allRows.length },
          { label: "Block", count: blockCount },
          { label: "Allow", count: allowCount },
          { label: "Policy", count: policyCount },
        ],
        columns: [
          { key: "list_name", label: "List Name" },
          { key: "list_type", label: "Type", render: "badge" },
          { key: "destination_count", label: "Destinations" },
          { key: "domain_count", label: "Domains" },
          { key: "url_count", label: "URLs" },
          { key: "ip_count", label: "IPs" },
          { key: "is_global", label: "Global" },
        ],
        rows: allRows.map((t: any) => ({
          list_name: t.list_name || "Unknown",
          list_type: (t.list_type || "policy").charAt(0).toUpperCase() + (t.list_type || "policy").slice(1),
          destination_count: typeof t.destination_count === "number" ? t.destination_count.toLocaleString() : "—",
          domain_count: typeof t.domain_count === "number" ? t.domain_count.toLocaleString() : "—",
          url_count: typeof t.url_count === "number" ? t.url_count.toLocaleString() : "—",
          ip_count: typeof t.ip_count === "number" ? t.ip_count.toLocaleString() : "—",
          is_global: t.is_global || "No",
        })),
        pagination: { pageSize: 10, enabled: true },
        export: { csv: true },
      };
    })(),
  ];
}

// Helper: Generate 6-month trend data for coverage & compliance chart
// Produces trend data from real compliance_trend DB history
function generateUmbrellaTrendData(raw: any) {
  const months: any[] = [];
  const now = new Date();
  const trend = raw.compliance_trend || [];

  // Use REAL history only — no simulation
  if (trend.length > 0) {
    const sorted = [...trend].sort((a: any, b: any) => (a.month || "").localeCompare(b.month || ""));
    for (const h of sorted) {
      const d = new Date(h.month + "-01");
      const monthLabel = d.toLocaleString("en-US", { month: "short" });
      months.push({
        x: monthLabel,
        coverage: h.coverage_pct || 0,
        compliance: h.compliance_pct || 0,
        compliant: h.compliant || 0,
        outdated: h.outdated || 0,
        notInstalled: h.not_installed || 0,
        inactive: h.inactive || 0,
      });
    }
  }

  // Append current month live data if not already in history
  const currentMonth = now.toISOString().slice(0, 7);
  const hasCurrentMonth = trend.some((h: any) => h.month?.startsWith(currentMonth));
  if (!hasCurrentMonth) {
    const monthLabel = now.toLocaleString("en-US", { month: "short" });
    months.push({
      x: monthLabel,
      coverage: raw.coverage_percent || 0,
      compliance: raw.version_compliance_percent || 0,
      compliant: raw.compliant_count || 0,
      outdated: raw.outdated_count || 0,
      notInstalled: raw.not_installed || 0,
      inactive: raw.inactive_endpoints || 0,
    });
  }

  return months;
}

// Helper: Build per-OS scope data for frontend scope selector
function buildPerOsScopeData(raw: any) {
  const deviceRows = raw.device_rows || [];
  const osDist = raw.os_distribution || {};
  const scopes: Record<string, any> = {};

  // "all" scope = CMDB-based compliance values (patched with ground-truth later)
  scopes.all = {
    total: raw.total_cmdb_workstations || 0,
    active: (raw.total_cmdb_workstations || 0) - (raw.cmdb_not_installed || 0),
    notInstalled: raw.cmdb_not_installed || 0,
    compliant: raw.cmdb_compliant || 0,
    outdated: raw.cmdb_outdated || 0,
    inactive: raw.cmdb_classification?.count_off || 0,
    decommissioned: raw.cmdb_classification?.count_decommissioned || raw.decommissioned_count || 0,
    noCmdbMatch: raw.cmdb_classification?.count_cmdb_mismatch || raw.no_cmdb_match_count || 0,
    stale: raw.stale_count || 0,
    coveragePercent: raw.cmdb_coverage_pct || 0,
    compliancePercent: raw.cmdb_compliance_pct || 0,
    osDistribution: osDist,
  };

  // Per-OS scopes: derive from device_rows grouping
  for (const osName of ["Windows", "macOS", "Linux"]) {
    const osKey = osName.toLowerCase().replace("macos", "macos");
    const osTotal = osDist[osName] || 0;
    const osDevices = deviceRows.filter((d: any) => d.os === osName);
    const osNotInstalled = osDevices.filter((d: any) => d.status === "not_installed" || d.status === "Not Installed").length;
    const osActive = Math.max(0, osTotal - osNotInstalled);
    const osOutdated = osDevices.filter((d: any) => d.status === "version_outdated" || d.status === "Ver. Outdated").length;
    const osInactive = osDevices.filter((d: any) => d.status === "inactive" || d.status === "Inactive").length;
    const osCompliant = Math.max(0, osActive - osOutdated - osInactive);
    const totalEp = Math.max(raw.total_endpoints, 1);

    scopes[osKey] = {
      total: osTotal,
      active: osActive,
      notInstalled: osNotInstalled,
      compliant: osCompliant,
      outdated: osOutdated,
      inactive: osInactive,
      decommissioned: Math.round((raw.decommissioned_count || 0) * osTotal / totalEp),
      noCmdbMatch: Math.round((raw.no_cmdb_match_count || 0) * osTotal / totalEp),
      coveragePercent: osTotal > 0 ? +((osActive / osTotal) * 100).toFixed(1) : 0,
      compliancePercent: osActive > 0 ? +((osCompliant / osActive) * 100).toFixed(1) : 0,
      osDistribution: { [osName]: osTotal },
    };
  }
  return scopes;
}

// Helper: Generate multi-view trend data (overall + compliance) for a given scope
function generateUmbrellaTrendDataMultiView(scopeValues: {
  compliant: number; outdated: number; notInstalled: number; inactive: number;
  coveragePercent: number; compliancePercent: number; total: number;
}, complianceTrend?: Array<any>) {
  const now = new Date();
  const overallSeries: any[] = [];
  const complianceSeries: any[] = [];

  // Use REAL history data only — no simulation
  if (complianceTrend && complianceTrend.length > 0) {
    const sorted = [...complianceTrend].sort((a, b) => a.month.localeCompare(b.month));
    for (const h of sorted) {
      const d = new Date(h.month + "-01");
      const monthLabel = d.toLocaleString("en-US", { month: "short" });
      overallSeries.push({
        x: monthLabel,
        coverage: h.coverage_pct || 0,
        compliance: h.compliance_pct || 0,
        compliant: h.compliant || 0,
        outdated: h.outdated || 0,
        notInstalled: h.not_installed || 0,
        inactive: h.inactive || 0,
      });
      complianceSeries.push({
        x: monthLabel,
        compliant: h.compliant || 0,
        outdated: h.outdated || 0,
        notInstalled: h.not_installed || 0,
      });
    }
  }

  // Append current month live data if not already in history
  const currentMonth = now.toISOString().slice(0, 7);
  const hasCurrentMonth = complianceTrend?.some(h => h.month?.startsWith(currentMonth));
  if (!hasCurrentMonth) {
    const monthLabel = now.toLocaleString("en-US", { month: "short" });
    overallSeries.push({
      x: monthLabel,
      coverage: scopeValues.coveragePercent,
      compliance: scopeValues.compliancePercent,
      compliant: scopeValues.compliant,
      outdated: scopeValues.outdated,
      notInstalled: scopeValues.notInstalled,
      inactive: scopeValues.inactive,
    });
    complianceSeries.push({
      x: monthLabel,
      compliant: scopeValues.compliant,
      outdated: scopeValues.outdated,
      notInstalled: scopeValues.notInstalled,
    });
  }

  return { overall: overallSeries, compliance: complianceSeries };
}

export { buildUmbrellaCard, getUmbrellaMetrics, buildPerOsScopeData, generateUmbrellaTrendDataMultiView };

// ====================================================================
//  PART 2B — VULNERABILITY METRICS (Direct DB → UI CARD)
// ====================================================================

// --------------------------------------------------------------
//  FETCH VULNERABILITY METRICS FROM DATABASE
//  Returns platform overview, severity breakdown, aging data, trends
// --------------------------------------------------------------
async function getVulnerabilityMetrics(platform: string = "all", vulnerabilityType: string = "all", hostedAt: string = "all", severity: string = "all", aging: string = "all"): Promise<VulnerabilityMetricsResult> {
  try {
    console.log(`[getVulnerabilityMetrics] Fetching vulnerability data for platform: ${platform}, vulnerabilityType: ${vulnerabilityType}, hostedAt: ${hostedAt}, severity: ${severity}, aging: ${aging}`);
    const client = getVulnerabilityMetricsClient();
    const result = await client.getVulnerabilityMetrics(platform, vulnerabilityType, false, hostedAt, severity, aging);
    console.log(`[getVulnerabilityMetrics] Retrieved ${result.summary.totalOpen} total vulnerabilities`);
    return result;
  } catch (err: any) {
    console.error(`[getVulnerabilityMetrics] Error:`, err);
    return {
      platformOverview: {
        platformName: platform,
        totalInstances: 0,
        enterpriseFootprintPercent: 0,
        criticalApplications: 0,
        hostingLocations: []
      },
      summary: {
        totalOpen: 0,
        trendVsLastMonth: 0,
        trendDirection: "stable",
        severityBreakdown: { critical: 0, high: 0, medium: 0, low: 0, none: 0, total: 0 },
        zeroDay: 0
      },
      agingBreakdown: [],
      trends: [],
      vulnerabilitiesByLocation: [],
      vulnerabilityDetails: {
        threat: "",
        remediation_notes: "",
        vulnerable_asset_summary: "",
        is_os_supported: false
      },
      applicationDataClassification: {
        data_classification: "Not Classified"
      },
      extendedInsights: {
        zeroDayRisk: {
          zero_day_count: 0,
          is_os_supported_false_count: 0,
          is_model_supported_false_count: 0,
          is_reopened_count: 0,
          confirmed_type_count: 0,
          potential_type_count: 0
        },
        hostingEnvironment: {
          aws_count: 0,
          onprem_count: 0,
          other_cloud_count: 0,
          unique_aws_accounts: 0,
          top_aws_accounts: []
        },
        trackingMethod: {
          agent_tracked_count: 0,
          ip_tracked_count: 0,
          library_tracked_count: 0,
          os_tracked_count: 0,
          file_path_tracked_count: 0
        },
        patchExemption: {
          exempt_from_patch_count: 0,
          ignored_count: 0,
          disabled_count: 0
        },
        remediationVelocity: {
          avg_remediation_days: 0,
          avg_critical_remediation_days: 0,
          avg_high_remediation_days: 0,
          fixed_last_30_days: 0,
          fixed_last_90_days: 0,
          remediation_rate_per_month: 0
        },
        businessImpact: {
          tier1_apps_affected: 0,
          tier2_apps_affected: 0,
          total_apps_affected: 0,
          top_affected_app: "Unknown",
          top_affected_app_vuln_count: 0
        },
        cveData: {
          unique_cve_count: 0,
          top_cves: []
        }
      },
      error: err.message
    };
  }
}

// --------------------------------------------------------------
//  UI CARD MAPPER — VULNERABILITY DASHBOARD
//  Builds the Platform Vulnerability Dashboard UI blocks
//  Format matches the frontend's vulnerabilityMetricsMock.ts structure
// --------------------------------------------------------------
function buildVulnerabilityCard(vulnData: VulnerabilityMetricsResult, platform: string = "all") {
  const { platformOverview, summary, agingBreakdown, trends, vulnerabilitiesByLocation, latestDataDate } = vulnData;
  const { severityBreakdown } = summary;

  // Get actual zero-day count from database (details->>'is_zero_day' = 'true')
  const zeroDay = summary.zeroDay;

  // Get aging bucket data safely
  const aging0_60 = agingBreakdown.find(a => a.label === "0-60 Days") || { total: 0, critical: 0, high: 0, medium: 0, low: 0, trend: "stable" as const, trendPercent: 0 };
  const aging60_90 = agingBreakdown.find(a => a.label === "60-90 Days") || { total: 0, critical: 0, high: 0, medium: 0, low: 0, trend: "stable" as const, trendPercent: 0 };
  const aging90Plus = agingBreakdown.find(a => a.label === "90+ Days") || { total: 0, critical: 0, high: 0, medium: 0, low: 0, trend: "stable" as const, trendPercent: 0 };

  // Determine status labels based on aging data
  const getAgingStatus = (index: number) => {
    if (index === 0) return { color: "#22c55e", label: "On Track" };
    if (index === 1) return { color: "#f97316", label: "At Risk" };
    return { color: "#dc2626", label: "Critical" };
  };

  // Build trend series data in the format expected by VulnerabilityTrendsChart
  // Includes flow metrics (newDiscovered, fixedClosed, netOpen) for mathematical proof
  const trendSeries = trends.map(t => {
    // Calculate total open for this month
    const totalOpen = t.critical_0_60 + t.critical_60_90 + t.critical_90_plus +
                      t.high_0_60 + t.high_60_90 + t.high_90_plus +
                      t.medium_0_60 + t.medium_60_90 + t.medium_90_plus +
                      t.low_0_60 + t.low_60_90 + t.low_90_plus;

    return {
      month: t.period,
      isPredicted: t.isPredicted || false,
      // Existing stacked bar data (unchanged)
      'Critical: 0-60 days': t.critical_0_60,
      'Critical: 60-90 days': t.critical_60_90,
      'Critical: 90+ days': t.critical_90_plus,
      'High: 0-60 days': t.high_0_60,
      'High: 60-90 days': t.high_60_90,
      'High: 90+ days': t.high_90_plus,
      'Medium: 0-60 days': t.medium_0_60,
      'Medium: 60-90 days': t.medium_60_90,
      'Medium: 90+ days': t.medium_90_plus,
      // New vulnerabilities by severity (for stacked bar display)
      'New Critical': t.newCritical,
      'New High': t.newHigh,
      'New Medium': t.newMedium,
      // Fixed vulnerabilities by severity
      'Fixed Critical': t.fixedCritical,
      'Fixed High': t.fixedHigh,
      'Fixed Medium': t.fixedMedium,
      // Flow metrics for mathematical proof (can be shown in tooltip or legend)
      totalOpen,
      openAtStart: t.openAtStart,  // Previous month's totalOpen (for Monthly Flow table)
      newDiscovered: t.newDiscovered,
      fixedClosed: t.fixedClosed,
      netChange: t.netChange,  // newDiscovered - fixedClosed
    };
  });

  console.log(`[buildVulnerabilityCard] Trends from DB: ${trends.length} months, trendSeries: ${trendSeries.length} items`);
  if (trendSeries.length > 0) {
    console.log(`[buildVulnerabilityCard] First trend point:`, JSON.stringify(trendSeries[0]));
  } else {
    console.log(`[buildVulnerabilityCard] WARNING: No trend data available from database`);
  }

  // Get date range for trends
  const firstTrend = trends[0];
  const lastTrend = trends[trends.length - 1];
  const historicalStart = firstTrend ? `${firstTrend.period}, ${new Date(firstTrend.date).getFullYear()}` : "N/A";
  const currentDateStr = new Date().toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  const forecastEnd = lastTrend ? `${lastTrend.period}, ${new Date(lastTrend.date).getFullYear()}` : "N/A";

  return [
    // ----------------------------------------------------------
    // Row 1: Platform Overview (left half) - matches mock format
    // Note: Platform Overview does NOT get a cardKey as it's informational only
    // ----------------------------------------------------------
    {
      id: uuidv4(),
      type: "data",
      category: 1,
      title: "Platform Overview",
      subtitle: platformOverview.platformName,
      contentType: "multi-field-two-column",
      fields: [
        { label: "Total Instances", value: platformOverview.totalInstances.toLocaleString() },
        { label: "Enterprise Footprint", value: `${platformOverview.enterpriseFootprintPercent}%` },
        { label: "Critical Applications", value: platformOverview.criticalApplications.toLocaleString(), type: "danger" },
        { label: "End of Support", value: "N/A" },
      ],
      hostingLocations: platformOverview.hostingLocations.slice(0, 4).map(loc => ({
        name: loc.location,
        count: loc.count
      }))
    },

    // ----------------------------------------------------------
    // Row 1: Current Vulnerability Summary (right half) - matches mock format
    // ----------------------------------------------------------
    {
      id: uuidv4(),
      type: "data",
      category: 1,
      cardKey: "vulnerability_summary",
      title: "Current Vulnerability Summary",
      contentType: "severity-matrix",
      totalLabel: "Total Open Vulnerabilities",
      totalVulnerabilities: summary.totalOpen,
      // Backward compatibility: keep showAsOfToday for existing frontend
      showAsOfToday: true,
      // New field: actual latest updated_at date from vulnerability_findings table
      // Format: "AS OF Jan 26, 2026"
      asOfDate: latestDataDate
        ? `AS OF ${new Date(latestDataDate).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }).toUpperCase()}`
        : `AS OF ${new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }).toUpperCase()}`,
      trend: {
        value: summary.trendVsLastMonth,
        label: "vs last month",
        isPositive: summary.trendDirection === "up"
      },
      severityBoxes: [
        { label: "Zero Day", count: zeroDay, color: "#7c3aed" },
        { label: "Critical", count: severityBreakdown.critical, color: "#dc2626" },
        { label: "High", count: severityBreakdown.high, color: "#f59e0b" }
      ]
    },

    // ----------------------------------------------------------
    // Row 2: Vulnerabilities by Hosting Location (Stacked Bar Chart)
    // Shows vulnerability distribution across hosting locations, stacked by severity
    // ----------------------------------------------------------
    {
      id: uuidv4(),
      type: "chart",
      category: 2,
      cardKey: "vulnerability_location",
      title: "Vulnerabilities by Hosting Location",
      contentType: "chart",
      graphType: "stacked-bar",
      data: {
        categories: vulnerabilitiesByLocation.map(loc => loc.location),
        series: [
          { name: "Critical", color: "#dc2626", data: vulnerabilitiesByLocation.map(loc => loc.critical) },
          { name: "High", color: "#f59e0b", data: vulnerabilitiesByLocation.map(loc => loc.high) },
          { name: "Medium", color: "#3b82f6", data: vulnerabilitiesByLocation.map(loc => loc.medium) },
          { name: "Low", color: "#22c55e", data: vulnerabilitiesByLocation.map(loc => loc.low) },
          { name: "None", color: "#6b7280", data: vulnerabilitiesByLocation.map(loc => loc.none) }
        ]
      }
    },

    // ----------------------------------------------------------
    // Row 2: Vulnerabilities by Aging (Stacked Bar Chart) - matches mock format
    // ----------------------------------------------------------
    {
      id: uuidv4(),
      type: "chart",
      category: 2,
      cardKey: "vulnerability_aging",
      title: "Vulnerabilities by Aging",
      contentType: "chart",
      graphType: "stacked-bar",
      data: {
        categories: ["0-60 Days", "60-90 Days", "90+ Days"],
        series: [
          { name: "Critical", color: "#dc2626", data: [aging0_60.critical, aging60_90.critical, aging90Plus.critical] },
          { name: "High", color: "#f59e0b", data: [aging0_60.high, aging60_90.high, aging90Plus.high] },
          { name: "Medium", color: "#3b82f6", data: [aging0_60.medium, aging60_90.medium, aging90Plus.medium] },
          { name: "Low", color: "#22c55e", data: [aging0_60.low, aging60_90.low, aging90Plus.low] }
        ]
      }
    },

    // ----------------------------------------------------------
    // Row 3: Vulnerability Trends by Criticality & Age - matches mock format
    // ----------------------------------------------------------
    {
      id: uuidv4(),
      type: "chart",
      category: 3,
      cardKey: "vulnerability_trends",
      title: "Vulnerability Trends by Criticality & Age",
      contentType: "chart",
      graphType: "vulnerability-trends",
      data: {
        historicalStart,
        currentDate: currentDateStr,
        forecastEnd,
        series: trendSeries
      }
    },

    // ----------------------------------------------------------
    // Row 4: Aging Deep Dive Cards (3 cards) - matches mock format
    // ----------------------------------------------------------
    {
      id: uuidv4(),
      type: "data",
      category: 4,
      cardKey: "vulnerability_aging_0_60",
      title: "0-60 Days Old",
      contentType: "aging-metric",
      agingRange: "0-60",
      totalCount: aging0_60.total,
      statusColor: getAgingStatus(0).color,
      statusLabel: getAgingStatus(0).label,
      breakdown: [
        { label: "Critical", value: aging0_60.critical, color: "#dc2626" },
        { label: "High", value: aging0_60.high, color: "#f59e0b" },
        { label: "Medium", value: aging0_60.medium, color: "#3b82f6" },
        { label: "Low", value: aging0_60.low, color: "#22c55e" }
      ],
      trend: {
        direction: aging0_60.trend,
        percentage: aging0_60.trendPercent,
        label: "vs last month"
      }
    },
    {
      id: uuidv4(),
      type: "data",
      category: 4,
      cardKey: "vulnerability_aging_60_90",
      title: "60-90 Days Old",
      contentType: "aging-metric",
      agingRange: "60-90",
      totalCount: aging60_90.total,
      statusColor: getAgingStatus(1).color,
      statusLabel: getAgingStatus(1).label,
      breakdown: [
        { label: "Critical", value: aging60_90.critical, color: "#dc2626" },
        { label: "High", value: aging60_90.high, color: "#f59e0b" },
        { label: "Medium", value: aging60_90.medium, color: "#3b82f6" },
        { label: "Low", value: aging60_90.low, color: "#22c55e" }
      ],
      trend: {
        direction: aging60_90.trend,
        percentage: aging60_90.trendPercent,
        label: "vs last month"
      }
    },
    {
      id: uuidv4(),
      type: "data",
      category: 4,
      cardKey: "vulnerability_aging_90_plus",
      title: "90+ Days Old",
      contentType: "aging-metric",
      agingRange: "90+",
      totalCount: aging90Plus.total,
      statusColor: getAgingStatus(2).color,
      statusLabel: getAgingStatus(2).label,
      breakdown: [
        { label: "Critical", value: aging90Plus.critical, color: "#dc2626" },
        { label: "High", value: aging90Plus.high, color: "#f59e0b" },
        { label: "Medium", value: aging90Plus.medium, color: "#3b82f6" },
        { label: "Low", value: aging90Plus.low, color: "#22c55e" }
      ],
      trend: {
        direction: aging90Plus.trend,
        percentage: aging90Plus.trendPercent,
        label: "vs last month"
      }
    }
  ];
}

export { buildVulnerabilityCard, getVulnerabilityMetrics };

// ====================================================================
//  PART 3 — CODE QUALITY (MCP SONAR → UI CARD)
// ====================================================================

// --------------------------------------------------------------
//  UI CARD MAPPER — CODE QUALITY
//  Converts Live Sonar Output → EXACT codeQualityResponse UI block
// --------------------------------------------------------------

function numericRatingToGrade(rating: number | null): string | null {
  if (rating == null) return null;
  const r = Math.round(rating);
  return ({ 1: 'A', 2: 'B', 3: 'C', 4: 'D', 5: 'E' } as Record<number, string>)[r] || null;
}

function buildCodeQualityCard(
  code: any,
  cmdb: any,
  projectName: string,
  sprintMetrics?: CodeQualityMetricsResult,
  perSprintCoverage?: { sprint_name: string; coverage: number | null }[],
  snykSprintMetrics?: { sprint_name: string; blocker: number; critical: number; high: number; others: number; blocker_critical_0_60: number; blocker_critical_60_90: number; blocker_critical_90_plus: number; high_0_60: number; high_60_90: number; high_90_plus: number; others_0_60: number; others_60_90: number; others_90_plus: number }[],
  perSprintRatings?: { sprint_name: string; reliability_rating: number | null; maintainability_rating: number | null; coverage: number | null; duplicated_lines_density: number | null }[],
) {
  // All metrics come from MCP server (no direct SonarQube API calls)
  const overallRating = code.overall_quality_rating || "NA";
  const critical = code.critical_vulnerabilities ?? "NA";
  const high = code.high_vulnerabilities ?? "NA";
  // ========================================================================
  // ALL METRICS FROM MCP SERVER ONLY (v2/chat streaming API)
  // No fallbacks to direct SonarQube API - ensures consistency with left side
  // ========================================================================

  // Coverage from MCP
  const coverage = code.code_coverage && code.code_coverage !== "NA"
    ? code.code_coverage
    : "NA";

  // Bugs from MCP
  const bugs = code.bugs !== undefined && code.bugs !== "NA" && code.bugs !== null
    ? Number(code.bugs)
    : 0;

  // Code Smells from MCP
  const codeSmells = code.code_smells !== undefined && code.code_smells !== "NA"
    ? Number(code.code_smells)
    : 0;

  // Duplicated Lines Density from MCP
  const duplicatedLinesDensity = code.duplicated_lines_density && code.duplicated_lines_density !== "NA"
    ? code.duplicated_lines_density
    : "NA";

  // Reliability Rating from MCP (check multiple field names)
  const reliabilityRating = code.reliability_rating || code.w_reliability_rating || "NA";

  // Maintainability Rating from MCP (check multiple field names)
  const maintainabilityRating = code.maintainability_rating || code.w_maintainability_rating || code.w_sqale_rating || "NA";

  // Technical Debt from MCP
  const technicalDebt = code.technical_debt && code.technical_debt !== "NA"
    ? code.technical_debt
    : "NA";

  // Duplicated Lines from MCP
  const duplicatedLines = code.duplicated_lines !== undefined && code.duplicated_lines !== "NA"
    ? Number(code.duplicated_lines)
    : 0;

  // Duplicated Blocks from MCP
  const duplicatedBlocks = code.duplicated_blocks !== undefined && code.duplicated_blocks !== "NA"
    ? Number(code.duplicated_blocks)
    : 0;

  // Lines of Code (ncloc) from MCP
  const ncloc = code.ncloc !== undefined && code.ncloc !== "NA"
    ? Number(code.ncloc)
    : 0;

  // Debug logging
  console.log(`[buildCodeQualityCard] ALL VALUES FROM MCP SERVER:`);
  console.log(`  coverage: ${coverage}`);
  console.log(`  bugs: ${bugs}`);
  console.log(`  codeSmells: ${codeSmells}`);
  console.log(`  duplicatedLinesDensity: ${duplicatedLinesDensity}`);
  console.log(`  reliabilityRating: ${reliabilityRating}`);
  console.log(`  maintainabilityRating: ${maintainabilityRating}`);
  console.log(`  technicalDebt: ${technicalDebt}`);
  console.log(`  duplicatedLines: ${duplicatedLines}`);
  console.log(`  duplicatedBlocks: ${duplicatedBlocks}`);
  console.log(`  ncloc: ${ncloc}`);

  // --- Compute trending from perSprintRatings (current vs avg of last 2 sprints) ---
  let coverageTrend: { arrow: string; color: string; description: string } | null = null;
  let reliabilityTrend: { arrow: string; color: string; description: string } | null = null;
  let maintainabilityTrend: { arrow: string; color: string; description: string } | null = null;
  let duplicationTrend: { arrow: string; color: string; description: string } | null = null;

  if (perSprintRatings && perSprintRatings.length >= 2) {
    // Apply carry-forward: fill null sprints with the last known value (matches chart display)
    const carried = perSprintRatings.map(s => ({ ...s }));
    let lastRel: number | null = null, lastMaint: number | null = null;
    let lastCov: number | null = null, lastDup: number | null = null;
    for (const s of carried) {
      if (s.reliability_rating != null) lastRel = s.reliability_rating; else s.reliability_rating = lastRel;
      if (s.maintainability_rating != null) lastMaint = s.maintainability_rating; else s.maintainability_rating = lastMaint;
      if (s.coverage != null) lastCov = s.coverage; else s.coverage = lastCov;
      if (s.duplicated_lines_density != null) lastDup = s.duplicated_lines_density; else s.duplicated_lines_density = lastDup;
    }

    // Filter to sprints that have at least one non-null value (after carry-forward)
    const withData = carried.filter(s =>
      s.reliability_rating != null || s.maintainability_rating != null ||
      s.coverage != null || s.duplicated_lines_density != null
    );

    const curr = withData.length >= 2 ? withData[withData.length - 1]! : null;
    const prev1 = withData.length >= 2 ? withData[withData.length - 2]! : null;
    const prev2 = withData.length >= 3 ? withData[withData.length - 3]! : null;
    const trendLabel = "vs last 2 sprints";

    // Helper: average of prev1 and prev2 (or just prev1 if only 2 sprints available)
    const avgPrev = (field: string): number | null => {
      const v1 = prev1 ? (prev1 as any)[field] : null;
      const v2 = prev2 ? (prev2 as any)[field] : null;
      if (v1 != null && v2 != null) return (v1 + v2) / 2;
      if (v1 != null) return v1;
      return null;
    };

    if (curr && prev1) {
      // Coverage: higher = better
      const prevCoverage = avgPrev("coverage");
      if (curr.coverage != null && prevCoverage != null) {
        const diff = curr.coverage - prevCoverage;
        const arrow = diff > 0.5 ? "up" : diff < -0.5 ? "down" : "stable";
        const color = arrow === "up" ? "#10b981" : arrow === "down" ? "#ef4444" : "#64748b";
        coverageTrend = { arrow, color, description: `${diff >= 0 ? "+" : ""}${diff.toFixed(1)}% ${trendLabel}` };
      }

      // Reliability: lower numeric = better (inverted)
      const prevReliability = avgPrev("reliability_rating");
      if (curr.reliability_rating != null && prevReliability != null) {
        const diff = curr.reliability_rating - prevReliability;
        const currGrade = numericRatingToGrade(curr.reliability_rating) || "?";
        const prevGrade = numericRatingToGrade(Math.round(prevReliability)) || "?";
        // If both round to same letter grade, show "stable" — avoids "Declined from C" when current is also C
        const arrow = currGrade === prevGrade ? "stable" : diff < -0.3 ? "up" : diff > 0.3 ? "down" : "stable";
        const color = arrow === "up" ? "#10b981" : arrow === "down" ? "#ef4444" : "#64748b";
        const desc = arrow === "stable" ? `Stable at ${currGrade}` : `${arrow === "up" ? "Improved" : "Declined"} from ${prevGrade} ${trendLabel}`;
        reliabilityTrend = { arrow, color, description: desc };
      }

      // Maintainability: lower numeric = better (inverted)
      const prevMaintainability = avgPrev("maintainability_rating");
      if (curr.maintainability_rating != null && prevMaintainability != null) {
        const diff = curr.maintainability_rating - prevMaintainability;
        const currGrade = numericRatingToGrade(curr.maintainability_rating) || "?";
        const prevGrade = numericRatingToGrade(Math.round(prevMaintainability)) || "?";
        // If both round to same letter grade, show "stable" — avoids misleading trend text
        const arrow = currGrade === prevGrade ? "stable" : diff < -0.3 ? "up" : diff > 0.3 ? "down" : "stable";
        const color = arrow === "up" ? "#10b981" : arrow === "down" ? "#ef4444" : "#64748b";
        const desc = arrow === "stable" ? `Stable at ${currGrade}` : `${arrow === "up" ? "Improved" : "Declined"} from ${prevGrade} ${trendLabel}`;
        maintainabilityTrend = { arrow, color, description: desc };
      }

      // Duplication: lower = better (inverted)
      const prevDuplication = avgPrev("duplicated_lines_density");
      if (curr.duplicated_lines_density != null && prevDuplication != null) {
        const diff = curr.duplicated_lines_density - prevDuplication;
        const arrow = diff < -0.1 ? "up" : diff > 0.1 ? "down" : "stable";
        const color = arrow === "up" ? "#10b981" : arrow === "down" ? "#ef4444" : "#64748b";
        duplicationTrend = { arrow, color, description: `${diff >= 0 ? "+" : ""}${diff.toFixed(1)}% ${trendLabel}` };
      }
    }
  }

  // --- Compute vulnerability trends from sprintMetrics (current vs avg of last 2 sprints) ---
  let overallRatingTrend: { arrow: string; color: string; description: string } | null = null;
  let criticalBlockerTrend: { arrow: string; color: string; description: string } | null = null;
  let highVulnTrend: { arrow: string; color: string; description: string } | null = null;

  if (sprintMetrics?.sprintMetrics && sprintMetrics.sprintMetrics.length >= 2) {
    const sprints = sprintMetrics.sprintMetrics;
    const currSprint = sprints[sprints.length - 1]!;
    const prev1Sprint = sprints[sprints.length - 2]!;
    const prev2Sprint = sprints.length >= 3 ? sprints[sprints.length - 3]! : null;
    const vulnTrendLabel = "vs last 2 sprints";

    // Critical+Blocker vulnerabilities: lower = better
    const prev1CB = (prev1Sprint.blocker_vulnerabilities || 0) + (prev1Sprint.critical_vulnerabilities || 0);
    const prev2CB = prev2Sprint ? (prev2Sprint.blocker_vulnerabilities || 0) + (prev2Sprint.critical_vulnerabilities || 0) : null;
    const prevAvgCB = prev2CB != null ? (prev1CB + prev2CB) / 2 : prev1CB;
    const currCB = (currSprint.blocker_vulnerabilities || 0) + (currSprint.critical_vulnerabilities || 0);
    const cbDiff = currCB - prevAvgCB;
    {
      const arrow = cbDiff < 0 ? "up" : cbDiff > 0 ? "down" : "stable";
      const color = arrow === "up" ? "#10b981" : arrow === "down" ? "#ef4444" : "#64748b";
      criticalBlockerTrend = { arrow, color, description: `${cbDiff >= 0 ? "+" : ""}${Math.round(cbDiff)} ${vulnTrendLabel}` };
    }

    // High vulnerabilities: lower = better
    const prev1High = prev1Sprint.high_vulnerabilities || 0;
    const prev2High = prev2Sprint ? (prev2Sprint.high_vulnerabilities || 0) : null;
    const prevAvgHigh = prev2High != null ? (prev1High + prev2High) / 2 : prev1High;
    const currHigh = currSprint.high_vulnerabilities || 0;
    const highDiff = currHigh - prevAvgHigh;
    {
      const arrow = highDiff < 0 ? "up" : highDiff > 0 ? "down" : "stable";
      const color = arrow === "up" ? "#10b981" : arrow === "down" ? "#ef4444" : "#64748b";
      highVulnTrend = { arrow, color, description: `${highDiff >= 0 ? "+" : ""}${Math.round(highDiff)} ${vulnTrendLabel}` };
    }
  }

  // Overall rating trend (uses worst-grade logic matching the value computation)
  // Must include coverage — same as getWorstGrade([maintainability, coverage, reliability]) in getCodeQuality()
  // NOTE: perSprintRatings.coverage may be null even when coverage exists — merge from perSprintCoverage
  if (perSprintRatings && perSprintRatings.length >= 2) {
    // Build coverage lookup from perSprintCoverage (more reliable source)
    const covLookup: Record<string, number | null> = {};
    if (perSprintCoverage) {
      for (const c of perSprintCoverage) {
        if (c.coverage != null) covLookup[c.sprint_name] = c.coverage;
      }
    }

    // Parse current coverage from code.code_coverage (e.g. "0.0%" or "85.3%") as final fallback
    let currentCoverageNum: number | null = null;
    if (coverage && coverage !== "NA") {
      const parsed = parseFloat(coverage);
      if (!isNaN(parsed)) currentCoverageNum = parsed;
    }

    // Apply carry-forward for overall rating (same as metric trends above)
    const carriedForRating = perSprintRatings.map(s => ({
      ...s,
      // Merge coverage: prefer perSprintCoverage, fallback to perSprintRatings
      coverage: covLookup[s.sprint_name] ?? s.coverage,
    }));
    let lastRelR: number | null = null, lastMaintR: number | null = null, lastCov: number | null = null;
    for (const s of carriedForRating) {
      if (s.reliability_rating != null) lastRelR = s.reliability_rating; else s.reliability_rating = lastRelR;
      if (s.maintainability_rating != null) lastMaintR = s.maintainability_rating; else s.maintainability_rating = lastMaintR;
      if (s.coverage != null) lastCov = s.coverage; else s.coverage = lastCov;
    }
    // Final fallback: if coverage is STILL null for all sprints, use current coverage value
    // This happens for ecommerce projects where per-sprint coverage records don't exist
    if (currentCoverageNum != null && carriedForRating.every(s => s.coverage == null)) {
      for (const s of carriedForRating) {
        s.coverage = currentCoverageNum;
      }
    }
    const withRating = carriedForRating.filter(s => s.reliability_rating != null && s.maintainability_rating != null);
    if (withRating.length >= 2) {
      const overallTrendLabel = "vs last 2 sprints";

      // Helper: compute overall grade for a sprint using worst-grade (same as value computation)
      const gradeToStatus: Record<string, string> = { 'A': 'Green', 'B': 'Yellow', 'C': 'Yellow', 'D': 'Red', 'E': 'Red' };
      const statusToGradeTrend: Record<string, string> = { 'Green': 'A', 'Yellow': 'B', 'Red': 'C', 'NA': 'NA' };
      const ratingReverse: Record<number, string> = { 1: 'A', 2: 'B', 3: 'C', 4: 'D', 5: 'E' };

      const sprintOverallGrade = (s: typeof withRating[0]): string => {
        const relStatus = s.reliability_rating != null ? (gradeToStatus[ratingReverse[Math.round(s.reliability_rating)] || ''] || 'NA') : 'NA';
        const maintStatus = s.maintainability_rating != null ? (gradeToStatus[ratingReverse[Math.round(s.maintainability_rating)] || ''] || 'NA') : 'NA';
        let covStatus = 'NA';
        if (s.coverage != null) {
          if (s.coverage >= 85) covStatus = 'Green';
          else if (s.coverage >= 50) covStatus = 'Yellow';
          else covStatus = 'Red';
        }
        const worst = getWorstGrade([relStatus, maintStatus, covStatus]);
        return statusToGradeTrend[worst] || 'NA';
      };

      const currR = withRating[withRating.length - 1]!;
      const prev1R = withRating[withRating.length - 2]!;
      const prev2R = withRating.length >= 3 ? withRating[withRating.length - 3]! : null;

      const currGrade = sprintOverallGrade(currR);
      const prev1Grade = sprintOverallGrade(prev1R);
      const prev2Grade = prev2R ? sprintOverallGrade(prev2R) : null;

      // Compare using grade ordering: A=1, B=2, C=3, NA=4 (lower is better)
      const gradeOrder: Record<string, number> = { 'A': 1, 'B': 2, 'C': 3, 'NA': 4 };
      const currOrd = gradeOrder[currGrade] ?? 4;
      const prev1Ord = gradeOrder[prev1Grade] ?? 4;
      const prev2Ord = prev2Grade != null ? (gradeOrder[prev2Grade] ?? 4) : null;
      const prevOrd = prev2Ord != null ? (prev1Ord + prev2Ord) / 2 : prev1Ord;

      const diff = currOrd - prevOrd;
      const arrow = diff < -0.3 ? "up" : diff > 0.3 ? "down" : "stable";
      const color = arrow === "up" ? "#10b981" : arrow === "down" ? "#ef4444" : "#64748b";
      const prevGradeLabel = prev2Grade != null
        ? (prev1Grade === prev2Grade ? prev1Grade : `${prev2Grade}/${prev1Grade}`)
        : prev1Grade;
      const desc = arrow === "stable" ? `Stable at ${currGrade}` : `${arrow === "up" ? "Improved" : "Declined"} from ${prevGradeLabel} ${overallTrendLabel}`;
      overallRatingTrend = { arrow, color, description: desc };
    }
  }

  // ✅ FIX: Handle CMDB errors gracefully - show informative message instead of "NA"
  const cmdbHasError = cmdb?.error;
  const cmdbErrorMsg = cmdbHasError ? `Not available (${cmdb.error})` : null;

  const {
    application_owner,
    business_owner,
    install_status,
    data_hosting,
    business_criticality,
    data_classification,
  } = cmdbHasError ? {} : cmdb;

  // Determine badge types using centralized config (see cardRatingConfig.ts)
  const coverageBadgeType = getCodeCoverageBadgeType(coverage);
  const reliabilityBadgeType = getCodeReliabilityBadgeType(reliabilityRating);
  const maintainabilityBadgeType = getCodeMaintainabilityBadgeType(maintainabilityRating);
  const duplicatedBadgeType = getDuplicatedLinesBadgeType(duplicatedLinesDensity);
  const overallRatingBadgeType = getOverallQualityRatingBadgeType(overallRating);

  const criticalityType = business_criticality?.toUpperCase().includes("CRITICAL") ? "critical" : "good";
  const classificationType = "info";

  return [
    // ----------------------------------------------------------
    // Application Info block (dynamic from CMDB)
    // ----------------------------------------------------------
    {
      id: uuidv4(),
      type: "data",
      category: 2,
      title: `Application Information - ${toTitleCase(projectName)}`,
      contentType: "multi-field-two-column",
      fields: [
        { label: "Application Owner", value: cmdbErrorMsg || application_owner || "NA" },
        {
          label: "Business Criticality",
          value: cmdbErrorMsg || business_criticality || "NA",
          type: business_criticality ? criticalityType : undefined,
        },
        { label: "Business Owner", value: cmdbErrorMsg || business_owner || "NA" },
        {
          label: "Data Classification",
          value: cmdbErrorMsg || data_classification || "NA",
          type: data_classification ? classificationType : undefined,
        },
        { label: "Install Status", value: cmdbErrorMsg || install_status || "NA" },
        { label: "Data Hosting", value: cmdbErrorMsg || data_hosting || "NA" },
      ],
    },

    // ----------------------------------------------------------
    // Code Quality Metrics block (ALL DYNAMIC)
    // ----------------------------------------------------------
    {
      id: uuidv4(),
      cardKey: "code_quality_metrics",
      type: "data",
      category: 2,
      title: "Code Quality Metrics",
      contentType: "metric-list",
      primaryMetric: {
        label: "Overall Quality Rating",
        value: overallRating,
        valueColor: getRatingColor(overallRatingBadgeType),
        ...(overallRatingTrend ? { trend: { arrow: overallRatingTrend.arrow, color: overallRatingTrend.color, description: overallRatingTrend.description } } : {}),
      },
      metrics: [
        {
          name: "Critical Vulnerabilities", value: `${critical}`, valueColor: "#991b1b",
          ...(criticalBlockerTrend ? { trend: { arrow: criticalBlockerTrend.arrow, color: criticalBlockerTrend.color, description: criticalBlockerTrend.description } } : {}),
        },
        {
          name: "High Vulnerabilities",
          value: `${high}`,
          valueColor: "#f59e0b",
          ...(highVulnTrend ? { trend: { arrow: highVulnTrend.arrow, color: highVulnTrend.color, description: highVulnTrend.description } } : {}),
        },
        {
          name: "Code Coverage", value: coverage, valueColor: getRatingColor(coverageBadgeType),
          ...(coverageTrend ? { trend: { arrow: coverageTrend.arrow, color: coverageTrend.color, description: coverageTrend.description } } : {}),
        },
      ],
    },

    // ----------------------------------------------------------
    // Trend Chart - DYNAMIC: Using real sprint data from database
    // Shows last 6 sprints with 4 severity lines: Blocker, Critical, High, Others
    // Only shown when there's meaningful data (at least one non-zero value)
    // ----------------------------------------------------------
    ...((() => {
      const hasSprintData = sprintMetrics?.sprintMetrics && sprintMetrics.sprintMetrics.length > 0;
      const hasNonZeroSonar = hasSprintData && sprintMetrics.sprintMetrics.some(
        (sprint) =>
          (sprint.blocker_vulnerabilities || 0) > 0 ||
          (sprint.critical_vulnerabilities || 0) > 0 ||
          (sprint.high_vulnerabilities || 0) > 0 ||
          (sprint.others_vulnerabilities || 0) > 0
      );
      const hasAnySnykData = snykSprintMetrics && snykSprintMetrics.length > 0 && snykSprintMetrics.some(
        (s: any) => (s.blocker || 0) + (s.critical || 0) + (s.high || 0) + (s.others || 0) > 0
      );
      const hasRatingsData = perSprintRatings && perSprintRatings.length > 0;
      const hasCoverageSprintData = perSprintCoverage && perSprintCoverage.some((sc: any) => sc.coverage != null && sc.coverage > 0);
      // Hide chart only if ALL data sources are empty
      if (!hasNonZeroSonar && !hasAnySnykData && !hasRatingsData && !hasCoverageSprintData) {
        return [];
      }

      // Build coverage lookup map from per-sprint coverage data
      // Carry forward: if a sprint has no coverage data, use the previous sprint's value
      const coverageMap = new Map<string, number | null>();
      if (perSprintCoverage && perSprintCoverage.length > 0) {
        let lastKnownCoverage: number | null = null;
        for (const sc of perSprintCoverage) {
          if (sc.coverage != null) {
            lastKnownCoverage = sc.coverage;
          }
          coverageMap.set(sc.sprint_name, lastKnownCoverage);
        }
      }

      // Check if we have any non-null coverage data
      const hasCoverageData = perSprintCoverage && perSprintCoverage.some(sc => sc.coverage != null);

      // Build SonarQube tab data (grouped-stacked-bar: 3 severity groups × 3 aging stacks)
      // Follows same pattern as defects grouped-stacked-bar for UI component reuse
      // Guard: only build if sprintMetrics exists (project may have Snyk but no SonarQube)
      const sonarqubeTab: any = hasSprintData ? {
        key: "sonarqube",
        label: "SonarQube — Code Vulnerabilities",
        xAxisLabel: "Sprint",
        yAxisLabel: "Vulnerabilities Count",
        ...(hasCoverageData ? { yAxisRightLabel: "Code Coverage (%)" } : {}),
        data: {
          series: sprintMetrics!.sprintMetrics.map((sprint) => {
            const point: any = {
              x: sprint.sprint_name,
              // Flat keys for grouped-stacked-bar (matches defects pattern)
              // Critical group (stacked by aging)
              'Critical: 0-60 days': sprint.blocker_critical_0_60 || 0,
              'Critical: 60-90 days': sprint.blocker_critical_60_90 || 0,
              'Critical: 90+ days': sprint.blocker_critical_90_plus || 0,
              // High group (stacked by aging)
              'High: 0-60 days': sprint.high_0_60 || 0,
              'High: 60-90 days': sprint.high_60_90 || 0,
              'High: 90+ days': sprint.high_90_plus || 0,
              // Others group (stacked by aging)
              'Others: 0-60 days': sprint.others_0_60 || 0,
              'Others: 60-90 days': sprint.others_60_90 || 0,
              'Others: 90+ days': sprint.others_90_plus || 0,
            };
            // Add coverage if we have per-sprint data
            if (hasCoverageData) {
              point.coverage = coverageMap.get(sprint.sprint_name) ?? null;
            }
            return point;
          }),
          lines: [
            // Critical bar (stacked) - red gradient: light → dark by aging
            { key: "Critical: 0-60 days", name: "Critical: 0-60 days", color: "#fca5a5", stackId: "critical", yAxisId: "left", chartType: "bar" },
            { key: "Critical: 60-90 days", name: "Critical: 60-90 days", color: "#ef4444", stackId: "critical", yAxisId: "left", chartType: "bar" },
            { key: "Critical: 90+ days", name: "Critical: 90+ days", color: "#991b1b", stackId: "critical", yAxisId: "left", chartType: "bar" },
            // High bar (stacked) - amber/orange gradient: light → dark by aging
            { key: "High: 0-60 days", name: "High: 0-60 days", color: "#fde68a", stackId: "high", yAxisId: "left", chartType: "bar" },
            { key: "High: 60-90 days", name: "High: 60-90 days", color: "#f59e0b", stackId: "high", yAxisId: "left", chartType: "bar" },
            { key: "High: 90+ days", name: "High: 90+ days", color: "#b45309", stackId: "high", yAxisId: "left", chartType: "bar" },
            // Others bar (stacked) - blue gradient: light → dark by aging
            { key: "Others: 0-60 days", name: "Others: 0-60 days", color: "#bfdbfe", stackId: "others", yAxisId: "left", chartType: "bar" },
            { key: "Others: 60-90 days", name: "Others: 60-90 days", color: "#3b82f6", stackId: "others", yAxisId: "left", chartType: "bar" },
            { key: "Others: 90+ days", name: "Others: 90+ days", color: "#1e40af", stackId: "others", yAxisId: "left", chartType: "bar" },
            // Coverage line (unchanged)
            ...(hasCoverageData ? [{
              key: "coverage", name: "Code Coverage (%)", color: "#10b981", yAxisId: "right", chartType: "line",
            }] : []),
          ],
        },
      } : null;

      // Build Snyk tab data (library vulnerabilities)
      const hasSnykData = snykSprintMetrics && snykSprintMetrics.length > 0 &&
        snykSprintMetrics.some(s => s.blocker > 0 || s.critical > 0 || s.high > 0 || s.others > 0);

      const tabs = sonarqubeTab ? [sonarqubeTab] : [];

      if (hasSnykData) {
        // Snyk tab: same grouped-stacked-bar pattern as SonarQube for consistency
        const snykTab = {
          key: "snyk",
          label: "Snyk — Library Vulnerabilities",
          xAxisLabel: "Sprint",
          yAxisLabel: "Library Vulnerabilities",
          data: {
            series: snykSprintMetrics!.map((sprint) => ({
              x: sprint.sprint_name,
              // Flat keys for grouped-stacked-bar (matches defects pattern)
              // Critical group (stacked by aging)
              'Critical: 0-60 days': sprint.blocker_critical_0_60 || 0,
              'Critical: 60-90 days': sprint.blocker_critical_60_90 || 0,
              'Critical: 90+ days': sprint.blocker_critical_90_plus || 0,
              // High group (stacked by aging)
              'High: 0-60 days': sprint.high_0_60 || 0,
              'High: 60-90 days': sprint.high_60_90 || 0,
              'High: 90+ days': sprint.high_90_plus || 0,
              // Others group (stacked by aging)
              'Others: 0-60 days': sprint.others_0_60 || 0,
              'Others: 60-90 days': sprint.others_60_90 || 0,
              'Others: 90+ days': sprint.others_90_plus || 0,
            })),
            lines: [
              // Critical bar (stacked) - red gradient: light → dark by aging
              { key: "Critical: 0-60 days", name: "Critical: 0-60 days", color: "#fca5a5", stackId: "critical", yAxisId: "left", chartType: "bar" },
              { key: "Critical: 60-90 days", name: "Critical: 60-90 days", color: "#ef4444", stackId: "critical", yAxisId: "left", chartType: "bar" },
              { key: "Critical: 90+ days", name: "Critical: 90+ days", color: "#991b1b", stackId: "critical", yAxisId: "left", chartType: "bar" },
              // High bar (stacked) - amber/orange gradient: light → dark by aging
              { key: "High: 0-60 days", name: "High: 0-60 days", color: "#fde68a", stackId: "high", yAxisId: "left", chartType: "bar" },
              { key: "High: 60-90 days", name: "High: 60-90 days", color: "#f59e0b", stackId: "high", yAxisId: "left", chartType: "bar" },
              { key: "High: 90+ days", name: "High: 90+ days", color: "#b45309", stackId: "high", yAxisId: "left", chartType: "bar" },
              // Others bar (stacked) - blue gradient: light → dark by aging
              { key: "Others: 0-60 days", name: "Others: 0-60 days", color: "#bfdbfe", stackId: "others", yAxisId: "left", chartType: "bar" },
              { key: "Others: 60-90 days", name: "Others: 60-90 days", color: "#3b82f6", stackId: "others", yAxisId: "left", chartType: "bar" },
              { key: "Others: 90+ days", name: "Others: 90+ days", color: "#1e40af", stackId: "others", yAxisId: "left", chartType: "bar" },
            ],
          },
        };
        tabs.push(snykTab);
      }

      // Reliability & Maintainability grade tab
      const hasGradeData = perSprintRatings && perSprintRatings.length > 0 &&
        perSprintRatings.some(s => s.reliability_rating != null || s.maintainability_rating != null);

      if (hasGradeData) {
        // Carry forward: if a sprint has no data, use the previous sprint's value
        let lastReliability: number | null = null;
        let lastMaintainability: number | null = null;
        const gradeSeries = perSprintRatings!.map(s => {
          if (s.reliability_rating != null) lastReliability = Math.round(6 - s.reliability_rating);
          if (s.maintainability_rating != null) lastMaintainability = Math.round(6 - s.maintainability_rating);
          return {
            x: s.sprint_name,
            reliability: lastReliability,
            maintainability: lastMaintainability,
          };
        });

        tabs.push({
          key: "grade",
          label: "Reliability & Maintainability",
          xAxisLabel: "Sprint",
          yAxisLabel: "Grade",
          yAxisTicks: [
            { value: 1, label: "E" },
            { value: 2, label: "D" },
            { value: 3, label: "C" },
            { value: 4, label: "B" },
            { value: 5, label: "A" },
          ],
          yAxisMin: 0,
          yAxisMax: 6,
          data: {
            series: gradeSeries,
            lines: [
              { key: "reliability", name: "Reliability Grade", color: "#10b981", yAxisId: "left", chartType: "line" },
              { key: "maintainability", name: "Maintainability Grade", color: "#f59e0b", yAxisId: "left", chartType: "line" },
            ],
          },
        });
      }

      return [{
        id: uuidv4(),
        cardKey: "code_quality_chart",
        type: "chart",
        category: 1,
        title: "Code Quality Trends - Last 6 Sprints",
        subtitle: "Vulnerabilities by Severity",
        contentType: "tabbed-chart",
        graphType: "mixed",
        tabs,
      }];
    })()),

    // ----------------------------------------------------------
    // Code Coverage block (DYNAMIC) - With data from SonarQube API
    // ----------------------------------------------------------
    {
      id: uuidv4(),
      cardKey: "code_coverage",
      type: "data",
      category: 4,
      title: "Code Coverage",
      contentType: "operational-metric",
      mainValue: coverage,
      mainValueColor: getRatingColor(coverageBadgeType),
      badge: { label: getCodeCoverageLabel(coverageBadgeType) },
      badgeType: coverageBadgeType,
      ...(coverageTrend ? { trend: { arrow: coverageTrend.arrow, color: coverageTrend.color, description: coverageTrend.description } } : {}),
      metrics: [
        { label: "TARGET", value: "85%" },
        { label: "LINES OF CODE", value: ncloc > 0 ? ncloc.toLocaleString() : "0" },
      ],
    },

    // ----------------------------------------------------------
    // Code Reliability — DYNAMIC with data from SonarQube API
    // Uses GOOD / NEEDS IMPROVEMENT / POOR labels (no EXCELLENT)
    // ----------------------------------------------------------
    {
      id: uuidv4(),
      cardKey: "code_reliability",
      type: "data",
      category: 4,
      title: "Code Reliability",
      contentType: "operational-metric",
      mainValue: reliabilityRating,
      mainValueColor: getRatingColor(reliabilityBadgeType),
      badge: { label: getCodeReliabilityLabel(reliabilityBadgeType) },
      badgeType: reliabilityBadgeType,
      ...(reliabilityTrend ? { trend: { arrow: reliabilityTrend.arrow, color: reliabilityTrend.color, description: reliabilityTrend.description } } : {}),
      metrics: [
        { label: "BUGS", value: `${bugs}` },
        { label: "RELIABILITY RATING", value: reliabilityRating },
      ],
    },

    // ----------------------------------------------------------
    // Code Maintainability — DYNAMIC with data from SonarQube API
    // Uses GOOD / NEEDS IMPROVEMENT / POOR labels
    // ----------------------------------------------------------
    {
      id: uuidv4(),
      cardKey: "code_maintainability",
      type: "data",
      category: 4,
      title: "Code Maintainability",
      contentType: "operational-metric",
      mainValue: maintainabilityRating,
      mainValueColor: getRatingColor(maintainabilityBadgeType),
      badge: { label: getCodeMaintainabilityLabel(maintainabilityBadgeType) },
      badgeType: maintainabilityBadgeType,
      ...(maintainabilityTrend ? { trend: { arrow: maintainabilityTrend.arrow, color: maintainabilityTrend.color, description: maintainabilityTrend.description } } : {}),
      metrics: [
        { label: "TECHNICAL DEBT", value: technicalDebt },
        { label: "CODE SMELLS", value: typeof codeSmells === "number" ? codeSmells.toLocaleString() : `${codeSmells}` },
      ],
    },

    // ----------------------------------------------------------
    // Duplicated Lines — DYNAMIC with data from SonarQube API
    // Uses GOOD / NEEDS IMPROVEMENT / POOR labels with consistent colors
    // ----------------------------------------------------------
    {
      id: uuidv4(),
      cardKey: "code_duplication",
      type: "data",
      category: 4,
      title: "Duplicated Lines",
      contentType: "operational-metric",
      mainValue: duplicatedLinesDensity,
      mainValueColor: getRatingColor(duplicatedBadgeType),
      badge: { label: getDuplicatedLinesLabel(duplicatedBadgeType) },
      badgeType: duplicatedBadgeType,
      ...(duplicationTrend ? { trend: { arrow: duplicationTrend.arrow, color: duplicationTrend.color, description: duplicationTrend.description } } : {}),
      metrics: [
        { label: "DUPLICATED LINES", value: duplicatedLines > 0 ? duplicatedLines.toLocaleString() : "0" },
        { label: "DUPLICATED BLOCKS", value: `${duplicatedBlocks}` },
      ],
    },
  ];
}

// --------------------------------------------------------------
//  FETCH RAW SONAR METRICS FROM MCP (ALL METRICS)
//  MIGRATION: Uses SQL Agent tool with 3 mode calls instead of 3 legacy API tools
//  Modes: issues, vulnerabilities, ratings
// --------------------------------------------------------------
async function getCodeQuality(projectName: string, toolsMap: any) {
  try {
    // SQL Agent tool (single tool replaces 3 legacy tools)
    const sonarSqlAgentTool =
      toolsMap["demo_sonar_query_sonarqube_natural_language"] ||
      toolsMap["sonar_query_sonarqube_natural_language"] ||
      toolsMap["demo_query_sonarqube_natural_language"] ||
      toolsMap["query_sonarqube_natural_language"];

    if (!sonarSqlAgentTool) {
      console.warn("[getCodeQuality] SonarQube SQL Agent tool not found");
      return { error: "SonarQube SQL Agent tool missing" };
    }

    console.log(`[getCodeQuality] Using SQL Agent for ${projectName} with 3 mode calls`);

    // 1. RATINGS mode - replaces get_metric_rating_for_projects
    // Returns: reliability_rating, security_rating, maintainability_rating, coverage, duplicated_lines_density
    const ratingsResp = await executeMCPToolWithTimeout(
      'sonar_sql_agent_ratings',
      sonarSqlAgentTool.execute({
        context: {
          input_data: {
            query: `code quality ratings for ${projectName}`,
            project_id: projectName,
            mode: "ratings"
          }
        }
      })
    );

    const metricsData = (
      (ratingsResp as any)?.structuredContent?.data?.issueCount?.total_count_dict ||
      (ratingsResp as any)?.data?.issueCount?.total_count_dict ||
      {}
    ) as Record<string, any>;

    // 2. VULNERABILITIES mode - replaces get_code_vulnerabilities_for_projects
    // Returns: critical_issues, high_issues, medium_issues, low_issues, total_issues
    const vulnResp = await executeMCPToolWithTimeout(
      'sonar_sql_agent_vulnerabilities',
      sonarSqlAgentTool.execute({
        context: {
          input_data: {
            query: `code vulnerabilities for ${projectName}`,
            project_id: projectName,
            mode: "vulnerabilities"
          }
        }
      })
    );

    const vulnData = (
      (vulnResp as any)?.structuredContent?.data?.issueCount?.total_count_dict ||
      (vulnResp as any)?.data?.issueCount?.total_count_dict ||
      {}
    ) as Record<string, number>;

    // 3. ISSUES mode - replaces get_code_issues_for_projects
    // Returns: bugs, code_smells, ncloc, reliability_rating
    let issuesData: Record<string, number> = {};
    try {
      const issuesResp = await executeMCPToolWithTimeout(
        'sonar_sql_agent_issues',
        sonarSqlAgentTool.execute({
          context: {
            input_data: {
              query: `bugs and code smells for ${projectName}`,
              project_id: projectName,
              mode: "issues"
            }
          }
        })
      );
      issuesData = (
        (issuesResp as any)?.structuredContent?.data?.issueCount?.total_count_dict ||
        (issuesResp as any)?.data?.issueCount?.total_count_dict ||
        {}
      ) as Record<string, number>;
    } catch (e) {
      console.warn("[getCodeQuality] Could not fetch code issues:", e);
    }

    // Extract all metrics
    // Critical/Blocker defects: bugs only (from issuesData)
    const criticalDefects =
      ((issuesData as any).blocker || 0) +
      ((issuesData as any).critical || 0) +
      ((issuesData as any)["CRITICAL"] || 0) +
      ((issuesData as any)["BLOCKER"] || 0);

    // High severity defects: bugs only (from issuesData)
    const highSeverityDefects =
      ((issuesData as any).major || 0) +
      ((issuesData as any)["MAJOR"] || 0);

    const ratings = { A: 1, B: 2, C: 3, D: 4, E: 5 };
    const reverse = Object.fromEntries(
      Object.entries(ratings).map(([k, v]) => [v, k])
    );

    const reliability = metricsData.w_reliability_rating;
    const security = metricsData.w_security_rating;
    const maintainability = metricsData.w_maintainability_rating;
    const coverage = metricsData.coverage ?? null;
    const codeSmells = metricsData.code_smells ?? null;
    const duplicatedLinesDensity = metricsData.duplicated_lines_density ?? null;
    const ncloc = metricsData.ncloc ?? null; // Lines of code from MCP server

    // New metrics from MCP server (added to aggregation)
    const bugsFromMetrics = metricsData.bugs ?? null; // Bugs count from metrics API
    const technicalDebt = metricsData.technical_debt ?? null; // Technical debt in days (e.g., "123.4 days")
    const duplicatedLines = metricsData.duplicated_lines ?? null; // Raw count of duplicated lines
    const duplicatedBlocks = metricsData.duplicated_blocks ?? null; // Count of duplicated blocks

    console.log(`[getCodeQuality] MCP metricsData:`, JSON.stringify(metricsData));
    console.log(`[getCodeQuality] ncloc from MCP: ${ncloc}, coverage: ${coverage}, code_smells: ${codeSmells}`);
    console.log(`[getCodeQuality] NEW METRICS - bugs: ${bugsFromMetrics}, technical_debt: ${technicalDebt}, duplicated_lines: ${duplicatedLines}, duplicated_blocks: ${duplicatedBlocks}`);
    console.log(`[getCodeQuality] issuesData:`, JSON.stringify(issuesData));

    // Bugs: prefer from metrics API (aggregated sum), then issues API
    // bugsFromMetrics is the sum of all bugs across all projects from SonarQube metrics
    const bugsFromIssues =
      ((issuesData as any).blocker || 0) +
      ((issuesData as any).critical || 0) +
      ((issuesData as any).major || 0) +
      ((issuesData as any).minor || 0);

    const totalFromIssues = (issuesData as any).total || 0;

    // Prefer bugs from metrics API (aggregated), then from issues API
    const bugs = bugsFromMetrics != null ? bugsFromMetrics : (bugsFromIssues > 0 ? bugsFromIssues : (totalFromIssues > 0 ? totalFromIssues : null));

    console.log(`[getCodeQuality] bugs: ${bugs} (bugsFromMetrics=${bugsFromMetrics}, bugsFromIssues=${bugsFromIssues}, totalFromIssues=${totalFromIssues})`);

    // Calculate overall rating using getWorstGrade (same as handler_reports.ts)
    // Convert letter grades (A-E) to status colors (Green/Yellow/Red)
    const gradeToStatus: Record<string, string> = {
      'A': 'Green', 'B': 'Yellow', 'C': 'Yellow', 'D': 'Red', 'E': 'Red', 'Unknown': 'NA'
    };
    const statusToGrade: Record<string, string> = {
      'Green': 'A', 'Yellow': 'B', 'Red': 'C', 'Unknown': 'NA', 'NA': 'NA'
    };

    // Convert ratings to status colors (security not included - it has its own separate grade)
    const reliabilityStatus = reliability ? gradeToStatus[reverse[Math.round(
      typeof reliability === "string" ? ratings[reliability as keyof typeof ratings] : reliability
    )] as string] || 'NA' : 'NA';
    const maintainabilityStatus = maintainability ? gradeToStatus[reverse[Math.round(
      typeof maintainability === "string" ? ratings[maintainability as keyof typeof ratings] : maintainability
    )] as string] || 'NA' : 'NA';

    // Convert coverage to status (same thresholds as handler_reports.ts lines 1010-1013)
    let coverageStatus = 'NA';
    if (coverage != null) {
      const coverageNum = Number(coverage);
      if (coverageNum >= 85) coverageStatus = 'Green';
      else if (coverageNum >= 50) coverageStatus = 'Yellow';
      else coverageStatus = 'Red';
    }

    // Use getWorstGrade to get overall status (same as handler_reports.ts line 1222)
    const overallStatus = getWorstGrade([
      maintainabilityStatus,
      coverageStatus,  // sonarUnitTestRating in handler_reports.ts is coverage-based
      reliabilityStatus,
    ]);

    // Convert back to letter grade
    const overallRating = statusToGrade[overallStatus] || 'NA';

    // Convert ratings to letter grades
    const reliabilityGrade = reliability
      ? reverse[
          Math.round(
            typeof reliability === "string"
              ? ratings[reliability as keyof typeof ratings]
              : reliability
          )
        ]
      : null;

    return {
      overall_quality_rating: overallRating || "NA",
      critical_vulnerabilities: criticalDefects,
      high_vulnerabilities: highSeverityDefects,
      code_coverage: coverage != null ? `${Number(coverage).toFixed(1)}%` : "NA",
      last_analysis: "recent",
      // Additional metrics
      code_smells: codeSmells ?? "NA",
      duplicated_lines_density:
        duplicatedLinesDensity != null
          ? `${Number(duplicatedLinesDensity).toFixed(1)}%`
          : "NA",
      bugs: bugs ?? "NA",
      ncloc: ncloc ?? "NA", // Lines of code from MCP server
      reliability_rating: reliabilityGrade || "NA",
      maintainability_rating: maintainability
        ? reverse[
            Math.round(
              typeof maintainability === "string"
                ? ratings[maintainability as keyof typeof ratings]
                : maintainability
            )
          ]
        : "NA",
      // New fields from MCP server aggregation
      technical_debt: technicalDebt ?? "NA",
      duplicated_lines: duplicatedLines ?? "NA",
      duplicated_blocks: duplicatedBlocks ?? "NA",
      // Also include weighted ratings for fallback
      w_reliability_rating: reliability ?? "NA",
      w_maintainability_rating: maintainability ?? "NA",
      w_sqale_rating: metricsData.w_sqale_rating ?? "NA",
    };
  } catch (err: any) {
    return { error: err.message };
  }
}

// --------------------------------------------------------------
//  FETCH CODE QUALITY SPRINT METRICS — DIRECT DB QUERIES
//  Uses CodeQualityMetricsClient for sprint-based coverage and vulnerability data
// --------------------------------------------------------------
async function getCodeQualitySprintMetrics(
  projectName: string
): Promise<CodeQualityMetricsResult> {
  try {
    console.log(`[CardsAPI] Fetching Code Quality Sprint metrics for ${projectName} via DirectDB`);

    const codeQualityClient = getCodeQualityMetricsClient();

    const metricsData = await withTimeoutLegacy(
      codeQualityClient.getCodeQualityMetrics(projectName, 6),
      30000,
      `Code Quality DB query for ${projectName}`
    );

    console.log(
      `[CardsAPI] Code Quality Sprint metrics retrieved: ${metricsData.sprintMetrics.length} sprints`
    );

    return metricsData;
  } catch (err: any) {
    console.error("[CardsAPI] Error fetching code quality sprint metrics:", err.message);
    return { sprintMetrics: [], error: err.message };
  }
}

export { buildCodeQualityCard, getCodeQuality, getCodeQualitySprintMetrics };
// ====================================================================
//  PART 4 — FUNCTIONAL DEFECTS (JIRA → UI CARD)
//          + STATIC PERFORMANCE CARD
// ====================================================================

// --------------------------------------------------------------
//  UI CARD MAPPER — FUNCTIONAL DEFECTS
//  Converts Live Jira Defects → EXACT functionalQualityResponse UI block
// --------------------------------------------------------------
function buildFunctionalDefectsCard(
  defects: any,
  cmdb: any,
  projectName: string,
  stackedData?: SprintDefectStackedRow[]
) {
  const total = defects.total_open_defects ?? "NA";
  const blockerCritical = defects.blocker_critical_severity ?? defects.critical_severity ?? "NA";
  const high = defects.high_severity ?? "NA";
  const others = defects.others_severity ?? "NA";
  const resolutionRate = defects.defect_resolution_rate ?? "NA";

  // Determine color based on highest severity present
  // Red (#991b1b) if Blocker/Critical > 0, Amber (#f59e0b) if High > 0, Gray (#6b7280) for Others only
  const blockerCriticalNum = typeof blockerCritical === 'number' ? blockerCritical : parseInt(blockerCritical) || 0;
  const highNum = typeof high === 'number' ? high : parseInt(high) || 0;
  const totalValueColor = blockerCriticalNum > 0 ? "#991b1b" : highNum > 0 ? "#f59e0b" : "#6b7280";

  // ✅ FIX: Handle CMDB errors gracefully - show informative message instead of "NA"
  const cmdbHasError = cmdb?.error;
  const cmdbErrorMsg = cmdbHasError ? `Not available (${cmdb.error})` : null;

  const {
    application_owner,
    business_owner,
    install_status,
    data_hosting,
    business_criticality,
    data_classification,
  } = cmdbHasError ? {} : cmdb;

  const criticalityType = business_criticality?.toUpperCase().includes("CRITICAL") ? "critical" : "good";
  const classificationType = "info";

  // ----------------------------------------------------------
  // Build dynamic grouped stacked bar chart data
  // Option 3: 2 grouped bars per sprint (Prod stacked, QA stacked)
  // ----------------------------------------------------------
  let chartBlock;

  if (stackedData && stackedData.length > 0) {
    // Transform data for grouped stacked bar chart
    // Each sprint has 2 bar groups: PROD and QA
    // Each bar group is stacked by severity (Critical, High, Others)
    const trendData = stackedData.map(row => ({
      sprint: row.sprint_name,
      // PROD bar group (stacked)
      'PROD: Critical': row.prod_blocker_critical,
      'PROD: High': row.prod_high,
      'PROD: Others': row.prod_others,
      // QA bar group (stacked)
      'QA: Critical': row.qa_blocker_critical,
      'QA: High': row.qa_high,
      'QA: Others': row.qa_others,
    }));

    // Series definitions for grouped stacked bars
    // PROD series (stackId: "prod") - will stack together (red/orange/gray palette)
    // QA series (stackId: "qa") - will stack together separately (blue/cyan/purple palette)
    // Using distinct color palettes for PROD vs QA to visually differentiate environments
    const series = [
      // PROD bar (stacked) - warm colors (red/orange/gray)
      { key: 'PROD: Critical', name: 'PROD: Critical', color: '#991b1b', stackId: 'prod' }, // dark red
      { key: 'PROD: High', name: 'PROD: High', color: '#f59e0b', stackId: 'prod' }, // orange
      { key: 'PROD: Others', name: 'PROD: Others', color: '#6b7280', stackId: 'prod' }, // gray
      // QA bar (stacked) - cool colors (blue/cyan/purple)
      { key: 'QA: Critical', name: 'QA: Critical', color: '#1e40af', stackId: 'qa' }, // dark blue
      { key: 'QA: High', name: 'QA: High', color: '#06b6d4', stackId: 'qa' }, // cyan
      { key: 'QA: Others', name: 'QA: Others', color: '#8b5cf6', stackId: 'qa' }, // purple/violet
    ];

    chartBlock = {
      id: uuidv4(),
      cardKey: "functional_defect_chart",
      type: "chart",
      category: 1,
      title: "Functional Defects - Prod vs QA (Last 6 Sprints)",
      subtitle: "PROD (Red/Orange/Gray) vs QA (Blue/Cyan/Purple) by severity",
      xAxisLabel: "Sprint",
      yAxisLabel: "Number of Defects",
      graphType: "grouped-stacked-bar",
      data: {
        trendData,
        series,
        xAxisKey: "sprint",
      },
    };
  } else {
    // Fallback to empty chart if no data
    chartBlock = {
      id: uuidv4(),
      cardKey: "functional_defect_chart",
      type: "chart",
      category: 1,
      title: "Functional Defects - Prod vs QA (Last 6 Sprints)",
      subtitle: "No defect data available for the last 6 sprints",
      xAxisLabel: "Sprint",
      yAxisLabel: "Number of Defects",
      graphType: "grouped-stacked-bar",
      data: {
        trendData: [],
        series: [],
        xAxisKey: "sprint",
      },
    };
  }

  return [
    // ----------------------------------------------------------
    // Application Info block (dynamic from CMDB)
    // ----------------------------------------------------------
    {
      id: uuidv4(),
      type: "data",
      category: 2,
      title: `Application Information - ${toTitleCase(projectName)}`,
      contentType: "multi-field-two-column",
      fields: [
        { label: "Application Owner", value: cmdbErrorMsg || application_owner || "NA" },
        {
          label: "Business Criticality",
          value: cmdbErrorMsg || business_criticality || "NA",
          type: business_criticality ? criticalityType : undefined,
        },
        { label: "Business Owner", value: cmdbErrorMsg || business_owner || "NA" },
        {
          label: "Data Classification",
          value: cmdbErrorMsg || data_classification || "NA",
          type: data_classification ? classificationType : undefined,
        },
        { label: "Install Status", value: cmdbErrorMsg || install_status || "NA" },
        { label: "Data Hosting", value: cmdbErrorMsg || data_hosting || "NA" },
      ],
    },

    // ----------------------------------------------------------
    // Production Defects Metrics Block (ALL DYNAMIC)
    // ----------------------------------------------------------
    {
      id: uuidv4(),
      cardKey: "functional_defect_metrics",
      type: "data",
      category: 2,
      title: "Production Defects",
      contentType: "metric-list",
      primaryMetric: {
        label: "Total Open Defects",
        value: `${total}`,
        valueColor: totalValueColor,
      },
      metrics: [
        { name: "Critical Severity", value: `${blockerCritical}`, valueColor: "#991b1b" },
        { name: "High Severity", value: `${high}`, valueColor: "#f59e0b" },
        { name: "Others", value: `${others}`, valueColor: "#6b7280" },
        { name: "Defect Resolution Rate", value: resolutionRate },
      ],
    },

    // ----------------------------------------------------------
    // Dynamic Stacked Bar Chart (Prod vs QA)
    // ----------------------------------------------------------
    chartBlock,
  ];
}

// --------------------------------------------------------------
//  FETCH RAW FUNCTIONAL DEFECTS FROM MCP (Jira)
// --------------------------------------------------------------
async function getFunctionalDefects(projectName: string, toolsMap: any) {
  try {
    const jiraTool =
      toolsMap["demo_jira_jira_query_natural_language"] ||
      toolsMap["jira_jira_query_natural_language"];

    if (!jiraTool) return { error: "Jira tool missing" };

    // PERFORMANCE FIX: Fetch Prod and QA defects in PARALLEL instead of sequential
    // Jira SQL Agent: query (required), project_id (optional), mode (required)
    const [prodRaw, qaRaw] = await Promise.all([
      executeMCPToolWithTimeout(
        'jira_query (Prod)',
        jiraTool.execute({
          context: {
            input_data: {
              query: `Production bugs for ${projectName}`,
              project_id: projectName,
              mode: "jira",
            },
          },
        })
      ),
      executeMCPToolWithTimeout(
        'jira_query (QA)',
        jiraTool.execute({
          context: {
            input_data: {
              query: `QA bugs for ${projectName}`,
              project_id: projectName,
              mode: "jira",
            },
          },
        })
      ),
    ]);

    const prod = (
      (prodRaw as any)?.structuredContent?.data?.issueCount?.total_count_dict ||
      (prodRaw as any)?.data?.issueCount?.total_count_dict ||
      {}
    ) as Record<string, number>;

    const qa = (
      (qaRaw as any)?.structuredContent?.data?.issueCount?.total_count_dict ||
      (qaRaw as any)?.data?.issueCount?.total_count_dict ||
      {}
    ) as Record<string, number>;

    const merge = (a: any, b: any) => {
      const out: any = {};
      for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
        out[k] = (a[k] ?? 0) + (b[k] ?? 0);
      }
      return out;
    };

    const combined = merge(prod, qa);

    // Use only Production defects for display metrics
    // Blocker + Critical combined (Prod only)
    const blocker_critical = (prod.blocker ?? 0) + (prod.critical ?? 0);
    // High severity - Jira uses "major" as the key for high severity (Prod only)
    const high = (prod.major ?? 0) + (prod.high ?? 0);
    // Medium severity (Prod only)
    const medium = prod.medium ?? 0;
    // Low severity (including minor which maps to low) (Prod only)
    const low = (prod.minor ?? 0) + (prod.low ?? 0);

    // Calculate total from Production defects only
    const total_open_defects = Object.values(prod).reduce(
      (sum: number, v: any) => sum + (typeof v === "number" ? v : 0),
      0
    );

    // Others = Total - (Blocker + Critical + High/Major) (Prod only)
    // This automatically includes: medium, low, minor, trivial, info, and any other priorities
    const others = total_open_defects - blocker_critical - high;

    // Resolution rate not available from Jira MCP - would need historical data
    const defect_resolution_rate = "NA";

    return {
      total_open_defects,
      blocker_critical_severity: blocker_critical,
      critical_severity: blocker_critical, // Keep for backward compatibility
      high_severity: high,
      medium_severity: medium,
      low_severity: low,
      others_severity: others,
      defect_resolution_rate,
      // Keep combined and QA data available for other use cases
      combined_total: Object.values(combined).reduce((sum: number, v: any) => sum + (typeof v === "number" ? v : 0), 0),
      qa_total: Object.values(qa).reduce((sum: number, v: any) => sum + (typeof v === "number" ? v : 0), 0),
    };
  } catch (err: any) {
    return { error: err.message };
  }
}

// --------------------------------------------------------------
//  FETCH PRODUCTION DEFECTS VIA DIRECT SQL (replaces MCP-based getFunctionalDefects)
//  Uses same query as left-side static query (jira_config.py) but filtered to PROD only
// --------------------------------------------------------------
const projectMappingForDefects = (() => {
  try {
    return require('../../data/projectMapping.json');
  } catch (e) {
    console.error('[CardsAPI] Failed to load projectMapping.json for defects:', e);
    return {};
  }
})();

async function getProductionDefectsDirect(projectName: string) {
  try {
    const mapping = projectMappingForDefects[projectName];
    const jiraKeys = mapping?.jira;

    if (!jiraKeys) {
      console.warn(`[CardsAPI] No Jira project key in projectMapping for "${projectName}" — returning empty defects`);
      return { total_open_defects: 0, blocker_critical_severity: 0, critical_severity: 0, high_severity: 0, medium_severity: 0, low_severity: 0, others_severity: 0, defect_resolution_rate: "NA", combined_total: 0, qa_total: 0, non_prod_total: 0, non_prod_blocker_critical: 0, non_prod_high: 0 };
    }

    console.log(`[CardsAPI] Fetching production defects via direct SQL for: ${projectName} (jira keys: ${jiraKeys})`);
    const defectsClient = getJiraDefectsClient();
    const result = await defectsClient.getProductionDefects(projectName, jiraKeys);
    console.log(`[CardsAPI] Production defects result: total=${result.total_open_defects}, critical=${result.blocker_critical_severity}, high=${result.high_severity}, others=${result.others_severity}`);
    return result;
  } catch (err: any) {
    console.error(`[CardsAPI] Error fetching production defects for ${projectName}: ${err.message}`);
    return { error: err.message };
  }
}

// ====================================================================
//  PERFORMANCE CARD — DYNAMIC WITH DATADOG INTEGRATION
// ====================================================================

// Interface for performance data point (daily, weekly, or monthly)
interface PerformanceDataPoint {
  label: string;  // Date label (e.g., "Dec 15", "Week 1", "Jan")
  avgLatencyMs: number;
  avgPageLoadMs: number;
}

// Legacy interface for backward compatibility
interface MonthlyPerformanceData {
  month: string;
  avgLatencyMs: number;
  avgPageLoadMs: number;
}

// Interface for performance metrics from Datadog
interface PerformanceMetrics {
  p95_latency_ms: number | null;
  avg_page_load_ms: number | null;
  status_color: string;
  monthly_trend: MonthlyPerformanceData[];
  // New dynamic trend data (daily/weekly/monthly based on date range)
  trend_data?: PerformanceDataPoint[];
  aggregation_type?: 'daily' | 'weekly' | 'monthly';
  total_days?: number;
  error?: string;
  // SPRINT ANALYSIS (optional)
  sprints?: Sprint[];
  sprintDays?: number;
  sprintCount?: number;
  trendDirection?: string;
  trendAnalysis?: string;
  // NEW: Data availability indicators for contextual display
  data_type?: 'latency_only' | 'page_load_only' | 'both' | 'none';
  // NEW: Requests per second (replaces avg_page_load_ms in display)
  avg_rps?: number | null;
}

// --------------------------------------------------------------
//  FETCH PERFORMANCE METRICS FROM DATADOG (DIRECT DB - CONSISTENT DATA)
//  Uses DatadogPerformanceClient for deterministic, fast queries
//  Dynamic aggregation based on date range:
//  - < 16 days: daily data points
//  - 16 days to 7 months (210 days): weekly data points
//  - > 7 months: monthly data points
// --------------------------------------------------------------
async function getPerformanceMetrics(
  projectName: string,
  toolsMap: any,
  requestedDays: number = DEFAULT_PERFORMANCE_GRAPH_MONTHS * 30
): Promise<PerformanceMetrics> {
  // Calculate numMonths for backward compatibility with legacy monthly_trend
  const numMonths = Math.max(1, Math.ceil(requestedDays / 30));

  try {
    console.log(`[CardsAPI] Fetching Datadog metrics for ${projectName} (${requestedDays} days) via DirectDB`);

    // FIX #1: Use singleton client instead of creating new instance per request
    const datadogClient = getDatadogClient();

    // Query daily data for the specified period (use actual requested days)
    const days = requestedDays;

    // FIX #2: Add timeout wrapper to prevent test hangs on slow DB queries
    const trendData = await withTimeoutLegacy(
      datadogClient.getDailyLatencyTrend(projectName, days),
      30000,
      `Datadog DB query for ${projectName}`
    );

    if (!trendData || !trendData.rows || trendData.rows.length === 0) {
      console.warn(`[CardsAPI] No Datadog data found for ${projectName}, returning empty data`);
      return generateEmptyPerformanceData(numMonths);
    }

    const actualDays = trendData.rows.length;
    console.log(`[CardsAPI] Got ${actualDays} daily rows from Datadog for ${projectName}`);

    // Determine aggregation type based on actual data days
    // < 16 days: daily, 16-210 days: weekly, > 210 days (7 months): monthly
    let aggregationType: 'daily' | 'weekly' | 'monthly';
    let trendDataPoints: PerformanceDataPoint[];

    if (actualDays < 16) {
      aggregationType = 'daily';
      trendDataPoints = aggregateDailyToDaily(trendData.rows);
      console.log(`[CardsAPI] Using DAILY aggregation (${actualDays} days < 16)`);
    } else if (actualDays <= 210) {
      aggregationType = 'weekly';
      trendDataPoints = aggregateDailyToWeekly(trendData.rows);
      console.log(`[CardsAPI] Using WEEKLY aggregation (16 <= ${actualDays} days <= 210)`);
    } else {
      aggregationType = 'monthly';
      trendDataPoints = aggregateDailyToMonthlyNew(trendData.rows);
      console.log(`[CardsAPI] Using MONTHLY aggregation (${actualDays} days > 210)`);
    }

    // Keep legacy monthly trend for backward compatibility
    const monthlyTrend = aggregateDailyToMonthly(trendData.rows, numMonths);

    // Calculate current metrics from most recent data
    const recentRows = trendData.rows.slice(0, 7); // Last 7 days
    // FIX C1: Use MEDIAN (not mean) of daily P95 values — mean is catastrophically sensitive to outlier days
    // e.g., SFDC: one 137K ms spike day makes mean=24,277ms but median=1,725ms
    const avgLatency = calculateMedian(recentRows, 'p95_latency_ms');
    // average_load_ms = daily AVG of per-page P95 page_load_time values (DB stores only P95 rows)
    const avgPageLoad = calculateMedian(recentRows, 'average_load_ms');
    const avgRps = calculateAverage(recentRows, 'avg_rps');  // NEW: Requests per second
    const statusColor = determineStatusColor(avgLatency, avgPageLoad);

    // NEW: Determine data availability type for contextual display
    const hasLatencyDataForType = avgLatency !== null && avgLatency > 0;
    const hasPageLoadDataForType = avgPageLoad !== null && avgPageLoad > 0;
    const dataType: 'latency_only' | 'page_load_only' | 'both' | 'none' =
      hasLatencyDataForType && hasPageLoadDataForType ? 'both' :
      hasLatencyDataForType ? 'latency_only' :
      hasPageLoadDataForType ? 'page_load_only' : 'none';

      // --- SPRINT ANALYSIS ---
      // Determine sprint days to use: prefer 14-day sprints if we have >= 56 days of data, otherwise weekly (7-day)
      // CONTEXTUAL: Use latency data if available, otherwise fall back to page load data
      let sprints: Sprint[] = [];
      let sprintDays = 0;
      let sprintCount = 0;
      let trendDirection: string | undefined = undefined;
      let trendAnalysis: string | undefined = undefined;

      try {
        if (trendData.rows && Array.isArray(trendData.rows) && trendData.rows.length > 0) {
          // Determine which metric to use for trend analysis
          // Check if we have valid latency data - if not, use page load
          const hasLatencyData = avgLatency !== null && avgLatency > 0;
          const hasPageLoadData = avgPageLoad !== null && avgPageLoad > 0;

          // Choose metric type based on data availability
          // FIX C4: Use p95_latency_ms (matching hero metric), not avg_latency_ms
          let metricColumnName: string | undefined;
          if (hasLatencyData) {
            metricColumnName = 'p95_latency_ms';
          } else if (hasPageLoadData) {
            metricColumnName = 'average_load_ms';
          }

          if (metricColumnName) {
            console.log(`[CardsAPI] Sprint trend using metric: ${metricColumnName} (latency: ${hasLatencyData}, pageLoad: ${hasPageLoadData})`);

            // Always use 7-day weekly sprints for consistent trend calculation (last 4 weeks)
            const res = calculateSprintAveragesWithFallback(trendData.rows as any, { metricType: 'latency', metricColumnName });
            sprints = res[0];
            sprintDays = res[1];

            sprintCount = sprints.length;
            if (sprintCount > 0) {
              const detected = detectTrendDirection(sprints, sprintDays);
              trendDirection = detected[0];
              trendAnalysis = detected[1];
            } else {
              trendDirection = "Insufficient Data";
              trendAnalysis = "No sprint data available";
            }
          } else {
            trendDirection = "Insufficient Data";
            trendAnalysis = "No performance metrics available";
          }
        }
      } catch (e: any) {
        console.warn(`[CardsAPI] Sprint analysis failed: ${e?.message || e}`);
        // keep sprint fields unset on failure
      }

    return {
      p95_latency_ms: avgLatency,
      avg_page_load_ms: avgPageLoad,
      status_color: statusColor,
      monthly_trend: monthlyTrend,
      // New dynamic trend data
      trend_data: trendDataPoints,
      aggregation_type: aggregationType,
      total_days: actualDays,
      sprints,
      sprintDays,
      sprintCount,
      trendDirection,
      trendAnalysis,
      // NEW: Data type and requests per second
      data_type: dataType,
      avg_rps: avgRps,
    };

  } catch (err: any) {
    console.error("[CardsAPI] Error fetching Datadog metrics:", err.message);
    // Return sample data on error
    return generateEmptyPerformanceData(numMonths);
  }
}

// Helper to aggregate daily rows into monthly data
function aggregateDailyToMonthly(rows: any[], numMonths: number): MonthlyPerformanceData[] {
  const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  // Group rows by month (YYYY-MM)
  const monthlyBuckets: Map<string, { latencies: number[], pageLoads: number[] }> = new Map();

  for (const row of rows) {
    if (!row.date) continue;

    // Parse date (format: YYYY-MM-DD)
    const dateParts = row.date.split('-');
    if (dateParts.length < 2) continue;

    const year = parseInt(dateParts[0]);
    const month = parseInt(dateParts[1]) - 1; // 0-indexed
    const monthKey = `${year}-${String(month + 1).padStart(2, '0')}`;

    if (!monthlyBuckets.has(monthKey)) {
      monthlyBuckets.set(monthKey, { latencies: [], pageLoads: [] });
    }

    const bucket = monthlyBuckets.get(monthKey)!;

    const latVal = row.p95_latency_ms || row.avg_latency_ms;
    if (latVal && latVal !== '') {
      bucket.latencies.push(parseFloat(latVal));
    }
    if (row.average_load_ms && row.average_load_ms !== '') {
      bucket.pageLoads.push(parseFloat(row.average_load_ms));
    }
  }

  // Convert to sorted array and calculate averages
  const sortedMonths = Array.from(monthlyBuckets.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .slice(-numMonths); // Take last N months

  return sortedMonths.map(([monthKey, bucket]) => {
    const monthNum = parseInt(monthKey.split('-')[1] || '1');
    const monthLabel = monthNames[monthNum - 1] || 'Unknown';

    const avgLatency = bucket.latencies.length > 0
      ? Math.round(bucket.latencies.reduce((a, b) => a + b, 0) / bucket.latencies.length)
      : 0;

    const avgPageLoad = bucket.pageLoads.length > 0
      ? Math.round(bucket.pageLoads.reduce((a, b) => a + b, 0) / bucket.pageLoads.length)
      : 0;

    return {
      month: monthLabel,
      avgLatencyMs: avgLatency,
      avgPageLoadMs: avgPageLoad,
    };
  });
}

// --------------------------------------------------------------
// NEW DYNAMIC AGGREGATION HELPERS
// Based on date range: daily (<16 days), weekly (16-210 days), monthly (>210 days)
// --------------------------------------------------------------

// Helper: Daily aggregation (no grouping, just format each day)
function aggregateDailyToDaily(rows: any[]): PerformanceDataPoint[] {
  const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  // Sort rows by date (oldest first for chart display)
  const sortedRows = [...rows].sort((a, b) => {
    const dateA = a.date || '';
    const dateB = b.date || '';
    return dateA.localeCompare(dateB);
  });

  return sortedRows.map(row => {
    if (!row.date) return null;

    // Parse date (format: YYYY-MM-DD)
    const dateParts = row.date.split('-');
    if (dateParts.length < 3) return null;

    const month = parseInt(dateParts[1]) - 1; // 0-indexed
    const day = parseInt(dateParts[2]);
    const monthLabel = monthNames[month] || '';

    const latency = (row.p95_latency_ms || row.avg_latency_ms) ? parseFloat(row.p95_latency_ms || row.avg_latency_ms) : 0;
    const pageLoad = row.average_load_ms ? parseFloat(row.average_load_ms) : 0;

    return {
      label: `${monthLabel} ${day}`,
      avgLatencyMs: Math.round(latency),
      avgPageLoadMs: Math.round(pageLoad),
    };
  }).filter(Boolean) as PerformanceDataPoint[];
}

// Helper: Weekly aggregation (group by week)
function aggregateDailyToWeekly(rows: any[]): PerformanceDataPoint[] {
  const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  // Sort rows by date (newest first) - SAME as insights detectTop3WeeklySpikes
  const sortedRows = [...rows].sort((a, b) => {
    const dateA = a.date || '';
    const dateB = b.date || '';
    return dateB.localeCompare(dateA); // Descending order (newest first)
  });

  if (sortedRows.length === 0) return [];

  // Group into 7-day chunks from most recent - SAME logic as detectTop3WeeklySpikes
  // This ensures graph data matches insight data exactly
  const weeklyBuckets: Array<{
    latencies: number[],
    pageLoads: number[],
    startDate: string,
    endDate: string
  }> = [];

  const numWeeks = Math.ceil(sortedRows.length / 7);

  for (let w = 0; w < numWeeks; w++) {
    const weekRows = sortedRows.slice(w * 7, (w + 1) * 7);
    if (weekRows.length === 0) continue;

    const bucket = {
      latencies: [] as number[],
      pageLoads: [] as number[],
      startDate: weekRows[weekRows.length - 1]?.date || '', // Oldest in chunk
      endDate: weekRows[0]?.date || '' // Newest in chunk
    };

    for (const row of weekRows) {
      const latVal = row.p95_latency_ms || row.avg_latency_ms;
      if (latVal && latVal !== '') {
        bucket.latencies.push(parseFloat(latVal));
      }
      if (row.average_load_ms && row.average_load_ms !== '') {
        bucket.pageLoads.push(parseFloat(row.average_load_ms));
      }
    }

    weeklyBuckets.push(bucket);
  }

  // Reverse to get chronological order (oldest first) for graph display
  weeklyBuckets.reverse();

  // Log for debugging - match format with insights
  console.log(`[GraphWeekly] Aggregated ${weeklyBuckets.length} weeks from ${sortedRows.length} days`);
  weeklyBuckets.forEach((bucket, i) => {
    const avgLat = bucket.latencies.length > 0
      ? (bucket.latencies.reduce((a, b) => a + b, 0) / bucket.latencies.length).toFixed(1)
      : 'N/A';
    console.log(`[GraphWeekly] Week ${i + 1} (${bucket.startDate} to ${bucket.endDate}): Avg=${avgLat}ms, Days=${bucket.latencies.length}`);
  });

  return weeklyBuckets.map((bucket) => {
    // Create label from end date (most recent day in week)
    const endParts = bucket.endDate.split('-');
    const month = parseInt(endParts[1] || '0') - 1;
    const day = parseInt(endParts[2] || '0');
    const monthLabel = monthNames[month] || '';

    const avgLatency = bucket.latencies.length > 0
      ? Math.round(bucket.latencies.reduce((a, b) => a + b, 0) / bucket.latencies.length)
      : 0;

    const avgPageLoad = bucket.pageLoads.length > 0
      ? Math.round(bucket.pageLoads.reduce((a, b) => a + b, 0) / bucket.pageLoads.length)
      : 0;

    return {
      label: `${monthLabel} ${day}`,
      avgLatencyMs: avgLatency,
      avgPageLoadMs: avgPageLoad,
    };
  });
}

// Helper: Monthly aggregation (new version returning PerformanceDataPoint[])
function aggregateDailyToMonthlyNew(rows: any[]): PerformanceDataPoint[] {
  const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  // Group rows by month (YYYY-MM)
  const monthlyBuckets: Map<string, { latencies: number[], pageLoads: number[] }> = new Map();

  for (const row of rows) {
    if (!row.date) continue;

    const dateParts = row.date.split('-');
    if (dateParts.length < 2) continue;

    const monthKey = `${dateParts[0]}-${dateParts[1]}`;

    if (!monthlyBuckets.has(monthKey)) {
      monthlyBuckets.set(monthKey, { latencies: [], pageLoads: [] });
    }

    const bucket = monthlyBuckets.get(monthKey)!;

    const latVal = row.p95_latency_ms || row.avg_latency_ms;
    if (latVal && latVal !== '') {
      bucket.latencies.push(parseFloat(latVal));
    }
    if (row.average_load_ms && row.average_load_ms !== '') {
      bucket.pageLoads.push(parseFloat(row.average_load_ms));
    }
  }

  // Convert to sorted array
  const sortedMonths = Array.from(monthlyBuckets.entries())
    .sort((a, b) => a[0].localeCompare(b[0]));

  return sortedMonths.map(([monthKey, bucket]) => {
    const monthNum = parseInt(monthKey.split('-')[1] || '1');
    const year = monthKey.split('-')[0] || '2024';
    const monthLabel = monthNames[monthNum - 1] || 'Unknown';

    const avgLatency = bucket.latencies.length > 0
      ? Math.round(bucket.latencies.reduce((a, b) => a + b, 0) / bucket.latencies.length)
      : 0;

    const avgPageLoad = bucket.pageLoads.length > 0
      ? Math.round(bucket.pageLoads.reduce((a, b) => a + b, 0) / bucket.pageLoads.length)
      : 0;

    return {
      label: `${monthLabel} '${year.slice(2)}`,
      avgLatencyMs: avgLatency,
      avgPageLoadMs: avgPageLoad,
    };
  });
}

// Helper to calculate average from rows
function calculateAverage(rows: any[], key: string): number | null {
  const values = rows
    .map(r => r[key])
    .filter(v => v !== null && v !== undefined && v !== '')
    .map(v => parseFloat(v))
    .filter(v => !isNaN(v));  // FIX M1: Filter NaN to prevent propagation

  if (values.length === 0) return null;
  const avg = values.reduce((a, b) => a + b, 0) / values.length;
  // Round to 2 decimal places to preserve small values like RPS (0.08)
  return Math.round(avg * 100) / 100;
}

// FIX C1: Median is outlier-resistant — one spike day won't distort the metric
// e.g., SFDC daily P95s [1532, 3072, 3184, 5397, 7390, 8630, 137492]:
//   mean = 23,814ms (distorted by 137K spike), median = 5,397ms (representative)
function calculateMedian(rows: any[], key: string): number | null {
  const values = rows
    .map(r => r[key])
    .filter(v => v !== null && v !== undefined && v !== '')
    .map(v => parseFloat(v))
    .filter(v => !isNaN(v))
    .sort((a, b) => a - b);

  if (values.length === 0) return null;
  const mid = Math.floor(values.length / 2);
  const median = values.length % 2 !== 0
    ? values[mid]
    : (values[mid - 1] + values[mid]) / 2;
  return Math.round(median * 100) / 100;
}

// Helper to calculate traffic-weighted average (e.g., P95 weighted by RPS)
// Falls back to simple average if no weight data is available
function calculateWeightedAverage(rows: any[], valueKey: string, weightKey: string): number | null {
  const pairs = rows
    .map(r => ({
      value: r[valueKey] !== null && r[valueKey] !== undefined && r[valueKey] !== '' ? parseFloat(r[valueKey]) : null,
      weight: r[weightKey] !== null && r[weightKey] !== undefined && r[weightKey] !== '' ? parseFloat(r[weightKey]) : null,
    }))
    .filter(p => p.value !== null && !isNaN(p.value!));

  if (pairs.length === 0) return null;

  // Check if we have any valid weights
  const hasWeights = pairs.some(p => p.weight !== null && !isNaN(p.weight!) && p.weight! > 0);

  if (hasWeights) {
    // Weighted average: sum(value * weight) / sum(weight)
    let weightedSum = 0;
    let totalWeight = 0;
    for (const p of pairs) {
      const w = (p.weight !== null && !isNaN(p.weight!) && p.weight! > 0) ? p.weight! : 0;
      weightedSum += p.value! * w;
      totalWeight += w;
    }
    if (totalWeight > 0) {
      return Math.round((weightedSum / totalWeight) * 100) / 100;
    }
  }

  // Fallback to simple average if no weight data
  const avg = pairs.reduce((a, p) => a + p.value!, 0) / pairs.length;
  return Math.round(avg * 100) / 100;
}

// Helper to extract Datadog response data
function extractDatadogResponse(resp: any): any {
  return (
    resp?.structuredContent?.data?.projectsData ||
    resp?.data?.projectsData ||
    resp?.structuredContent?.data ||
    resp?.data ||
    resp
  );
}

// Helper to extract latency value from various response formats
function extractLatencyValue(data: any, ...keys: string[]): number | null {
  if (!data) return null;

  // Try direct keys first
  for (const key of keys) {
    if (data[key] !== undefined && data[key] !== null) {
      return typeof data[key] === 'number' ? data[key] : parseFloat(data[key]);
    }
  }

  // Try nested in first project
  const firstProject = Object.values(data)[0] as any;
  if (firstProject) {
    for (const key of keys) {
      if (firstProject[key] !== undefined && firstProject[key] !== null) {
        return typeof firstProject[key] === 'number' ? firstProject[key] : parseFloat(firstProject[key]);
      }
    }
    // Try apm/rum nested structure
    if (firstProject.apm?.latency_ms) return firstProject.apm.latency_ms;
    if (firstProject.rum?.page_load_ms) return firstProject.rum.page_load_ms;
  }

  return null;
}

// Helper to determine status color based on latency values
// FIX C3: Use centralized PERF_THRESHOLDS (matching server's datadog_config.py:112-113)
// Previously hardcoded 700/500 instead of correct 500/300
function determineStatusColor(latencyMs: number | null, pageLoadMs: number | null): string {
  // Service latency: Red > 500ms, Yellow > 300ms, Green <= 300ms
  let latencyStatus = "Green";
  if (latencyMs && latencyMs > PERF_THRESHOLDS.apm.red) latencyStatus = "Red";
  else if (latencyMs && latencyMs > PERF_THRESHOLDS.apm.yellow) latencyStatus = "Yellow";

  // Page load: Red > 4000ms, Yellow > 2500ms, Green <= 2500ms
  let pageLoadStatus = "Green";
  if (pageLoadMs && pageLoadMs > PERF_THRESHOLDS.rum.red) pageLoadStatus = "Red";
  else if (pageLoadMs && pageLoadMs > PERF_THRESHOLDS.rum.yellow) pageLoadStatus = "Yellow";

  // Return worst status
  const statusPriority: Record<string, number> = { "Red": 3, "Yellow": 2, "Green": 1 };
  return (statusPriority[latencyStatus] || 0) >= (statusPriority[pageLoadStatus] || 0)
    ? latencyStatus
    : pageLoadStatus;
}

/**
 * Fire-and-forget card context storage (non-blocking).
 * Saves card context to user_sessions.metadata for follow-up questions.
 * Uses transaction with row-level lock to prevent concurrent update issues.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * CONVERSATION THREADING MIGRATION (2026-01-12):
 * Changed from sessionId to conversationId to align with conversation history.
 * session_id is now OBSOLETE for queries - only conversationId is used.
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * @param conversationId - Conversation identifier (UUID or bypass value)
 * @param userEmail - User email (optional)
 * @param cardResponse - Full card API response
 * @param cardType - Type of card
 * @param projectName - Project name
 * @param timePeriod - Time period in days
 */
function saveCardContextAsync(
  conversationId: string,
  userEmail: string | undefined,
  cardResponse: any,
  cardType: CardType,
  projectName: string,
  timePeriod: number | string | undefined,
  permissionMeta?: { user_role?: string; allowed_mcp_servers?: string[] } // BUG-M5 FIX: Store permission metadata for audit trail
): string {
  // Wrap entire function in try-catch to handle synchronous errors
  try {
    // Fire-and-forget pattern: don't await, errors logged internally
    const cardId = uuidv4();

    // Extract all data from card response
    const { rawData, uiHints, toolsUsed, toolResults } = extractAllCardData(
      cardResponse,
      cardType
    );

    // Build CardContext object
    const cardContext = {
      cardId,
      cardType,
      projectName,
      timePeriod: timePeriod ?? "NA", // Convert undefined to "NA"
      generatedAt: new Date().toISOString(),
      rawData,
      toolsUsed,
      toolResults,
      uiCard: uiHints,
      // BUG-M5 FIX: Store permission state at card generation time for audit trail
      ...(permissionMeta && {
        permissionMeta: {
          user_role: permissionMeta.user_role,
          allowed_mcp_servers: permissionMeta.allowed_mcp_servers,
        },
      }),
    };

    // Save asynchronously (fire-and-forget)
    // Use conversationId as fallback for userEmail to ensure consistency
    // (avoids "anonymous" mismatch between save and retrieve)
    const effectiveEmail = userEmail || conversationId;
    const client = getCardContextClient();
    client
      .saveCardContext(conversationId, effectiveEmail, cardContext)
      .catch((error) => {
        // Log async errors but don't fail the request
        console.error(
          `[CardsAPI] Failed to save card context (${cardType} for ${projectName}):`,
          error
        );
      });

    console.log(
      `[CardsAPI] 🔖 Fire-and-forget: Saving card context ${cardId} (${cardType}, ${projectName}, ${timePeriod}d)`
    );

    // Return cardId for frontend to use in follow-up questions
    return cardId;
  } catch (error) {
    // Catch synchronous errors (uuidv4, extractAllCardData, etc.)
    console.error(
      `[CardsAPI] Synchronous error in saveCardContextAsync (${cardType} for ${projectName}):`,
      error
    );
    // Return empty string on error (frontend can check for empty)
    return '';
  }
}

// Build monthly trend from Datadog response
function buildMonthlyTrendFromResponse(data: any, numMonths: number): MonthlyPerformanceData[] {
  const monthLabels = generateMonthLabels(numMonths);
  const trend: MonthlyPerformanceData[] = [];

  // If we have actual monthly data from Datadog
  if (data && Array.isArray(data.rows)) {
    // Data is in table format with rows
    for (const row of data.rows) {
      const monthMatch = monthLabels.find(m =>
        row.month?.includes(m) || row.period_month?.includes(m) || row.recorded_at?.includes(m)
      );
      if (monthMatch) {
        trend.push({
          month: monthMatch,
          avgLatencyMs: parseFloat(row.p95_latency_ms || row.avg_latency_ms || row.value_ms || 0),
          avgPageLoadMs: parseFloat(row.avg_page_load_ms || row.page_load_ms || 0),
        });
      }
    }
  }

  // If we couldn't extract enough data, fill with sample data
  if (trend.length < numMonths) {
    return generateEmptyPerformanceData(numMonths).monthly_trend;
  }

  return trend;
}

// Generate empty performance data (when no data found - shows zeros)
function generateEmptyPerformanceData(numMonths: number): PerformanceMetrics {
  const monthLabels = generateMonthLabels(numMonths);

  const monthly_trend: MonthlyPerformanceData[] = monthLabels.map((month) => ({
    month,
    avgLatencyMs: 0,
    avgPageLoadMs: 0,
  }));

  return {
    p95_latency_ms: null,
    avg_page_load_ms: null,
    status_color: "Red", // No data = critical/unknown status
    monthly_trend,
    error: "No data available",
    // Sprint defaults
    sprints: [],
    sprintDays: 0,
    sprintCount: 0,
    trendDirection: "Insufficient Data",
    trendAnalysis: "No sprint data available",
    // NEW: Data type and requests per second defaults
    data_type: 'none',
    avg_rps: null,
  };
}

// --------------------------------------------------------------
//  BUILD PERFORMANCE CARD — DYNAMIC
// --------------------------------------------------------------
function buildPerformanceCard(
  cmdb: any,
  projectName: string,
  performanceData?: PerformanceMetrics,
  requestedDays: number = DEFAULT_PERFORMANCE_GRAPH_MONTHS * 30
) {
  const {
    application_owner,
    business_owner,
    install_status,
    data_hosting,
    business_criticality,
    data_classification,
  } = cmdb;

  const criticalityType = business_criticality?.toUpperCase().includes("CRITICAL") ? "critical" : "good";
  const classificationType = "info";

  // Use provided performance data or generate sample data
  const numMonths = Math.ceil(requestedDays / 30);
  const perfData = performanceData || generateEmptyPerformanceData(numMonths);

  // Determine status based on performance color
  const statusType = perfData.status_color === "Green" ? "good" :
                     perfData.status_color === "Yellow" ? "warning" : "critical";
  const statusValue = perfData.status_color === "Green" ? "HEALTHY" :
                      perfData.status_color === "Yellow" ? "DEGRADED" : "CRITICAL";

  // Format hero metric value - CONTEXTUAL based on available data
  // NEW FORMAT: P95 Response Time with data type indicator
  // - If both: "456/123ms (Load/Latency)" where 456=load time, 123=latency
  // - If latency only: "123ms (Latency)"
  // - If load time only: "456ms (Load Time)"
  const hasLatencyData = perfData.p95_latency_ms !== null && perfData.p95_latency_ms > 0;
  const hasPageLoadData = perfData.avg_page_load_ms !== null && perfData.avg_page_load_ms > 0;

  let heroMetricLabel = "P95 Response Time";
  let heroMetricValue = "NA";

  if (hasLatencyData && hasPageLoadData) {
    // Both available: show in "load/latency" format
    heroMetricLabel = "P95 Response Time (Load/Latency)";
    heroMetricValue = `${Math.round(perfData.avg_page_load_ms!)}/${Math.round(perfData.p95_latency_ms!)}ms`;
  } else if (hasLatencyData) {
    // Latency only
    heroMetricLabel = "P95 Response Time (Latency)";
    heroMetricValue = `${Math.round(perfData.p95_latency_ms!)}ms`;
  } else if (hasPageLoadData) {
    // Page load only
    heroMetricLabel = "P95 Response Time (Load Time)";
    heroMetricValue = `${Math.round(perfData.avg_page_load_ms!)}ms`;
  }

  const heroMetricColor = perfData.status_color === "Green" ? "#10b981" :
                          perfData.status_color === "Yellow" ? "#f59e0b" : "#ef4444";

  // Build graph series data - prefer new dynamic trend_data, fallback to monthly_trend
  // Dynamic aggregation: daily (<16 days), weekly (16-210 days), monthly (>210 days)
  const useDynamicTrend = perfData.trend_data && perfData.trend_data.length > 0;
  const hasAPMData = useDynamicTrend
    ? perfData.trend_data!.some((item: PerformanceDataPoint) => item.avgLatencyMs > 0)
    : perfData.monthly_trend.some((item: MonthlyPerformanceData) => item.avgLatencyMs > 0);

  // Filter out zero/null values - only show data points where we have actual data
  // This prevents showing misleading flat lines at zero for periods without data
  const rawGraphSeries = useDynamicTrend
    ? perfData.trend_data!.map((item: PerformanceDataPoint) => ({
        x: item.label,
        y: hasAPMData ? item.avgLatencyMs : item.avgPageLoadMs,
      }))
    : perfData.monthly_trend.map((item: MonthlyPerformanceData) => ({
        x: item.month,
        y: hasAPMData ? item.avgLatencyMs : item.avgPageLoadMs,
      }));

  // Filter to only include data points with actual values (y > 0)
  const graphSeries = rawGraphSeries.filter((point: { x: string; y: number }) => point.y > 0);

  // Calculate actual data range for display (based on filtered data)
  const actualDataPoints = graphSeries.length;

  // Dynamic title based on aggregation type and actual data availability
  const metricType = hasAPMData ? "Response Time" : "Page Load Time";
  const aggregationLabel = perfData.aggregation_type === 'daily' ? 'Daily'
    : perfData.aggregation_type === 'weekly' ? 'Weekly'
    : 'Monthly';

  // Calculate period label based on actual data points, not requested range
  let periodLabel: string;
  if (perfData.aggregation_type === 'daily') {
    periodLabel = `${actualDataPoints} Days`;
  } else if (perfData.aggregation_type === 'weekly') {
    periodLabel = `${actualDataPoints} Weeks`;
  } else {
    periodLabel = `${actualDataPoints} Month${actualDataPoints > 1 ? 's' : ''}`;
  }

  const graphTitle = `${metricType} Trend - ${aggregationLabel} (Last ${periodLabel})`;
  const isLiveData = performanceData !== undefined && !performanceData.error;

  // Calculate actual days of data for subtitle
  const actualDaysOfData = perfData.aggregation_type === 'daily'
    ? actualDataPoints
    : perfData.aggregation_type === 'weekly'
      ? actualDataPoints * 7
      : actualDataPoints * 30;

  return [
    {
      id: uuidv4(),
      type: "data",
      category: 2,
      title: `Application Information - ${toTitleCase(projectName)}`,
      contentType: "multi-field-two-column",
      fields: [
        { label: "Application Owner", value: application_owner || "-" },
        {
          label: "Business Criticality",
          value: business_criticality || "-",
          type: business_criticality ? criticalityType : undefined,
        },
        { label: "Business Owner", value: business_owner || "-" },
        {
          label: "Data Classification",
          value: data_classification || "-",
          type: data_classification ? classificationType : undefined,
        },
        { label: "Install Status", value: install_status || "-" },
        { label: "Data Hosting", value: data_hosting || "-" },
      ],
    },

    // P95, Status - DYNAMIC VALUES
    {
      id: uuidv4(),
      cardKey: "performance_metrics",
      type: "data",
      category: 2,
      title: "Performance Metrics",
      contentType: "metric-list",
      primaryMetric: {
        label: heroMetricLabel,
        value: heroMetricValue,
        valueColor: heroMetricColor,
      },
      metrics: [
        // Only show Requests/Sec for APM data (latency_only or both), hide for RUM-only (page_load_only)
        ...(perfData.data_type !== 'page_load_only' ? [{
          name: "Requests/Sec",
          value: perfData.avg_rps !== null && perfData.avg_rps !== undefined && perfData.avg_rps > 0
            ? `${perfData.avg_rps.toFixed(2)}`
            : "NA",
          valueColor: "#3b82f6"
        }] : []),
        {
          name: "Status",
          value: statusValue,
          type: statusType,
          valueColor: statusType === "critical" ? "#ef4444" : statusType === "warning" ? "#f59e0b" : "#10b981",
        },
        {
          name: "Weekly Trend",
          value: perfData.trendDirection || "NA",
          valueColor: perfData.trendDirection === "Increasing" ? "#ef4444" : perfData.trendDirection === "Decreasing" ? "#10b981" : "#6b7280"
        },
        {
          name: "Data Source",
          value: isLiveData ? "Live (Datadog)" : "Sample Data",
          valueColor: isLiveData ? "#10b981" : "#6b7280",
        },
      ],
    },

    // Trend Chart - DYNAMIC based on timePeriod and data range
    {
      id: uuidv4(),
      cardKey: "performance_chart",
      type: "chart",
      category: 1,
      title: graphTitle,
      subtitle: isLiveData
        ? `${aggregationLabel} aggregated avg latency from Datadog APM/RUM metrics (${actualDaysOfData} days of data).`
        : "⚠️ Sample data shown. Live Datadog metrics will be displayed when available.",
      xAxisLabel: perfData.aggregation_type === 'daily' ? "Date"
        : perfData.aggregation_type === 'weekly' ? "Week Starting"
        : "Month",
      yAxisLabel: "Response Time (ms)",
      graphType: "line-with-legend",
      data: {
        series: graphSeries,
        lineName: "Avg Response Time (ms)",
      },
    },

  ];
}

export {
  buildFunctionalDefectsCard,
  getProductionDefectsDirect,
  buildPerformanceCard,
  getPerformanceMetrics,
};

// ====================================================================
//  PART 4B — SPRINT DATA (Direct DB - Sprint Velocity & Jira Metrics)
// ====================================================================

// --------------------------------------------------------------
//  FETCH SPRINT DATA — DIRECT DB QUERIES
//  Uses SprintDataClient for velocity metrics, JiraDefectsClient for defects,
//  and JiraProjectClient for team lead information
// --------------------------------------------------------------
async function getSprintDataMetrics(
  projectName: string
): Promise<SprintDataResult> {
  try {
    console.log(`[CardsAPI] Fetching Sprint data for ${projectName} via DirectDB`);

    const sprintClient = getSprintDataClient();

    const sprintData = await withTimeoutLegacy(
      sprintClient.getSprintData(projectName),
      30000,
      `Sprint DB query for ${projectName}`
    );

    if (sprintData.error) {
      console.warn(`[CardsAPI] Sprint data warning for ${projectName}: ${sprintData.error}`);
    }

    return sprintData;
  } catch (err: any) {
    console.error("[CardsAPI] Error fetching Sprint data:", err.message);
    return {
      teamInfo: null,
      currentSprint: null,
      velocityTrend: [],
      workCategories: [],
      allSprintsCategories: [],
      categoriesBySprint: new Map(),
      ranking: null,
      error: err.message,
    };
  }
}

// --------------------------------------------------------------
//  FETCH TEAM LEAD — JIRA API
// --------------------------------------------------------------
async function getTeamLeadInfo(projectName: string): Promise<string> {
  try {
    const jiraClient = getJiraProjectClient();
    const projectInfo = await jiraClient.getTeamLead(projectName);

    if (projectInfo.teamLead?.displayName) {
      return projectInfo.teamLead.displayName;
    }

    return "NA";
  } catch (err: any) {
    console.warn(`[CardsAPI] Could not fetch team lead for ${projectName}:`, err.message);
    return "NA";
  }
}

// --------------------------------------------------------------
//  FETCH SPRINT DEFECT TREND (QA vs Prod breakdown)
// --------------------------------------------------------------
async function getSprintDefectTrendQAProd(
  projectName: string,
  numSprints: number = 6
): Promise<SprintDefectQAProdRow[]> {
  try {
    console.log(`[CardsAPI] Fetching Sprint defect trend (QA/Prod) for ${projectName}`);

    const defectsClient = getJiraDefectsClient();
    const defectData = await defectsClient.getDefectTrendQAProd(projectName, numSprints);

    return defectData;
  } catch (err: any) {
    console.error("[CardsAPI] Error fetching Sprint defect trend:", err.message);
    return [];
  }
}

export {
  getSprintDataMetrics,
  getTeamLeadInfo,
  getSprintDefectTrendQAProd,
  buildSprintDataCard,
  getSprintsFromTimePeriod as getSprintsFromTimePeriodHelper,
};

// ====================================================================
//  PART 5 — UNIFIED SINGLE ENDPOINT /get_all_metrics
//           RETURNS UI-READY BLOCKS FOR EACH CARD
// ====================================================================
cardsAPI.post(
  "/get_all_metrics",
  // enforceOPA(),  // TODO: Re-enable when frontend sends JWT with cards requests
  describeRoute({
    tags: ["Cards"],
    summary: "Unified endpoint for all metrics cards (supports query-based intent extraction)",
    description: `
**Unified endpoint for all metrics cards with natural language query support and caching.**

## Features
- JWT authentication support (optional, controlled by JWT_ENABLED env var)
- 24-hour card-level caching (PostgreSQL)
- Natural language query parsing (intent extraction)
- Multi-project support (compare multiple projects)
- 6 card types (performance, functional, quality, operational, vulnerability, sprint)
- Dynamic trend graphs (daily/weekly/monthly avg latency)
- Rate limiting (10 req/min per IP in query mode)

## Authentication
- **JWT_ENABLED=false** (default): No authentication required (read-only operation)
- **JWT_ENABLED=true**: JWT \`sub\` claim can be used for future RBAC
- **Authorization Header**: \`Bearer <jwt-token>\` (optional, for future features)

## Session Management
This endpoint does NOT use session_id or conversation_id (stateless card generation). Card data is cached at the project/card type level, not per user session.

## Cache Behavior
- **Cache Key Format**: \`{cardType}:{projectName}:{platform}:{timePeriod}\`
- **TTL**: 24 hours per card type
- **Invalidation**: Automatic expiration after 24 hours
- **Hit Rate**: 60-80% (cards refreshed daily)
- **Performance**: Cache hit = 50-200ms, Cache miss = 1-3s

Returns UI-ready blocks for the requested card. Supports two modes of operation:

      ════════════════════════════════════════════════════════════════════
      MODE 1: QUERY-BASED INTENT EXTRACTION (NEW)
      ════════════════════════════════════════════════════════════════════
      Provide a natural language 'query' parameter. The system automatically extracts:
      - projectName(s) - via fuzzy matching (94% threshold)
      - metricName - performance/functional/quality/operational
      - timePeriod - in days (handles date ranges, month names, quarters)

      Request Example:
      {
        "query": "Show me performance of CMDM in the last 30 days"
      }

      Multi-Project Support:
      {
        "query": "Compare bugs in CPTK and SFDC"
      }
      → Returns data for both projects in keyed structure

      Time Period Handling (Enhanced):
      - Standard periods: "last week" (7), "last month" (30), "last quarter" (90)
      - Date ranges: "between 15th Dec and 30th Dec" (16 days)
      - Month names: "December" (31 days), "February" (28 days)
      - Quarters: "Q4" (92 days), "Q1" (90 days)
      - Cross-year: "Dec 15 2024 to Jan 15 2025" (32 days)

      ════════════════════════════════════════════════════════════════════
      MODE 2: EXPLICIT PARAMETERS (EXISTING - BACKWARD COMPATIBLE)
      ════════════════════════════════════════════════════════════════════
      Provide explicit projectName, metricName, and timePeriod.

      Request Example:
      {
        "projectName": "cmdm",
        "metricName": "performance",
        "timePeriod": 30
      }

      ════════════════════════════════════════════════════════════════════

      Supported Card Types:
      - application_info: CMDB data (ServiceNow)
      - operational: Uptime, incidents, MTTR/MTTA (Statuspage + Opsgenie)
      - quality (or code_quality): SonarQube metrics
      - functional (or functional_defects): Jira defects
      - performance: Datadog APM/RUM with dynamic trend graph
      - sprintdata (or sprint_data, sprint): Sprint velocity, team metrics, Jira defects by sprint
      - all (or dashboard): All cards combined

      Request Body Parameters:
      - query: string (optional) - Natural language question
      - projectName: string (optional, required if no query) - Project/application name
      - metricName: string (optional, required if no query) - Metric/card type
      - timePeriod: number | "NA" (optional) - Time period in days

      Note: Either 'query' OR both 'projectName' and 'metricName' must be provided.
      If both are provided, 'query' takes precedence.

      Performance Card Features:
      - Dynamic avg latency trend graph (daily/weekly/monthly)
      - Graph dynamically adjusts: 1-12 months based on timePeriod
      - Live Datadog data (direct PostgreSQL for consistency)
      - Graceful fallback to empty data if unavailable

      Production Features:
      - Input validation and sanitization
      - Multi-project support (returns keyed data for multiple projects)
      - Graceful degradation (partial_success status if some cards fail)
      - Rate limiting (query mode: 10 req/min per IP)
      - Timeout protection (45s overall, 30s per tool)
      - Comprehensive error messages with timestamps

      EXACT UI structure as specified. Production-ready.
    `,
    responses: {
      200: {
        description: "Success - UI blocks returned",
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                status: { type: "string", enum: ["success", "partial_success"] },
                card_name: { type: "string" },
                data: { type: "object", description: "UI blocks (single project) or keyed by project name (multi-project)" },
                application_name: { type: "string", description: "Single project mode" },
                application_names: { type: "array", items: { type: "string" }, description: "Multi-project mode" },
                count: { type: "number", description: "Number of projects (multi-project mode)" },
                failures: { type: "array", items: { type: "string" }, description: "Failed cards in 'all' mode" },
                timePeriod: { type: "number" },
                cached: { type: "boolean" },
                timestamp: { type: "string" },
              },
            },
          },
        },
      },
      400: {
        description: "Bad Request - Invalid parameters, unsupported card type, or unclear query",
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                status: { type: "string", example: "error" },
                message: { type: "string" },
                allowed_cards: { type: "array", items: { type: "string" } },
                timestamp: { type: "string" },
              },
            },
          },
        },
      },
      429: {
        description: "Too Many Requests - Query rate limit exceeded",
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                status: { type: "string", example: "error" },
                message: { type: "string" },
                retryAfter: { type: "number" },
                hint: { type: "string" },
              },
            },
          },
        },
      },
      500: {
        description: "Internal Server Error - Tool failures, NA intent, or extraction errors",
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                status: { type: "string", example: "error" },
                message: { type: "string" },
                error: { type: "string" },
                hint: { type: "string" },
                timestamp: { type: "string" },
              },
            },
          },
        },
      },
      503: {
        description: "Service Unavailable - MCP tools not loaded",
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                status: { type: "string", example: "error" },
                message: { type: "string" },
                timestamp: { type: "string" },
              },
            },
          },
        },
      },
    },
  }),
  zValidator("json", AppInfoRequestSchema),
  async (c) => {
    const endpointStartTime = Date.now();

    const requestBody = await c.req.valid("json");
    const jwtUser = c.get("jwtUser");
    let { projectName, metricName: cardName, timePeriod, query, vulnerabilityType, hostedAt, severity, aging } = requestBody;

    // BUG-7 FIX: Track whether permission was already resolved in query path
    // to avoid double DB lookup in the direct metricName path below
    let permissionsResolved = false;
    let cachedPermissions: Awaited<ReturnType<typeof resolvePermissions>> | null = null;

    // BUG-M5 FIX: Helper to get permission metadata for card context audit trail
    // Returns undefined when permissions haven't been resolved yet (saveCardContextAsync handles this gracefully)
    const getPermissionMeta = () => cachedPermissions ? {
      user_role: cachedPermissions.resolvedRole,
      allowed_mcp_servers: cachedPermissions.allowedMcpServers,
    } : undefined;

    // JWT Override: Use JWT-derived email if present (backward compatible)
    // NOTE: session_id is needed for conversation coordination with parallel API calls
    const user_email = jwtUser?.email || requestBody.user_email;
    const conversation_id = requestBody.conversation_id;
    const request_session_id = requestBody.session_id; // Used for coordinator key

    // Log JWT override (email only)
    if (jwtUser) {
      console.log(
        "[JWT Override] /get_all_metrics: email=" + user_email + " " +
        "(body had: email=" + requestBody.user_email + ")"
      );
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // CONVERSATION THREADING:
    // Use ConversationCoordinator to ensure parallel API calls (chat + cards) share
    // the same conversation_id when called simultaneously without a conversation_id.
    // ═══════════════════════════════════════════════════════════════════════════
    const isBypassMode = conversation_id === "session_test" || conversation_id === "default_conversation";

    const { conversationId: effectiveConversationId, wasCoordinated, coordinatedWith } =
      getCoordinatedConversationId(
        conversation_id,
        request_session_id,  // Use session_id from request for coordination key
        user_email,
        'cards'  // Caller identifier
      );

    if (wasCoordinated) {
      console.log(`[get_all_metrics] Using COORDINATED conversation_id: ${effectiveConversationId} (with ${coordinatedWith})`);
    }

    // conversation_id is the PRIMARY identifier for "where user is chatting from"
    // Generated conversation_id is returned to frontend for subsequent requests
    const sessionId = effectiveConversationId;

    console.log(`⚡ get_all_metrics => query="${query}", project=${projectName}, card=${cardName}, timePeriod=${timePeriod}, session=${sessionId}, conversation_id=${effectiveConversationId}, bypass=${isBypassMode}, coordinated=${wasCoordinated}`);

    // ====================================================================
    // VULNERABILITY CARD FIX: Handle undefined/null/NA projectName and cardName
    // Frontend may send NA values when intent extraction returned vulnerability
    // Also handle 'string'/'number' which Swagger sends as placeholder when user doesn't fill fields
    // ====================================================================
    const cardLower = cardName?.toLowerCase?.() || '';
    const isVulnerabilityCard = cardLower === 'vulnerability' || cardLower === 'vulnerabilities' || cardLower === 'vuln';
    const isProjectMissing = !projectName || projectName === 'undefined' || projectName === 'null' || projectName === 'NA' || projectName === 'string';
    const isCardMissing = !cardName || cardName === 'undefined' || cardName === 'null' || cardName === 'NA' || cardName === 'string';

    // If both cardName and projectName are NA/missing, default to vulnerability card
    // This happens when frontend sends NA values after intent extraction
    if (isCardMissing && isProjectMissing) {
      console.log(`[CardsAPI] Both project and card are NA/missing - defaulting to vulnerability card with 'all' platforms`);
      projectName = 'all';
      cardName = 'vulnerability';
    } else if (isVulnerabilityCard && isProjectMissing) {
      console.log(`[CardsAPI] Vulnerability card with missing project - defaulting to 'all' platforms`);
      projectName = 'all';
    }

    // ====================================================================
    // INTENT EXTRACTION LOGIC (NEW) - Query mode overrides explicit params
    // ====================================================================
    // Also check for "undefined" string which can happen when frontend sends undefined as string
    if (query && query.trim() !== '' && query.trim().toLowerCase() !== 'undefined') {
      console.log(`[CardsAPI] Query mode: extracting intent from "${query}"`);

      // Input sanitization for query parameter
      if (query.length > 500) {
        return c.json({
          status: "error",
          message: "Query too long (max 500 characters)",
          conversation_id: effectiveConversationId,  // ✅ FIXED: Add conversation_id
        }, 400);
      }

      // Check for suspicious patterns (basic XSS/injection prevention)
      const dangerousPatterns = /<script|javascript:|onerror=|onclick=/i;
      if (dangerousPatterns.test(query)) {
        console.warn(`[CardsAPI] Suspicious query detected: ${query}`);
        return c.json({
          status: "error",
          message: "Invalid query format",
          conversation_id: effectiveConversationId,  // ✅ FIXED: Add conversation_id
        }, 400);
      }

      try {
        // Step 1a: Load last 2 user questions from conversation history (if available)
        const historyStartTime = Date.now();
        let previousQuestions: string[] = [];
        if (effectiveConversationId &&
            effectiveConversationId !== "session_test" &&
            effectiveConversationId !== "default_conversation") {
          try {
            const msgHist = await getMsgHist(
              user_email || effectiveConversationId,
              effectiveConversationId,
              2 // Last 2 turns
            );

            // Extract just the user questions (ignore answers)
            if (msgHist && msgHist.length > 0) {
              previousQuestions = msgHist
                .map(turn => turn.question)
                .filter(q => q && q.trim() !== '');

              console.log(`[CardsAPI] Loaded ${previousQuestions.length} previous questions for context`);
            }
          } catch (error) {
            console.warn('[CardsAPI] Failed to load conversation history:', error);
            // Continue without context - fail gracefully
          }
        }
        console.log(`[PERF] ⏱️ Conversation history load: ${Date.now() - historyStartTime}ms`);

        // Step 1a.5: FAST PATH - Deterministic parser for frontend filter re-queries
        // When user changes filters via UI dropdowns, the frontend generates a structured query like:
        // "Vulnerability analysis for Windows Server filtered by type: OS, hosted at: OnPrem, severity: High, Medium, aging: 0-60 Days"
        // We parse this deterministically (no LLM needed) — faster, reliable, and supports multi-select
        // BULLETPROOF: Only activates when BOTH conditions are met:
        //   1. Query matches exact "Vulnerability analysis for X filtered by Y" format
        //   2. "filtered by" is REQUIRED (ensures this came from the UI filter dropdown, not user typing)
        //   3. Platform name must be a known platform or "All Platforms"
        const KNOWN_PLATFORMS = [
          'all platforms',
          'windows server',
          'linux server',
          'esxi/vcenter',   // Combined ESX Server + VMware vCenter Server Object
          'aix server',
          'hadoop',
          'appliance',
          'windows - ms sql',
          'network',        // Aggregate all network devices
          'ip router',      // Specific network device
          'ip switch',      // Specific network device
          'ip firewall',    // Specific network device
          'application'     // Infrastructure platform
        ];
        // Match with filters: "Vulnerability analysis for X filtered by Y"
        // OR platform-only: "Vulnerability analysis for X" (no filters — e.g., user only changed platform dropdown)
        const structuredVulnMatch = query.match(/^Vulnerability analysis for (.+?)\s+filtered by (.+)$/i)
          || query.match(/^Vulnerability analysis for (.+)$/i);
        let extractionResult;

        if (structuredVulnMatch) {
          const platformRaw = structuredVulnMatch[1]?.trim();

          // Validate platform name against known platforms — supports multi-platform (comma-separated)
          // e.g., "Windows Server, Linux Server" → validate each individually
          // FUZZY MATCHING: Accept variations like "Windows" (short) or "Windows Server" (full)
          const platformParts = platformRaw ? platformRaw.split(',').map(p => p.trim()).filter(Boolean) : [];
          const isPlatformValid = platformParts.length > 0 && platformParts.every(p => {
            const pLower = p.toLowerCase();
            // Check if platform matches any known platform (fuzzy: contains or is contained by)
            return KNOWN_PLATFORMS.some(known =>
              pLower.includes(known) || known.includes(pLower) || pLower === known
            );
          });
          if (!isPlatformValid) {
            console.log(`[CardsAPI] FAST PATH: Platform '${platformRaw}' not in known list — falling back to LLM extraction`);
          }

          // Only use fast path if all platforms are valid
          if (isPlatformValid) {
          const parsedStartTime = Date.now();
          const filterString = structuredVulnMatch[2]?.trim() || '';

          // Parse platform - "All Platforms" means no specific platform
          const platformName = (platformRaw && platformRaw.toLowerCase() !== 'all platforms')
            ? platformRaw
            : undefined;

          // Parse individual filters from "type: OS, NON-OS, hosted at: OnPrem, severity: High, Medium, aging: 0-60 Days, 60-90 Days"
          // Strategy: find each known key prefix and extract everything until the next key prefix
          const filterKeys = ['type:', 'hosted at:', 'severity:', 'aging:'];
          const filterPositions: { key: string; start: number }[] = [];

          for (const key of filterKeys) {
            const idx = filterString.toLowerCase().indexOf(key.toLowerCase());
            if (idx !== -1) {
              filterPositions.push({ key, start: idx });
            }
          }

          // Sort by position to extract value ranges
          filterPositions.sort((a, b) => a.start - b.start);

          const filterValues: Record<string, string> = {};
          for (let i = 0; i < filterPositions.length; i++) {
            const pos = filterPositions[i]!;
            const valueStart = pos.start + pos.key.length;
            const nextPos = filterPositions[i + 1];
            const valueEnd = nextPos ? nextPos.start : filterString.length;
            // Extract value, trim leading/trailing commas and whitespace
            filterValues[pos.key] = filterString.slice(valueStart, valueEnd).replace(/,\s*$/, '').trim();
          }

          extractionResult = {
            projectNames: [] as string[],
            metricCategory: "vulnerability" as string,
            timePeriodDays: "NA" as const,
            platformName,
            vulnerabilityType: filterValues['type:'] || undefined,
            hostedAt: filterValues['hosted at:'] || undefined,
            severity: filterValues['severity:'] || undefined,
            aging: filterValues['aging:']?.replace(/\s*Days?/gi, '').trim() || undefined,
          };

          console.log(`[PERF] ⏱️ Deterministic filter parse: ${Date.now() - parsedStartTime}ms (skipped LLM)`);
          console.log(`[CardsAPI] FAST PATH: Parsed structured vulnerability query:`, JSON.stringify(extractionResult));
          }
        }

        if (!extractionResult) {
          // Step 1b-PRE: Fast regex pre-classification — skip LLM when deterministic
          const { detectMetricCategory } = await import("../utils/intentKeywords");
          const regexCategory = detectMetricCategory(query);

          if (regexCategory === "sentinelone" || regexCategory === "umbrella" || regexCategory === "silverfort") {
            // Org-wide categories: no project needed
            extractionResult = {
              projectNames: [],
              metricCategory: regexCategory,
              timePeriodDays: "30",
            };
            console.log(`[PERF] ⏱️ Regex pre-classification: ${regexCategory} (skipped LLM)`);
          } else if (["quality", "functional", "performance", "snyk", "sprintdata"].includes(regexCategory)) {
            // Project-required categories: attempt fast project extraction
            const { extractProjectNamesFromText } = await import("../utils/semantic-similarity");
            const projects = extractProjectNamesFromText(query);
            if (projects.length > 0) {
              extractionResult = {
                projectNames: projects,
                metricCategory: regexCategory,
                timePeriodDays: "NA",
              };
              console.log(`[PERF] ⏱️ Regex pre-classification: ${regexCategory} + projects=${JSON.stringify(projects)} (skipped LLM)`);
            }
            // If no project found, fall through to LLM extraction
          }
        }

        if (!extractionResult) {
          // Step 1b: Extract intent using LLM with optional conversation context
          const llmStartTime = Date.now();
          extractionResult = await extractIntentWithLLM(query, previousQuestions);
          console.log(`[PERF] ⏱️ LLM intent extraction: ${Date.now() - llmStartTime}ms`);

          console.log(
            `[CardsAPI] LLM extraction result:`,
            JSON.stringify(extractionResult)
          );
        }

        // Normalize "snyk" → "quality": Snyk is displayed as part of the code quality card
        if (extractionResult.metricCategory === "snyk") {
          console.log(`[CardsAPI] Normalizing metricCategory: snyk → quality`);
          extractionResult.metricCategory = "quality";
        }

        // Step 1c: BUG-C1 FIX: Detect remediation progress queries early but defer intercept until AFTER permission gate
        // Previously this block returned data at line 4292 BEFORE the permission gate at line 4368,
        // allowing any user to access vulnerability remediation data regardless of role.
        const isRemediationProgressQuery = RemediationProgressService.isRemediationProgressQuestion(query);
        if (isRemediationProgressQuery) {
          console.log(`[CardsAPI] Detected remediation progress query - will intercept after permission gate`);
          // Force metricCategory to "vulnerability" so permission gate checks the correct category
          extractionResult.metricCategory = "vulnerability";
        }

        // Step 2: Handle NA case (unclear question) - Return 500 as per user decision
        if (extractionResult.metricCategory === "NA") {
          console.warn(`[CardsAPI] Query resulted in NA intent, cannot process`);
          return c.json(
            {
              status: "error",
              message: "Unable to extract clear intent from query. Query may be unclear or off-topic.",
              query: query,
              hint: "Try being more specific or use projectName/metricName parameters",
              conversation_id: effectiveConversationId,  // ✅ FIXED: Add conversation_id
            },
            500
          );
        }

        // Step 3: Handle unsupported card types - Return 400
        const supportedCards = ["performance", "functional", "quality", "operational", "application_info", "sprintdata", "vulnerability", "umbrella", "sentinelone", "silverfort", "dynatrace", "datadog", "silverfort_data", "itam_data", "jira_tickets", "teamcomparison", "performancecomparison", "qualitycomparison", "functionalcomparison", "jira_data", "servicenow_data"];
        if (!supportedCards.includes(extractionResult.metricCategory)) {
          return c.json({
            status: "error",
            message: `Card type '${extractionResult.metricCategory}' is not supported`,
            extracted_card_type: extractionResult.metricCategory,
            supported_cards: supportedCards,
            conversation_id: effectiveConversationId,  // ✅ FIXED: Add conversation_id
          }, 400);
        }

        // Pre-routing: deduplicate project names via fuzzy matching before deciding comparison vs single-project
        // This prevents "mqseries messagebroker ics" (3 tokens → 1 project) from being routed as comparison
        // Also sets flag to skip redundant fuzzy matching in downstream handlers
        let preRoutingFuzzyDone = false;
        if (extractionResult.projectNames && extractionResult.projectNames.length >= 2) {
          const dedupedNames = await applyFuzzyMatching(extractionResult.projectNames);
          preRoutingFuzzyDone = true;
          if (dedupedNames.length < extractionResult.projectNames.length) {
            console.log(`[CardsAPI] Pre-routing dedup: ${extractionResult.projectNames.length} extracted → ${dedupedNames.length} unique (${JSON.stringify(dedupedNames)})`);
          }
          // Always use the resolved names (even if count didn't change, names may have been fuzzy-resolved)
          extractionResult.projectNames = dedupedNames;
        }

        // Pre-routing override: if LLM returns "quality" with 0 or 2+ projects → upgrade to "qualitycomparison"
        // This is semantic-driven (project count), not keyword-dependent
        if (extractionResult.metricCategory === "quality") {
          const projectCount = extractionResult.projectNames?.length ?? 0;
          if (projectCount === 0 || projectCount >= 2) {
            console.log(`[CardsAPI] Upgrade: "quality" → "qualitycomparison" (projectCount=${projectCount}, intent: ${projectCount === 0 ? "all-apps dashboard" : "multi-app comparison"})`);
            extractionResult.metricCategory = "qualitycomparison";
          }
          // projectCount === 1 → keep as "quality" (single project card)
        }

        // Pre-routing override: if LLM returns "functional" with 0 or 2+ projects → upgrade to "functionalcomparison"
        // This is semantic-driven (project count), not keyword-dependent
        if (extractionResult.metricCategory === "functional") {
          const projectCount = extractionResult.projectNames?.length ?? 0;
          if (projectCount === 0 || projectCount >= 2) {
            console.log(`[CardsAPI] Upgrade: "functional" → "functionalcomparison" (projectCount=${projectCount}, intent: ${projectCount === 0 ? "all-teams dashboard" : "multi-app comparison"})`);
            extractionResult.metricCategory = "functionalcomparison";
          }
          // projectCount === 1 → keep as "functional" (single project card)
        }

        // C5 FIX: Add missing performance → performancecomparison upgrade
        // Same semantic-driven pattern as quality and functional upgrades
        if (extractionResult.metricCategory === "performance") {
          const projectCount = extractionResult.projectNames?.length ?? 0;
          if (projectCount === 0 || projectCount >= 2) {
            console.log(`[CardsAPI] Upgrade: "performance" → "performancecomparison" (projectCount=${projectCount}, intent: ${projectCount === 0 ? "all-apps dashboard" : "multi-app comparison"})`);
            extractionResult.metricCategory = "performancecomparison";
          }
          // projectCount === 1 → keep as "performance" (single project card)
        }

        // Post-dedup downgrade: if LLM returned comparison but dedup reduced to 1 project, downgrade to single-project
        // e.g. "code quality for mqseries messagebroker ics" → LLM extracts 3 tokens as qualitycomparison → dedup to 1 → quality
        if (extractionResult.metricCategory === "qualitycomparison" && (extractionResult.projectNames?.length ?? 0) === 1) {
          console.log(`[CardsAPI] Downgrade: "qualitycomparison" → "quality" (only 1 unique project after dedup: ${extractionResult.projectNames![0]})`);
          extractionResult.metricCategory = "quality";
        }
        if (extractionResult.metricCategory === "functionalcomparison" && (extractionResult.projectNames?.length ?? 0) === 1) {
          console.log(`[CardsAPI] Downgrade: "functionalcomparison" → "functional" (only 1 unique project after dedup: ${extractionResult.projectNames![0]})`);
          extractionResult.metricCategory = "functional";
        }
        if (extractionResult.metricCategory === "performancecomparison" && (extractionResult.projectNames?.length ?? 0) === 1) {
          console.log(`[CardsAPI] Downgrade: "performancecomparison" → "performance" (only 1 unique project after dedup: ${extractionResult.projectNames![0]})`);
          extractionResult.metricCategory = "performance";
        }

        // === PERMISSION GATE (reuses chat stream resolvePermissions + checkPermission logic) ===
        // Runs AFTER quality/functional upgrade overrides so metricCategory is finalized
        // BUG-7 FIX: Store resolved permissions so the direct path below can reuse them
        const cardPermissions = await resolvePermissions(
          jwtUser?.groups,
          jwtUser?.email,
          requestBody.user_role
        );
        permissionsResolved = true;
        cachedPermissions = cardPermissions;

        const cardGateResult = checkPermission(cardPermissions, extractionResult.metricCategory);

        if (!cardGateResult.allowed) {
          const deniedCategory = cardGateResult.deniedCategory || extractionResult.metricCategory;
          console.log(`[PermissionGate] DENIED Cards: User ${user_email} (role=${cardPermissions.resolvedRole}) cannot access "${deniedCategory}". Allowed: [${cardPermissions.allowedMcpServers.join(", ")}]`);

          // BUG-15 FIX: Async audit log for cards denial (same pattern as chat endpoints)
          try {
            const { pgSessionClient } = await import("../setup");
            pgSessionClient.insertSession({
              id: crypto.randomUUID(),
              session_id: `cards-audit-${Date.now()}`,
              user_email: user_email || "unknown",
              conversation_id: effectiveConversationId,
              question: query || `[Cards] ${deniedCategory}`,
              answer: cardGateResult.denialResponse!,
              metadata: { permission_denied: true, denied_category: deniedCategory, endpoint: "/v1/cards/get_all_metrics" },
              session_expire_ts: new Date(Date.now() + 24 * 60 * 60 * 1000),
            }).catch((e: any) => console.error("[PermissionGate] Cards audit log error (non-critical):", e));
          } catch (e) { /* non-critical */ }

          return c.json({
            status: "error",
            error: "permission_denied",
            message: cardGateResult.denialResponse,
            denied_category: deniedCategory,
            allowed_categories: cardPermissions.allowedMcpServers,
            conversation_id: effectiveConversationId,
            timestamp: new Date().toISOString(),
          }, 403);
        }

        // Direct Jira / ServiceNow Postgres demo tables — short-circuit (no MCP, no fuzzy project card)
        if (extractionResult.metricCategory === "jira_data" || extractionResult.metricCategory === "servicenow_data") {
          try {
            const projectCtx = (extractionResult.projectNames ?? []).filter(Boolean).join(", ");
            const enrichedQuery = projectCtx ? `${query} [application context: ${projectCtx}]` : query;
            console.log(
              `[CardsAPI] directdb card: ${extractionResult.metricCategory} projects=[${projectCtx || "none"}] queryLen=${query.length}`,
            );
            const directResult =
              extractionResult.metricCategory === "jira_data"
                ? await getCardsJiraDataDirectClient().naturalLanguageQuery(enrichedQuery)
                : await getCardsServiceNowDirectClient().naturalLanguageQuery(enrichedQuery);

            const summaryText =
              directResult.format === "no_data"
                ? directResult.summary ?? "No matching records found."
                : directResult.summary ?? `${directResult.row_count} row(s) returned.`;

            const dataBlocks: any[] = [
              {
                id: uuidv4(),
                type: "data",
                category: 2,
                cardKey: `${extractionResult.metricCategory}_summary`,
                title: extractionResult.metricCategory === "jira_data" ? "Jira (direct database)" : "ServiceNow (direct database)",
                contentType: "metric-list",
                primaryMetric: {
                  label: "Result",
                  value: directResult.format === "no_data" ? "No data" : `${directResult.row_count} rows`,
                  valueColor: directResult.format === "no_data" ? "#6b7280" : "#3b82f6",
                },
                metrics: [{ name: "Summary", value: summaryText, valueColor: "#374151" }],
              },
            ];

            if (
              directResult.format === "table" &&
              directResult.headers?.length &&
              directResult.rows?.length
            ) {
              const cols = directResult.headers.map((h) => ({ key: h, label: h }));
              dataBlocks.push({
                id: uuidv4(),
                type: "data",
                category: 2,
                cardKey: `${extractionResult.metricCategory}_table`,
                title: "Query results",
                contentType: "filterable-table",
                columns: cols,
                rows: directResult.rows,
                pagination: { pageSize: 25, enabled: true },
                export: { csv: true },
              });
            }

            return c.json({
              status: "success",
              card_name: extractionResult.metricCategory,
              application_name: projectCtx || "organization-wide",
              data: dataBlocks,
              timePeriod: extractionResult.timePeriodDays,
              directdb_log: directResult.log,
              conversation_id: effectiveConversationId,
              cached: false,
              timestamp: new Date().toISOString(),
            });
          } catch (directErr: any) {
            console.error(`[CardsAPI] directdb card error: ${directErr?.message ?? directErr}`);
            return c.json(
              {
                status: "error",
                message: `Direct database query failed: ${directErr?.message ?? String(directErr)}`,
                card_name: extractionResult.metricCategory,
                conversation_id: effectiveConversationId,
                timestamp: new Date().toISOString(),
              },
              500,
            );
          }
        }

        // BUG-C1 FIX: Remediation progress intercept — now runs AFTER permission gate
        // Previously at Step 1c (before permission gate), allowing unauthorized access to vulnerability data
        if (isRemediationProgressQuery) {
          console.log(`[CardsAPI] Post-permission intercept: Remediation progress analysis query`);

          try {
            const progressService = getRemediationProgressService();
            const progressData = await progressService.getRemediationProgressData();

            if (!progressData) {
              return c.json({
                status: "error",
                message: "Failed to fetch remediation progress data",
                conversation_id: effectiveConversationId,
              }, 500);
            }

            // Build period context (for header "Comparing" section)
            const periodContext = {
              label: "Comparing",
              lastMonth: progressData.periodLabels.lastMonth,
              currentMonth: progressData.periodLabels.currentMonth,
              days: 30,
            };

            // Build summary cards with all labels from backend
            const summaryCards = {
              title: "Summary",
              cards: [
                {
                  key: "netChange",
                  label: "Net Change",
                  value: progressData.summary.netChange,
                  formatted: `${progressData.summary.netChange > 0 ? '-' : '+'}${Math.abs(progressData.summary.netChange).toLocaleString()}`,
                  subLabel: "vulnerabilities",
                  type: progressData.summary.netChange > 0 ? "positive" : "negative",
                },
                {
                  key: "avgChange",
                  label: "Avg Change",
                  value: progressData.summary.avgChangePercent,
                  formatted: `${progressData.summary.avgChangePercent}%`,
                  subLabel: "across combinations",
                  type: progressData.summary.avgChangePercent < 0 ? "positive" : "negative",
                },
                {
                  key: "improving",
                  label: "Improving",
                  value: progressData.summary.improvingCount,
                  formatted: `${progressData.summary.improvingCount}`,
                  subLabel: "combinations",
                  type: "positive",
                },
                {
                  key: "declining",
                  label: "Declining",
                  value: progressData.summary.decliningCount,
                  formatted: `${progressData.summary.decliningCount}`,
                  subLabel: "combinations",
                  type: "negative",
                },
              ],
            };

            // Helper to calculate severity mix totals and percentages for UI bar chart
            const calculateSeverityMix = (current: any) => {
              const sumBySeverity = (sev: string) =>
                (current[sev]?.age0 || 0) + (current[sev]?.age60 || 0) + (current[sev]?.age90 || 0);

              const totals = {
                zeroDay: sumBySeverity('zeroDay'),
                critical: sumBySeverity('critical'),
                high: sumBySeverity('high'),
                others: sumBySeverity('others'),
              };

              const total = totals.zeroDay + totals.critical + totals.high + totals.others;

              const percentages = total > 0 ? {
                zeroDay: Math.round((totals.zeroDay / total) * 1000) / 10,
                critical: Math.round((totals.critical / total) * 1000) / 10,
                high: Math.round((totals.high / total) * 1000) / 10,
                others: Math.round((totals.others / total) * 1000) / 10,
              } : { zeroDay: 0, critical: 0, high: 0, others: 0 };

              return { totals, percentages, total };
            };

            // Build top performers section
            const topPerformers = {
              title: "Most Progress (Top 3)",
              icon: "↑",
              type: "positive",
              items: progressData.topPerformers.map((combo: any, index: number) => ({
                ...combo,
                rank: index + 1,
                changeFormatted: `${combo.weightedChangePercent > 0 ? '+' : ''}${combo.weightedChangePercent.toFixed(1)}%`,
                countFormatted: `${combo.lastMonthTotal} → ${combo.currentTotal}`,
                severityMix: calculateSeverityMix(combo.current),
              })),
            };

            // Build bottom performers section
            const bottomPerformers = {
              title: "Least Progress (Bottom 3)",
              icon: "↓",
              type: "negative",
              items: progressData.bottomPerformers.map((combo: any, index: number) => ({
                ...combo,
                rank: progressData.combinations.length - 2 + index,
                changeFormatted: `${combo.weightedChangePercent > 0 ? '+' : ''}${combo.weightedChangePercent.toFixed(1)}%`,
                countFormatted: `${combo.lastMonthTotal} → ${combo.currentTotal}`,
                severityMix: calculateSeverityMix(combo.current),
              })),
            };

            // Build filter options
            const filters = {
              label: "Filter by Status",
              options: [
                { key: "all", label: "All" },
                { key: "improving", label: "Improving" },
                { key: "steady", label: "Steady" },
                { key: "stagnant", label: "Stagnant" },
                { key: "declining", label: "Declining" },
              ],
            };

            // Build data table with all labels
            const dataTable = {
              title: "All Combinations",
              labels: {
                platform: "Platform",
                vulnType: "Vuln Type",
                location: "Location",
                lastMonth: "Last Month",
                current: "Current",
                change: "Change",
                severityMix: "Severity Mix",
                weighted: "Weighted",
                status: "Status",
              },
              combinations: progressData.combinations.map((combo: any) => ({
                ...combo,
                changeFormatted: `${combo.change >= 0 ? '+' : ''}${combo.change} (${combo.changePercent > 0 ? '+' : ''}${combo.changePercent.toFixed(1)}%)`,
                weightedFormatted: `${combo.weightedChangePercent > 0 ? '+' : ''}${combo.weightedChangePercent.toFixed(1)}%`,
                severityMix: calculateSeverityMix(combo.current),
              })),
            };

            // Build legend with all severity/age weights and colors
            const legend = {
              title: "Severity weights",
              severityWeights: [
                { key: "zeroDay", label: "Zero Day", weight: "4x", color: "#ef4444" },
                { key: "critical", label: "Critical", weight: "3x", color: "#f97316" },
                { key: "high", label: "High", weight: "2x", color: "#eab308" },
                { key: "others", label: "Others", weight: "1x", color: "#6b7280" },
              ],
              ageWeights: [
                { key: "age90", label: "90+ days", weight: "3x" },
                { key: "age60", label: "60-90 days", weight: "2x" },
                { key: "age0", label: "0-60 days", weight: "1x" },
              ],
            };

            // Build status config with icons and colors
            const statusConfig = {
              improving: { label: "Improving", icon: "↑", color: "#34d399" },
              steady: { label: "Steady", icon: "→", color: "#60a5fa" },
              stagnant: { label: "Stagnant", icon: "~", color: "#fbbf24" },
              declining: { label: "Declining", icon: "↓", color: "#f87171" },
            };

            // Build single remediation-progress card (clean structure)
            const remediationProgressCard = {
              title: progressData.title,
              subtitle: progressData.subtitle,
              contentType: "remediation-progress",
              periodContext,
              summaryCards,
              topPerformers,
              bottomPerformers,
              filters,
              dataTable,
              legend,
              statusConfig,
              generatedAt: progressData.generatedAt,
            };

            // Return response in clean format (no array wrapper)
            return c.json({
              status: "success",
              data: remediationProgressCard,
              conversation_id: effectiveConversationId,
              timestamp: new Date().toISOString(),
            });
          } catch (progressError: any) {
            console.error(`[CardsAPI] Remediation progress analysis error: ${progressError.message}`);
            return c.json({
              status: "error",
              message: `Failed to generate remediation progress analysis: ${progressError.message}`,
              conversation_id: effectiveConversationId,
            }, 500);
          }
        }

        // Step 4: Handle VULNERABILITY queries - ALWAYS use platformName, ignore projectNames
        // For vulnerability dashboard, platform filtering is the only relevant filter
        // Project names are intentionally ignored for this card type
        let skipFuzzyMatching = false;
        if (extractionResult.metricCategory === "vulnerability") {
          // Step 4.0a: Check for vulnerability trend COMPARISON (two teams)
          // Must be checked BEFORE single-team trend since comparison queries also match trend patterns
          // Triggered by: "compare vulnerability trends for windows os onprem and linux os hadoop"
          if (VulnerabilityTrendAnalysisService.isTeamTrendComparisonQuestion(query)) {
            console.log(`[CardsAPI] Vulnerability trend COMPARISON query detected`);

            try {
              const trendService = getVulnerabilityTrendAnalysisService();

              // Parse TWO team filters from query
              const { groupA: filterA, groupB: filterB } =
                VulnerabilityTrendAnalysisService.parseTwoTeamFilters(query);
              console.log(`[CardsAPI] Parsed comparison filters: A=(${filterA.platform}/${filterA.vulnerabilityType}/${filterA.location}), B=(${filterB.platform}/${filterB.vulnerabilityType}/${filterB.location})`);

              // Determine time range (default 6 months)
              const timeRangeMonths = typeof extractionResult.timePeriodDays === 'number'
                ? Math.min(Math.max(Math.ceil(extractionResult.timePeriodDays / 30), 3), 12)
                : 6;

              // Build cache key from sorted filter signatures
              const filterSigA = `${filterA.platform}_${filterA.vulnerabilityType}_${filterA.location}`.toLowerCase();
              const filterSigB = `${filterB.platform}_${filterB.vulnerabilityType}_${filterB.location}`.toLowerCase();
              const vulnTrendCompCacheKey = [filterSigA, filterSigB].sort().join("__vs__");

              // Fetch dropdown options + BOTH teams' trend data IN PARALLEL
              const metricsClient = getVulnerabilityMetricsClient();
              const cacheClient = getCardCacheClient();

              // Check cache first
              const vulnTrendCompCacheResult = await cacheClient.get("vuln_trend_comparison", vulnTrendCompCacheKey, undefined, timeRangeMonths);
              if (vulnTrendCompCacheResult.hit && vulnTrendCompCacheResult.data) {
                console.log(`[CardsAPI] ✅ CACHE HIT: vuln_trend_comparison for ${vulnTrendCompCacheKey} (age: ${vulnTrendCompCacheResult.age}s)`);
                return c.json({
                  ...vulnTrendCompCacheResult.data,
                  conversation_id: effectiveConversationId,
                  cached: true,
                  cacheAge: vulnTrendCompCacheResult.age,
                  timestamp: new Date().toISOString(),
                });
              }

              const [platformsCache, vulnTypesCache, hostingLocationsCache] = await Promise.all([
                cacheClient.get("vulnerability_platforms", "dropdown"),
                cacheClient.get("vulnerability_types", "dropdown"),
                cacheClient.get("vulnerability_hosting_locations", "dropdown"),
              ]);

              const dropdownFetches: Record<string, Promise<any>> = {};
              if (!platformsCache.hit || !platformsCache.data) {
                dropdownFetches.platforms = metricsClient.getAvailablePlatforms();
              }
              if (!vulnTypesCache.hit || !vulnTypesCache.data) {
                dropdownFetches.vulnTypes = metricsClient.getAvailableVulnerabilityTypes();
              }
              if (!hostingLocationsCache.hit || !hostingLocationsCache.data) {
                dropdownFetches.hostingLocations = metricsClient.getAvailableHostingLocations();
              }

              // Fetch BOTH teams + dropdowns in ONE Promise.all
              const [trendDataA, trendDataB, ...dropdownResults] = await Promise.all([
                trendService.getTrendAnalysisData(filterA.platform, filterA.vulnerabilityType, filterA.location, timeRangeMonths),
                trendService.getTrendAnalysisData(filterB.platform, filterB.vulnerabilityType, filterB.location, timeRangeMonths),
                ...Object.values(dropdownFetches),
              ]);

              // Resolve dropdown data from cache or fresh fetch
              let fetchIdx = 0;

              let availablePlatforms: Array<{ name: string; count: number }>;
              if (platformsCache.hit && platformsCache.data) {
                availablePlatforms = platformsCache.data;
              } else {
                const raw = dropdownResults[fetchIdx++];
                const total = raw.reduce((s: number, p: any) => s + p.count, 0);
                availablePlatforms = [{ name: "All Platforms", count: total }, ...raw];
                cacheClient.set("vulnerability_platforms", "dropdown", availablePlatforms).catch(() => {});
              }

              let availableVulnTypes: Array<{ name: string; count: number }>;
              if (vulnTypesCache.hit && vulnTypesCache.data) {
                availableVulnTypes = vulnTypesCache.data;
              } else {
                const raw = dropdownResults[fetchIdx++];
                const total = raw.reduce((s: number, t: any) => s + t.count, 0);
                availableVulnTypes = [{ name: "All Types", count: total }, ...raw];
                cacheClient.set("vulnerability_types", "dropdown", availableVulnTypes).catch(() => {});
              }

              let availableHostingLocations: Array<{ name: string; count: number }>;
              if (hostingLocationsCache.hit && hostingLocationsCache.data) {
                availableHostingLocations = hostingLocationsCache.data;
              } else {
                const raw = dropdownResults[fetchIdx++];
                const total = raw.reduce((s: number, h: any) => s + h.count, 0);
                availableHostingLocations = [{ name: "All Locations", count: total }, ...raw];
                cacheClient.set("vulnerability_hosting_locations", "dropdown", availableHostingLocations).catch(() => {});
              }

              if (!trendDataA || !trendDataB) {
                return c.json({
                  status: "error",
                  message: "Failed to fetch vulnerability trend data for one or both groups",
                  conversation_id: effectiveConversationId,
                }, 500);
              }

              // Shared filter options
              const hostingLocationNames = availableHostingLocations.map((l: { name: string }) => l.name);
              const filterOptions = {
                platforms: availablePlatforms.map((p: { name: string }) => p.name),
                vulnerabilityTypes: availableVulnTypes.map((t: { name: string }) => t.name),
                hostedAt: hostingLocationNames,
              };

              // Shared time range options
              const timeRangeOptions = {
                label: "Time Range",
                selected: `${timeRangeMonths}m`,
                options: [
                  { key: "3m", label: "3M", months: 3 },
                  { key: "6m", label: "6M", months: 6 },
                  { key: "12m", label: "1Y", months: 12 },
                ],
              };

              // Helper to resolve display values for a team's filters
              const resolveFilterDisplay = (
                trendData: any,
                filter: { platform: string; vulnerabilityType: string; location: string },
              ) => {
                const platform = trendData.teamFilter?.platform || filter.platform;
                const vulnerabilityType = trendData.teamFilter?.vulnerabilityType || filter.vulnerabilityType;
                const hostedAt = trendData.teamFilter?.location || filter.location;
                return { platform, vulnerabilityType, hostedAt };
              };

              // Helper to build KPI cards for a team
              const buildKpiCards = (trendData: any) => [
                {
                  key: "detected",
                  label: "Detected",
                  value: trendData.kpis?.detected || 0,
                  formatted: (trendData.kpis?.detected || 0).toLocaleString(),
                  color: "orange",
                },
                {
                  key: "remediated",
                  label: "Remediated",
                  value: trendData.kpis?.remediated || 0,
                  formatted: (trendData.kpis?.remediated || 0).toLocaleString(),
                  color: "green",
                },
                {
                  key: "netChange",
                  label: "Net Change",
                  value: trendData.kpis?.netChange || 0,
                  formatted: `${(trendData.kpis?.netChange || 0) > 0 ? '+' : ''}${(trendData.kpis?.netChange || 0).toLocaleString()}`,
                  type: (trendData.kpis?.netChange || 0) <= 0 ? "positive" : "negative",
                  trend: (trendData.kpis?.netChange || 0) <= 0 ? "down" : "up",
                  icon: (trendData.kpis?.netChange || 0) <= 0 ? "trending-down" : "trending-up",
                  color: (trendData.kpis?.netChange || 0) <= 0 ? "green" : "red",
                },
                {
                  key: "remediationRate",
                  label: "Rem. Rate",
                  value: trendData.kpis?.remediationRate || 0,
                  formatted: `${(trendData.kpis?.remediationRate || 0).toFixed(1)}%`,
                  color: "blue",
                },
                {
                  key: "currentOpen",
                  label: "Current Open",
                  value: trendData.kpis?.currentOpen || 0,
                  formatted: (trendData.kpis?.currentOpen || 0).toLocaleString(),
                  color: "default",
                },
              ];

              // Helper to build age buckets for a team
              const buildAgeBuckets = (trendData: any) =>
                (trendData.ageBuckets || []).map((bucket: any) => ({
                  ...bucket,
                  severityMix: {
                    totals: {
                      critical: bucket.critical || 0,
                      high: bucket.high || 0,
                      medium: bucket.medium || 0,
                      low: bucket.low || 0,
                    },
                    percentages: bucket.total > 0 ? {
                      critical: Math.round((bucket.critical / bucket.total) * 1000) / 10,
                      high: Math.round((bucket.high / bucket.total) * 1000) / 10,
                      medium: Math.round((bucket.medium / bucket.total) * 1000) / 10,
                      low: Math.round((bucket.low / bucket.total) * 1000) / 10,
                    } : { critical: 0, high: 0, medium: 0, low: 0 },
                  },
                }));

              const filtersA = resolveFilterDisplay(trendDataA, filterA);
              const filtersB = resolveFilterDisplay(trendDataB, filterB);

              // Section 1: Teams context (like appsContext in performance comparison)
              const teamsContext = {
                label: "Comparing",
                teams: [
                  {
                    key: "groupA",
                    label: "Group A",
                    color: "#3b82f6",
                    filters: filtersA,
                    display: `${filtersA.platform} / ${filtersA.vulnerabilityType} / ${filtersA.hostedAt}`,
                  },
                  {
                    key: "groupB",
                    label: "Group B",
                    color: "#a78bfa",
                    filters: filtersB,
                    display: `${filtersB.platform} / ${filtersB.vulnerabilityType} / ${filtersB.hostedAt}`,
                  },
                ],
              };

              // Section 2: KPI comparison with both teams' data side-by-side
              const kpiKeys = ["detected", "remediated", "netChange", "remediationRate", "currentOpen"] as const;
              const kpiLabels: Record<string, string> = {
                detected: "Detected", remediated: "Remediated", netChange: "Net Change",
                remediationRate: "Rem. Rate", currentOpen: "Current Open",
              };
              const kpiCardsA = buildKpiCards(trendDataA);
              const kpiCardsB = buildKpiCards(trendDataB);

              const kpiComparison = {
                title: "Key Metrics Comparison",
                labels: kpiLabels,
                metrics: kpiKeys.map(key => {
                  const valA = trendDataA.kpis?.[key] || 0;
                  const valB = trendDataB.kpis?.[key] || 0;
                  const cardA = kpiCardsA.find((c: any) => c.key === key)!;
                  const cardB = kpiCardsB.find((c: any) => c.key === key)!;
                  const lowerIsBetter = key === "netChange" || key === "currentOpen";
                  const winner = valA === valB ? "tie"
                    : lowerIsBetter
                      ? (valA < valB ? "groupA" : "groupB")
                      : (valA > valB ? "groupA" : "groupB");
                  return {
                    key,
                    label: kpiLabels[key],
                    groupA: { value: valA, formatted: cardA.formatted, color: cardA.color, ...((cardA as any).trend ? { trend: (cardA as any).trend, icon: (cardA as any).icon, type: (cardA as any).type } : {}) },
                    groupB: { value: valB, formatted: cardB.formatted, color: cardB.color, ...((cardB as any).trend ? { trend: (cardB as any).trend, icon: (cardB as any).icon, type: (cardB as any).type } : {}) },
                    winner,
                  };
                }),
              };

              // Section 3: Trend chart with both teams' data
              const trendChart = {
                type: "chart",
                title: "Trend Comparison",
                axisLabels: { x: "Month", y: "Count" },
                legend: {
                  groupA: { label: "Group A", color: "#3b82f6", display: `${filtersA.platform} / ${filtersA.vulnerabilityType} / ${filtersA.hostedAt}` },
                  groupB: { label: "Group B", color: "#a78bfa", display: `${filtersB.platform} / ${filtersB.vulnerabilityType} / ${filtersB.hostedAt}` },
                },
                data: {
                  groupA: trendDataA.trendData || [],
                  groupB: trendDataB.trendData || [],
                },
                viewModes: {
                  label: "View",
                  selected: "combined",
                  options: [
                    { key: "combined", label: "Cumulative", chartType: "line" },
                    { key: "detection", label: "Detection", chartType: "bar" },
                    { key: "remediation", label: "Remediation", chartType: "bar" },
                  ],
                },
                dimensions: {
                  label: "View by",
                  selected: "overall",
                  options: [
                    { key: "overall", label: "Overall" },
                    { key: "severity", label: "By Severity" },
                    { key: "age", label: "By Age" },
                  ],
                },
                severityFilters: {
                  label: "Filter",
                  options: [
                    { key: "critical", label: "Critical", color: "#ef4444" },
                    { key: "high", label: "High", color: "#f97316" },
                    { key: "medium", label: "Medium", color: "#eab308" },
                    { key: "low", label: "Low", color: "#22c55e" },
                  ],
                },
                ageFilters: {
                  label: "Filter",
                  options: [
                    { key: "age0_60", label: "0-60 days", color: "#3b82f6" },
                    { key: "age60_90", label: "60-90 days", color: "#8b5cf6" },
                    { key: "age90Plus", label: "90+ days", color: "#ef4444" },
                  ],
                },
              };

              // Section 4: Age buckets comparison with both teams' data
              const ageBucketsComparison = {
                title: "Current Open by Age & Severity",
                groups: {
                  groupA: { buckets: buildAgeBuckets(trendDataA) },
                  groupB: { buckets: buildAgeBuckets(trendDataB) },
                },
              };

              // Build response card (top-level sections like performance comparison)
              const vulnerabilityTrendComparisonCard = {
                title: "Vulnerability Trend Comparison",
                subtitle: "Compare detection & remediation patterns between two groups",
                contentType: "vulnerability-remediation-trend-comparison",
                teamsContext,
                filterOptions,
                timeRangeOptions,
                kpiComparison,
                trendChart,
                ageBucketsComparison,
                severityConfig: {
                  critical: { label: "Critical", color: "#ef4444" },
                  high: { label: "High", color: "#f97316" },
                  medium: { label: "Medium", color: "#eab308" },
                  low: { label: "Low", color: "#22c55e" },
                },
                timeRangeMonths,
                generatedAt: new Date().toISOString(),
              };

              console.log(`[CardsAPI] ✅ Vulnerability trend comparison generated: A=(${filterA.platform}/${filterA.vulnerabilityType}/${filterA.location}), B=(${filterB.platform}/${filterB.vulnerabilityType}/${filterB.location})`);

              // Cache the response (fire-and-forget)
              const vulnTrendCompResponse = {
                status: "success",
                data: vulnerabilityTrendComparisonCard,
              };
              cacheClient.set("vuln_trend_comparison", vulnTrendCompCacheKey, vulnTrendCompResponse, undefined, timeRangeMonths).catch(err => {
                console.error(`[CardsAPI] Failed to cache vuln_trend_comparison: ${err.message}`);
              });

              return c.json({
                ...vulnTrendCompResponse,
                conversation_id: effectiveConversationId,
                timestamp: new Date().toISOString(),
              });
            } catch (compError: any) {
              console.error(`[CardsAPI] Vulnerability trend comparison error: ${compError.message}`);
              return c.json({
                status: "error",
                message: `Failed to generate vulnerability trend comparison: ${compError.message}`,
                conversation_id: effectiveConversationId,
              }, 500);
            }
          }

          // Step 4.0b: Check for team-specific vulnerability trend analysis (single team)
          // Triggered by questions like "show me the windows os onprem team remediation progress"
          // NOTE: Remediation progress analysis is handled earlier (Step 1c) before category check
          if (VulnerabilityTrendAnalysisService.isTeamTrendQuestion(query)) {
            console.log(`[CardsAPI] Vulnerability trend analysis query detected - processing via VulnerabilityTrendAnalysisService`);

            try {
              const trendService = getVulnerabilityTrendAnalysisService();

              // Parse team filter from query
              const teamFilter = VulnerabilityTrendAnalysisService.parseTeamFilter(query);
              console.log(`[CardsAPI] Parsed team filter: platform="${teamFilter.platform}", type="${teamFilter.vulnerabilityType}", location="${teamFilter.location}"`);

              // Override with LLM-extracted values if available
              const platform = extractionResult.platformName || teamFilter.platform;
              const vulnType = extractionResult.vulnerabilityType || teamFilter.vulnerabilityType;
              const location = extractionResult.hostedAt || teamFilter.location;

              // Determine time range (default 6 months)
              const timeRangeMonths = typeof extractionResult.timePeriodDays === 'number'
                ? Math.min(Math.max(Math.ceil(extractionResult.timePeriodDays / 30), 3), 12)
                : 6;

              console.log(`[CardsAPI] Generating vulnerability trend analysis: platform="${platform}", type="${vulnType}", location="${location}", months=${timeRangeMonths}`);

              // Build cache key from filter signature
              const vulnTrendCacheKey = `${platform}_${vulnType}_${location}`.toLowerCase();

              // Fetch dropdown options in parallel with trend data
              const metricsClient = getVulnerabilityMetricsClient();
              const cacheClient = getCardCacheClient();

              // Check cache first
              const vulnTrendCacheResult = await cacheClient.get("vuln_trend_analysis", vulnTrendCacheKey, undefined, timeRangeMonths);
              if (vulnTrendCacheResult.hit && vulnTrendCacheResult.data) {
                console.log(`[CardsAPI] ✅ CACHE HIT: vuln_trend_analysis for ${vulnTrendCacheKey} (age: ${vulnTrendCacheResult.age}s)`);
                return c.json({
                  ...vulnTrendCacheResult.data,
                  conversation_id: effectiveConversationId,
                  cached: true,
                  cacheAge: vulnTrendCacheResult.age,
                  timestamp: new Date().toISOString(),
                });
              }

              // Check cache for dropdown data first
              const [platformsCache, vulnTypesCache, hostingLocationsCache] = await Promise.all([
                cacheClient.get("vulnerability_platforms", "dropdown"),
                cacheClient.get("vulnerability_types", "dropdown"),
                cacheClient.get("vulnerability_hosting_locations", "dropdown"),
              ]);

              // Build promises for any uncached dropdowns
              const dropdownFetches: Record<string, Promise<any>> = {};
              if (!platformsCache.hit || !platformsCache.data) {
                dropdownFetches.platforms = metricsClient.getAvailablePlatforms();
              }
              if (!vulnTypesCache.hit || !vulnTypesCache.data) {
                dropdownFetches.vulnTypes = metricsClient.getAvailableVulnerabilityTypes();
              }
              if (!hostingLocationsCache.hit || !hostingLocationsCache.data) {
                dropdownFetches.hostingLocations = metricsClient.getAvailableHostingLocations();
              }

              // Get structured JSON data for React component rendering (in parallel with dropdown fetches)
              const [trendData, ...dropdownResults] = await Promise.all([
                trendService.getTrendAnalysisData(platform, vulnType, location, timeRangeMonths),
                ...Object.values(dropdownFetches),
              ]);

              // Resolve dropdown data from cache or fresh fetch
              let fetchIdx = 0;

              let availablePlatforms: Array<{ name: string; count: number }>;
              if (platformsCache.hit && platformsCache.data) {
                availablePlatforms = platformsCache.data;
              } else {
                const raw = dropdownResults[fetchIdx++];
                const total = raw.reduce((s: number, p: any) => s + p.count, 0);
                availablePlatforms = [{ name: "All Platforms", count: total }, ...raw];
                cacheClient.set("vulnerability_platforms", "dropdown", availablePlatforms).catch(() => {});
              }

              let availableVulnTypes: Array<{ name: string; count: number }>;
              if (vulnTypesCache.hit && vulnTypesCache.data) {
                availableVulnTypes = vulnTypesCache.data;
              } else {
                const raw = dropdownResults[fetchIdx++];
                const total = raw.reduce((s: number, t: any) => s + t.count, 0);
                availableVulnTypes = [{ name: "All Types", count: total }, ...raw];
                cacheClient.set("vulnerability_types", "dropdown", availableVulnTypes).catch(() => {});
              }

              let availableHostingLocations: Array<{ name: string; count: number }>;
              if (hostingLocationsCache.hit && hostingLocationsCache.data) {
                availableHostingLocations = hostingLocationsCache.data;
              } else {
                const raw = dropdownResults[fetchIdx++];
                const total = raw.reduce((s: number, h: any) => s + h.count, 0);
                availableHostingLocations = [{ name: "All Locations", count: total }, ...raw];
                cacheClient.set("vulnerability_hosting_locations", "dropdown", availableHostingLocations).catch(() => {});
              }

              console.log(`[CardsAPI] Trend analysis dropdown options: ${availablePlatforms.length} platforms, ${availableVulnTypes.length} types, ${availableHostingLocations.length} locations`);

              if (!trendData) {
                return c.json({
                  status: "error",
                  message: "Failed to fetch vulnerability trend data",
                  conversation_id: effectiveConversationId,
                }, 500);
              }

              // Build filter options from available dropdown data (extract name strings for frontend selects)
              // Uses same names as vulnerability cards: platforms, vulnerabilityTypes, hostedAt
              const filterOptions = {
                platforms: availablePlatforms.map((p: { name: string }) => p.name),
                vulnerabilityTypes: availableVulnTypes.map((t: { name: string }) => t.name),
                hostedAt: availableHostingLocations.map((l: { name: string }) => l.name),
              };

              // Build team context (for header "Analyzing" section)
              // Uses same filter key names as vulnerability cards: platform, vulnerabilityType, hostedAt
              const teamContext = {
                label: "Analyzing",
                display: `${platform} / ${vulnType} / ${location}`,
                filters: {
                  platform: trendData.teamFilter?.platform || platform,
                  vulnerabilityType: trendData.teamFilter?.vulnerabilityType || vulnType,
                  hostedAt: trendData.teamFilter?.location || location,
                },
              };

              // Build time range options
              const timeRangeOptions = {
                label: "Time Range",
                selected: `${timeRangeMonths}m`,
                options: [
                  { key: "3m", label: "3M", months: 3 },
                  { key: "6m", label: "6M", months: 6 },
                  { key: "12m", label: "1Y", months: 12 },
                ],
              };

              // Build KPI cards with all labels from backend
              const kpiCards = {
                title: "Key Metrics",
                cards: [
                  {
                    key: "detected",
                    label: "Detected",
                    value: trendData.kpis?.detected || 0,
                    formatted: (trendData.kpis?.detected || 0).toLocaleString(),
                    color: "orange",
                  },
                  {
                    key: "remediated",
                    label: "Remediated",
                    value: trendData.kpis?.remediated || 0,
                    formatted: (trendData.kpis?.remediated || 0).toLocaleString(),
                    color: "green",
                  },
                  {
                    key: "netChange",
                    label: "Net Change",
                    value: trendData.kpis?.netChange || 0,
                    formatted: `${(trendData.kpis?.netChange || 0) > 0 ? '+' : ''}${(trendData.kpis?.netChange || 0).toLocaleString()}`,
                    type: (trendData.kpis?.netChange || 0) <= 0 ? "positive" : "negative",
                    trend: (trendData.kpis?.netChange || 0) <= 0 ? "down" : "up",
                    icon: (trendData.kpis?.netChange || 0) <= 0 ? "trending-down" : "trending-up",
                    color: (trendData.kpis?.netChange || 0) <= 0 ? "green" : "red",
                  },
                  {
                    key: "remediationRate",
                    label: "Rem. Rate",
                    value: trendData.kpis?.remediationRate || 0,
                    formatted: `${(trendData.kpis?.remediationRate || 0).toFixed(1)}%`,
                    color: "blue",
                  },
                  {
                    key: "currentOpen",
                    label: "Current Open",
                    value: trendData.kpis?.currentOpen || 0,
                    formatted: (trendData.kpis?.currentOpen || 0).toLocaleString(),
                    color: "default",
                  },
                ],
              };

              // Build trend chart config with all options and labels
              const trendChart = {
                type: "chart",
                title: "Detection vs Remediation Trend",
                axisLabels: {
                  x: "Month",
                  y: "Count",
                },
                legend: {
                  detection: { label: "Detected", color: "#f97316" },
                  remediation: { label: "Remediated", color: "#10b981" },
                  open: { label: "Open", color: "#8b5cf6" },
                },
                viewModes: {
                  label: "View",
                  selected: "combined",
                  options: [
                    { key: "combined", label: "Cumulative", chartType: "line", color: "#8b5cf6", fillColor: "rgba(139,92,246,0.2)" },
                    { key: "detection", label: "Detection", chartType: "bar", color: "#f97316" },
                    { key: "remediation", label: "Remediation", chartType: "bar", color: "#10b981" },
                  ],
                },
                dimensions: {
                  label: "View by",
                  selected: "overall",
                  options: [
                    { key: "overall", label: "Overall" },
                    { key: "severity", label: "By Severity" },
                    { key: "age", label: "By Age" },
                  ],
                },
                severityFilters: {
                  label: "Filter",
                  options: [
                    { key: "critical", label: "Critical", color: "#ef4444" },
                    { key: "high", label: "High", color: "#f97316" },
                    { key: "medium", label: "Medium", color: "#eab308" },
                    { key: "low", label: "Low", color: "#22c55e" },
                  ],
                },
                ageFilters: {
                  label: "Filter",
                  options: [
                    { key: "age0_60", label: "0-60 days", color: "#3b82f6" },
                    { key: "age60_90", label: "60-90 days", color: "#8b5cf6" },
                    { key: "age90Plus", label: "90+ days", color: "#ef4444" },
                  ],
                },
                data: trendData.trendData || [],
              };

              // Build age buckets section with title and pre-calculated percentages
              const ageBucketsSection = {
                title: "Current Open by Age & Severity",
                buckets: (trendData.ageBuckets || []).map((bucket: any) => ({
                  ...bucket,
                  severityMix: {
                    totals: {
                      critical: bucket.critical || 0,
                      high: bucket.high || 0,
                      medium: bucket.medium || 0,
                      low: bucket.low || 0,
                    },
                    percentages: bucket.total > 0 ? {
                      critical: Math.round((bucket.critical / bucket.total) * 1000) / 10,
                      high: Math.round((bucket.high / bucket.total) * 1000) / 10,
                      medium: Math.round((bucket.medium / bucket.total) * 1000) / 10,
                      low: Math.round((bucket.low / bucket.total) * 1000) / 10,
                    } : { critical: 0, high: 0, medium: 0, low: 0 },
                  },
                })),
              };

              // Build severity config with labels and colors
              const severityConfig = {
                critical: { label: "Critical", color: "#ef4444" },
                high: { label: "High", color: "#f97316" },
                medium: { label: "Medium", color: "#eab308" },
                low: { label: "Low", color: "#22c55e" },
              };

              // Build single vulnerability-remediation-trend card (clean structure)
              const vulnerabilityTrendCard = {
                title: "Vulnerability Trend Analysis",
                subtitle: "Detection & Remediation patterns over time",
                contentType: "vulnerability-remediation-trend",
                teamContext,
                filterOptions,
                timeRangeOptions,
                kpiCards,
                trendChart,
                ageBucketsSection,
                severityConfig,
                timeRangeMonths: trendData.timeRangeMonths,
                generatedAt: trendData.generatedAt,
              };

              // Cache the response (fire-and-forget)
              const vulnTrendResponse = {
                status: "success",
                data: vulnerabilityTrendCard,
              };
              cacheClient.set("vuln_trend_analysis", vulnTrendCacheKey, vulnTrendResponse, undefined, timeRangeMonths).catch(err => {
                console.error(`[CardsAPI] Failed to cache vuln_trend_analysis: ${err.message}`);
              });

              // Return response in clean format (no array wrapper)
              return c.json({
                ...vulnTrendResponse,
                conversation_id: effectiveConversationId,
                timestamp: new Date().toISOString(),
              });
            } catch (trendError: any) {
              console.error(`[CardsAPI] Vulnerability trend analysis error: ${trendError.message}`);
              return c.json({
                status: "error",
                message: `Failed to generate vulnerability trend analysis: ${trendError.message}`,
                conversation_id: effectiveConversationId,
              }, 500);
            }
          }

          // For vulnerability dashboard, use platformName if extracted, otherwise default to "all"
          // NOTE: projectNames are IGNORED for vulnerability queries (platform filtering only)
          if (extractionResult.platformName) {
            console.log(`[CardsAPI] Vulnerability query with platform - using: '${extractionResult.platformName}'`);
            projectName = extractionResult.platformName;
          } else {
            console.log(`[CardsAPI] Vulnerability query without platform - defaulting to 'all'`);
            projectName = "all";
          }
          cardName = "vulnerability";
          timePeriod = extractionResult.timePeriodDays;

          // Extract vulnerabilityType and hostedAt from LLM extraction result
          // These are extracted from natural language queries like "Linux filtered by OS severity hosted at Hadoop"
          // FIX: In query mode, LLM extraction should OVERRIDE default "all" values from frontend
          // The frontend sends "all"/"All Types"/"All Locations" as defaults, but when a user types a natural language query,
          // the extracted filters should take precedence over these defaults.
          const isDefaultValue = (val: string | undefined): boolean => {
            if (!val) return true;
            const lower = val.toLowerCase();
            return lower === 'all' || lower.startsWith('all ') || lower === 'string' || lower === 'undefined' || lower === 'null' || lower === 'na';
          };

          // For natural language queries (not structured filter re-queries from UI dropdowns),
          // LLM extraction ALWAYS takes precedence over request body values.
          // The frontend sends previous filter state in the body, but the user's typed query
          // expresses their NEW intent — LLM extraction reflects that intent.
          const isNaturalLanguageQuery = !structuredVulnMatch;

          // vulnerabilityType: LLM extraction wins for natural language queries
          if (extractionResult.vulnerabilityType && (isNaturalLanguageQuery || isDefaultValue(vulnerabilityType))) {
            console.log(`[CardsAPI] Vulnerability query with type from LLM - using: '${extractionResult.vulnerabilityType}'`);
            vulnerabilityType = extractionResult.vulnerabilityType;
          } else if (!isDefaultValue(vulnerabilityType)) {
            console.log(`[CardsAPI] Vulnerability query with type from request body - using: '${vulnerabilityType}'`);
          }

          // hostedAt: LLM extraction wins for natural language queries
          if (extractionResult.hostedAt && (isNaturalLanguageQuery || isDefaultValue(hostedAt))) {
            console.log(`[CardsAPI] Vulnerability query with hostedAt from LLM - using: '${extractionResult.hostedAt}'`);
            hostedAt = extractionResult.hostedAt;
          } else if (!isDefaultValue(hostedAt)) {
            console.log(`[CardsAPI] Vulnerability query with hostedAt from request body - using: '${hostedAt}'`);
          }

          // severity: LLM extraction wins for natural language queries
          if (extractionResult.severity && (isNaturalLanguageQuery || isDefaultValue(severity))) {
            console.log(`[CardsAPI] Vulnerability query with severity from LLM - using: '${extractionResult.severity}'`);
            severity = extractionResult.severity;
          } else if (!isDefaultValue(severity)) {
            console.log(`[CardsAPI] Vulnerability query with severity from request body - using: '${severity}'`);
          }

          // aging: LLM extraction wins for natural language queries
          if (extractionResult.aging && (isNaturalLanguageQuery || isDefaultValue(aging))) {
            console.log(`[CardsAPI] Vulnerability query with aging from LLM - using: '${extractionResult.aging}'`);
            aging = extractionResult.aging;
          } else if (!isDefaultValue(aging)) {
            console.log(`[CardsAPI] Vulnerability query with aging from request body - using: '${aging}'`);
          }

          skipFuzzyMatching = true; // Skip fuzzy matching, go directly to card processing
        }
        // Step 4a: Handle TEAM COMPARISON queries - bypass normal flow and return HTML template
        else if (extractionResult.metricCategory === "teamcomparison") {
          console.log(`[CardsAPI] Team comparison query detected - processing via TeamComparisonService`);
          const cacheClient = getCardCacheClient();

          try {
            const teamComparisonService = getTeamComparisonService();

            // Parse query to determine comparison type
            const queryLower = query.toLowerCase();

            // Extract team names if comparing specific teams
            // Patterns: "X vs Y", "X versus Y", "X and Y", "compare X with Y", "sprint data for X vs Y"
            let teamNames: string[] = [];

            // FIRST: Check if LLM already extracted 2+ project names (most reliable)
            if (extractionResult.projectNames && extractionResult.projectNames.length >= 2) {
              teamNames = extractionResult.projectNames;
              console.log(`[CardsAPI] Using LLM-extracted team names: [${teamNames.join(', ')}]`);
            } else {
              // FALLBACK: Try regex patterns to extract team names from query
              // Note: [a-z0-9_-]+ matches project names with hyphens like "glo-frontend", "core-services"
              const patterns = [
                // Pattern: "show me X and Y sprint" or "show me the X and Y sprint data"
                /(?:show\s+(?:me\s+)?(?:the\s+)?)?([a-z0-9_-]+)\s+and\s+([a-z0-9_-]+)\s+(?:sprint|velocity|burndown)/i,
                // Pattern: "sprint data for X and Y" or "sprint data X and Y"
                /sprint\s+(?:data\s+)?(?:for\s+)?([a-z0-9_-]+)\s+and\s+([a-z0-9_-]+)/i,
                // Pattern: "compare X vs Y" or "X vs Y sprint"
                /(?:compare\s+)?([a-z0-9_-]+)\s+(?:vs\.?|versus)\s+([a-z0-9_-]+)/i,
                // Pattern: "compare X and Y sprint" (with compare keyword)
                /compare\s+([a-z0-9_-]+)\s+and\s+([a-z0-9_-]+)/i,
              ];

              for (const pattern of patterns) {
                const match = queryLower.match(pattern);
                if (match && match[1] && match[2]) {
                  teamNames = [match[1].trim(), match[2].trim()];
                  console.log(`[CardsAPI] Extracted teams using pattern: ${pattern.source} -> [${teamNames.join(', ')}]`);
                  break;
                }
              }
            }

            // Extract top N if asking for top teams (e.g., "top 5 sprint teams")
            const topNMatch = queryLower.match(/top\s+(\d+)/i);
            const topN = topNMatch && topNMatch[1] ? parseInt(topNMatch[1]) : 0;

            // Build cache key from sorted team names (so "cmdm vs sfdc" = "sfdc vs cmdm")
            const teamCompCacheKey = teamNames.length >= 2
              ? teamNames.map(t => t.toLowerCase()).sort().join("_")
              : topN > 0 ? `top_${topN}` : "dashboard";

            // Check cache first
            const teamCompCacheResult = await cacheClient.get("teamcomparison", teamCompCacheKey);
            if (teamCompCacheResult.hit && teamCompCacheResult.data) {
              console.log(`[CardsAPI] ✅ CACHE HIT: teamcomparison for ${teamCompCacheKey} (age: ${teamCompCacheResult.age}s)`);
              return c.json({
                ...teamCompCacheResult.data,
                conversation_id: effectiveConversationId,
                cached: true,
                cacheAge: teamCompCacheResult.age,
                timestamp: new Date().toISOString(),
              });
            }

            let comparisonResult;

            if (teamNames.length >= 2) {
              // Compare specific teams
              console.log(`[CardsAPI] Comparing specific teams: ${teamNames.join(', ')}`);
              comparisonResult = await teamComparisonService.compareTeams(teamNames);
            } else if (topN > 0) {
              // Get top N teams
              console.log(`[CardsAPI] Getting top ${topN} teams`);
              const teams = await teamComparisonService.getTopTeams(topN);
              comparisonResult = teamComparisonService.buildComparisonResult(teams);
            } else {
              // 0 projects extracted = all-teams dashboard (per augmentSprintComparisonWithRegex routing)
              // No keyword dependency. Trust the LLM semantic signal.
              console.log(`[CardsAPI] 0 projects extracted → all-teams dashboard`);
              const teams = await teamComparisonService.getAllTeams();
              comparisonResult = teamComparisonService.buildComparisonResult(teams);
            }

            // Team colors for UI
            const TEAM_COLORS = ['#00d4aa', '#a855f7', '#f97316', '#3b82f6', '#ec4899', '#fbbf24'];

            // Build structured data for SprintComparisonCard (clean - no duplicate data)
            const teamsData = comparisonResult.teams.map((t, idx) => ({
              name: t.application_name || t.team_name,
              color: TEAM_COLORS[idx % TEAM_COLORS.length],
              consistency_score: t.consistency_score,
              avg_velocity: t.avg_velocity,
              sprint_count: t.sprint_count,
              variance: t.velocity_variance_pct,
              stdDev: t.velocity_std_dev,
            }));

            // Build chart-specific data (separate from teams array)
            const chartTeamsData = comparisonResult.teams.map((t, idx) => ({
              name: t.application_name || t.team_name,
              color: TEAM_COLORS[idx % TEAM_COLORS.length],
              workDistribution: {
                feature: Math.round(t.work_distribution?.feature_pct || 0),
                enhancement: Math.round(t.work_distribution?.enhancement_pct || 0),
                maintenance: Math.round(t.work_distribution?.maintenance_pct || 0),
                defect: Math.round(t.work_distribution?.defect_pct || 0),
                security: Math.round(t.work_distribution?.security_pct || 0),
                balance: Math.round(t.work_distribution?.balance_score || 0),
              },
              radarData: {
                consistency: Math.round(t.radar_metrics?.consistency || t.consistency_score || 0),
                velocity: Math.round(t.radar_metrics?.velocity || 0),
                accuracy: Math.round(t.radar_metrics?.accuracy || 0),
                featureFocus: Math.round(t.radar_metrics?.feature_focus || 0),
                balance: Math.round(t.radar_metrics?.balance || 0),
              },
            }));

            // Build velocity trend data from sprints
            const allSprints = new Set<string>();
            comparisonResult.teams.forEach(t => {
              t.sprints?.forEach(s => allSprints.add(s.sprint_name));
            });
            const sprintLabels = Array.from(allSprints).sort().slice(-6); // Last 6 sprints

            const velocityTrend = sprintLabels.map(sprint => {
              const point: Record<string, string | number> = { sprint };
              comparisonResult.teams.forEach(t => {
                const sprintData = t.sprints?.find(s => s.sprint_name === sprint);
                point[t.application_name || t.team_name] = sprintData?.completed_work || 0;
              });
              return point;
            });

            // Build teams context (for "Comparing" section)
            const teamsContext = {
              label: "Comparing",
              teams: teamsData.map(t => ({ name: t.name, color: t.color })),
            };

            // Build velocity trend chart
            const velocityTrendChart = {
              type: "chart",
              title: "Velocity Trend",
              graphType: "multi-line",
              data: {
                lines: teamsData.map(t => ({
                  key: t.name,
                  name: t.name,
                  color: t.color,
                })),
                series: velocityTrend,
              },
            };

            // Build well-roundedness chart
            const wellRoundednessChart = {
              type: "chart",
              title: "Well-Roundedness",
              graphType: "radar",
              data: {
                metrics: ['Consistency', 'Velocity', 'Accuracy', 'Feature Focus', 'Balance'],
                teams: chartTeamsData.map(t => ({
                  name: t.name,
                  color: t.color,
                  values: t.radarData,
                })),
              },
            };

            // Build work distribution chart
            const workDistributionChart = {
              type: "chart",
              title: "Work Distribution",
              graphType: "stacked-bar",
              data: {
                segments: [
                  { key: 'feature', label: 'Feature', color: '#10b981' },
                  { key: 'enhancement', label: 'Enhancement', color: '#3b82f6' },
                  { key: 'maintenance', label: 'Maintenance', color: '#a855f7' },
                  { key: 'defect', label: 'Defect', color: '#f97316' },
                  { key: 'security', label: 'Security', color: '#ec4899' },
                ],
                teams: chartTeamsData.map(t => ({
                  name: t.name,
                  color: t.color,
                  feature: t.workDistribution?.feature || 0,
                  enhancement: t.workDistribution?.enhancement || 0,
                  maintenance: t.workDistribution?.maintenance || 0,
                  defect: t.workDistribution?.defect || 0,
                  security: t.workDistribution?.security || 0,
                  balance: t.workDistribution?.balance || 0,
                })),
              },
            };

            // Get key finding insight (first insight from comparisonResult)
            const keyFindingInsight = comparisonResult.insights?.[0] || null;

            // Build consistency rankings with insight inside
            const consistencyRankings = {
              title: "Consistency Rankings",
              teams: teamsData,
              insight: keyFindingInsight ? {
                title: keyFindingInsight.title || "Key Finding",
                description: keyFindingInsight.description,
              } : null,
            };

            // Build summary with title and items array (all labels from backend)
            const summary = {
              title: "Summary",
              items: [
                { label: "Most Consistent", value: comparisonResult.summary?.most_consistent || "" },
                { label: "Least Consistent", value: comparisonResult.summary?.least_consistent || "" },
                { label: "Most Well Rounded", value: comparisonResult.summary?.most_balanced || "" },
                { label: "Highest Non-Feature Work", value: comparisonResult.summary?.highest_feature_focus || "" },
              ],
            };

            // Build single sprint-comparison card (clean structure)
            const sprintComparisonCard = {
              title: `Sprint Team Comparison - ${comparisonResult.teams.length} Teams`,
              contentType: "sprint-comparison",
              teamsContext,
              consistencyRankings,
              velocityTrendChart,
              wellRoundednessChart,
              workDistributionChart,
              summary,
            };

            // Cache the response (fire-and-forget)
            const teamCompResponse = {
              status: "success",
              data: sprintComparisonCard,
            };
            cacheClient.set("teamcomparison", teamCompCacheKey, teamCompResponse).catch(err => {
              console.error(`[CardsAPI] Failed to cache teamcomparison: ${err.message}`);
            });

            // Return response
            return c.json({
              ...teamCompResponse,
              conversation_id: effectiveConversationId,
              timestamp: new Date().toISOString(),
            });
          } catch (teamCompError: any) {
            console.error(`[CardsAPI] Team comparison error: ${teamCompError.message}`);
            return c.json({
              status: "error",
              message: `Failed to generate team comparison: ${teamCompError.message}`,
              conversation_id: effectiveConversationId,
            }, 500);
          }
        }
        // Step 4a2: Handle PERFORMANCE COMPARISON queries - bypass normal flow and return HTML template
        else if (extractionResult.metricCategory === "performancecomparison") {
          console.log(`[CardsAPI] Performance comparison query detected - processing via PerformanceComparisonService`);
          const cacheClient = getCardCacheClient();

          try {
            const perfComparisonService = getPerformanceComparisonService();

            // Parse query to extract application names
            const queryLower = query.toLowerCase();
            let appNames: string[] = [];
            let perfIsAllApps = false;

            // First try to use project names extracted by LLM
            if (extractionResult.projectNames.length >= 2) {
              appNames = extractionResult.projectNames;
              console.log(`[CardsAPI] Using LLM-extracted app names: ${appNames.join(', ')}`);
            } else if (extractionResult.projectNames.length === 0) {
              // LLM returns [] for all-apps queries (per prompt examples). Trust that semantic signal.
              // Load all Datadog-enabled projects from projectMapping.json (same pattern as quality/functional)
              perfIsAllApps = true;
              try {
                const projectMapping = require('../../data/projectMapping.json');
                appNames = Object.entries(projectMapping)
                  .filter(([_, cfg]: [string, any]) => (cfg.datadog_rum && cfg.datadog_rum.length > 0) || (cfg.datadog_apm && cfg.datadog_apm.length > 0))
                  .map(([name]: [string, any]) => name);
                console.log(`[CardsAPI] ✅ "All applications" performance comparison: loaded ${appNames.length} Datadog-enabled projects`);
              } catch (e: any) {
                console.error('[CardsAPI] ❌ Failed to load projectMapping.json for all-apps performance comparison:', e.message);
                throw new Error(`Cannot load all applications data: ${e.message}`);
              }
            } else {
              // Fallback: Try multiple patterns to extract app names from query
              const patterns = [
                /(?:compare\s+)?(?:performance|latency|load\s+time)\s+(?:for\s+|of\s+)?([a-z0-9_\s]+?)\s+(?:vs\.?|versus|and|with)\s+([a-z0-9_\s]+?)(?:\s*$|\s+(?:apps?|applications?|performance|latency))/i,
                /(?:compare|comparing)\s+([a-z0-9_\s]+?)\s+(?:vs\.?|versus|and|with)\s+([a-z0-9_\s]+?)(?:\s+(?:performance|latency))?/i,
                /([a-z0-9_]+)\s+(?:vs\.?|versus)\s+([a-z0-9_\s]+?)(?:\s*$|\s+(?:performance|latency))/i,
              ];

              for (const pattern of patterns) {
                const match = queryLower.match(pattern);
                if (match && match[1] && match[2]) {
                  appNames = [match[1].trim(), match[2].trim()];
                  console.log(`[CardsAPI] Extracted apps using pattern: ${pattern.source} -> [${appNames.join(', ')}]`);
                  break;
                }
              }
            }

            // Validate we have at least 2 apps
            if (appNames.length < 2) {
              return c.json({
                status: "error",
                message: "Performance comparison requires at least 2 applications. Please specify apps like 'compare SFDC vs CMDM performance' or 'performance dashboard for all apps'",
                conversation_id: effectiveConversationId,
              }, 400);
            }

            // Limit to 5 apps for specific comparisons (no limit for "all apps" dashboard)
            if (!perfIsAllApps && appNames.length > 5) {
              appNames = appNames.slice(0, 5);
              console.log(`[CardsAPI] Limited to 5 apps: ${appNames.join(', ')}`);
            }

            // Get time period (default 30 days, matches left-side MCP server)
            const days = typeof extractionResult.timePeriodDays === 'number'
              ? extractionResult.timePeriodDays
              : 30;

            // Build cache key from sorted app names + time period
            const perfCompCacheKey = appNames.map(a => a.toLowerCase()).sort().join("_");

            // Check cache first
            const perfCompCacheResult = await cacheClient.get("performancecomparison", perfCompCacheKey, undefined, days);
            if (perfCompCacheResult.hit && perfCompCacheResult.data) {
              console.log(`[CardsAPI] ✅ CACHE HIT: performancecomparison for ${perfCompCacheKey} (age: ${perfCompCacheResult.age}s)`);
              return c.json({
                ...perfCompCacheResult.data,
                conversation_id: effectiveConversationId,
                cached: true,
                cacheAge: perfCompCacheResult.age,
                timestamp: new Date().toISOString(),
              });
            }

            console.log(`[CardsAPI] Comparing performance for ${appNames.length} apps over ${days} days`);

            // Generate comparison
            const comparisonResult = await perfComparisonService.compareApplications(appNames, days);

            // Build apps context (for "Comparing" section)
            const appsContext = {
              label: "Comparing",
              apps: comparisonResult.apps.map((app: any) => ({
                name: toTitleCase(app.name),
                color: app.color,
              })),
              timePeriod: `Last ${days} Days`,
            };

            // Helper to calculate trend data
            const calculateTrend = (current: number, previous: number) => {
              if (!previous || previous === 0) {
                return { direction: "stable" as const, value: 0, symbol: "→" };
              }
              const change = ((current - previous) / previous) * 100;
              const absChange = Math.abs(Math.round(change));
              if (change > 5) {
                return { direction: "up" as const, value: absChange, symbol: "↑" };
              } else if (change < -5) {
                return { direction: "down" as const, value: absChange, symbol: "↓" };
              }
              return { direction: "stable" as const, value: absChange, symbol: "→" };
            };

            // Build app rankings with trend data (all labels and units from backend)
            const appRankings = {
              title: "Performance Rankings",
              labels: {
                pageLatency: "Page Latency",
                serviceLatency: "Service Latency",
                requests: "Requests",
                errors: "Errors",
                minMax: "Min/Max",
                rank: "Rank",
                avgLatency: "Avg Latency",
                totalRequests: "Total Requests",
                errorRate: "Error Rate",
                trending: "Trending",
              },
              units: {
                latency: "ms",
                errorRate: "%",
                requests: "RPS",
              },
              apps: comparisonResult.apps.map((app: any, index: number) => ({
                ...app,
                name: toTitleCase(app.name),
                rank: index + 1,
                // Format error rate as percentage for display (errorRate is already in % from DB)
                errorRateFormatted: app.errorRate === 0 ? "0%" : app.errorRate < 0.01 ? `${app.errorRate.toFixed(4)}%` : `${app.errorRate.toFixed(2)}%`,
                // Format min/max range for display
                pageRange: app.page ? `${app.page.min}-${app.page.max}ms` : null,
                serviceRange: app.service ? `${app.service.min}-${app.service.max}ms` : null,
                // Status colors for latency values using centralized PERF_THRESHOLDS
                pageValueColor: app.page ? (app.page.current > PERF_THRESHOLDS.rum.red ? '#ef4444' : app.page.current > PERF_THRESHOLDS.rum.yellow ? '#f59e0b' : '#22c55e') : null,
                serviceValueColor: app.service ? (app.service.current > PERF_THRESHOLDS.apm.red ? '#ef4444' : app.service.current > PERF_THRESHOLDS.apm.yellow ? '#f59e0b' : '#22c55e') : null,
                trend: {
                  page: app.page ? calculateTrend(app.page.current, app.page.previous) : null,
                  service: app.service ? calculateTrend(app.service.current, app.service.previous) : null,
                },
              })),
            };

            // Build page latency chart (all labels from backend)
            const pageLatencyChart = comparisonResult.trendData?.page ? {
              type: "chart",
              title: `Page Latency Trend (${comparisonResult.weekLabels?.length || 10} Weeks)`,
              graphType: "line-bar",
              labels: {
                xAxis: "Week",
                yAxisLeft: "Latency (ms)",
                yAxisRight: "RPS",
                latencyLine: "Latency",
                requestsBar: "RPS",
              },
              data: {
                labels: comparisonResult.weekLabels || [],
                apps: Object.entries(comparisonResult.trendData.page).map(([name, data]: [string, any]) => ({
                  name: toTitleCase(name),
                  color: comparisonResult.apps.find((a: any) => a.name === name)?.color || "#3b82f6",
                  latency: data.latency || [],
                  requests: data.requests || [],
                })),
              },
              insight: comparisonResult.pageCorrelation ? {
                type: comparisonResult.pageCorrelation.type || "warning",
                icon: comparisonResult.pageCorrelation.icon || "📊",
                title: "Load Correlation",
                description: comparisonResult.pageCorrelation.message,
              } : null,
            } : null;

            // Build service latency chart (all labels from backend)
            const serviceLatencyChart = comparisonResult.trendData?.service ? {
              type: "chart",
              title: `Service Latency Trend (${comparisonResult.weekLabels?.length || 10} Weeks)`,
              graphType: "line-bar",
              labels: {
                xAxis: "Week",
                yAxisLeft: "Latency (ms)",
                yAxisRight: "RPS",
                latencyLine: "Latency",
                requestsBar: "RPS",
              },
              data: {
                labels: comparisonResult.weekLabels || [],
                apps: Object.entries(comparisonResult.trendData.service).map(([name, data]: [string, any]) => ({
                  name: toTitleCase(name),
                  color: comparisonResult.apps.find((a: any) => a.name === name)?.color || "#3b82f6",
                  latency: data.latency || [],
                  requests: data.requests || [],
                })),
              },
              insight: comparisonResult.serviceCorrelation ? {
                type: comparisonResult.serviceCorrelation.type || "warning",
                icon: comparisonResult.serviceCorrelation.icon || "📊",
                title: "Load Correlation",
                description: comparisonResult.serviceCorrelation.message,
              } : null,
            } : null;

            // Build AI insight (consistent structure with all labels from backend)
            const aiInsight = {
              title: "AI Insight",
              labels: {
                bestPerformer: "Best Performer",
                correlations: "Correlations",
              },
              bestPerformer: comparisonResult.aiInsight?.bestPerformer || null,
              correlations: comparisonResult.aiInsight?.correlations || [],
            };

            // Build single performance-comparison card (clean structure)
            const performanceComparisonCard = {
              title: `Latency Comparison - ${comparisonResult.apps.length} Apps`,
              contentType: "performance-comparison",
              appsContext,
              appRankings,
              pageLatencyChart,
              serviceLatencyChart,
              aiInsight,
            };

            // Cache the response (fire-and-forget)
            const perfCompResponse = {
              status: "success",
              data: performanceComparisonCard,
            };
            cacheClient.set("performancecomparison", perfCompCacheKey, perfCompResponse, undefined, days).catch(err => {
              console.error(`[CardsAPI] Failed to cache performancecomparison: ${err.message}`);
            });

            // Return response
            return c.json({
              ...perfCompResponse,
              conversation_id: effectiveConversationId,
              timestamp: new Date().toISOString(),
            });
          } catch (perfCompError: any) {
            console.error(`[CardsAPI] Performance comparison error: ${perfCompError.message}`);
            return c.json({
              status: "error",
              message: `Failed to generate performance comparison: ${perfCompError.message}`,
              conversation_id: effectiveConversationId,
            }, 500);
          }
        }
        // Step 4a3: Handle CODE QUALITY COMPARISON queries
        else if (extractionResult.metricCategory === "qualitycomparison") {
          console.log(`[CardsAPI] Code quality comparison query detected`);
          const cacheClient = getCardCacheClient();

          try {
            // Extract project names from LLM extraction
            let appNames = extractionResult.projectNames || [];
            let isAllApps = false;

            // LLM returns [] for all-apps queries (per prompt examples). Trust that semantic signal.
            if (appNames.length === 0) {
              isAllApps = true;
              try {
                const projectMapping = require('../../data/projectMapping.json');
                appNames = Object.entries(projectMapping)
                  .filter(([_, cfg]: [string, any]) => cfg.sonarqube && cfg.sonarqube.length > 0)
                  .map(([name]: [string, any]) => name);
                console.log(`[CardsAPI] ✅ "All applications" quality comparison: loaded ${appNames.length} SonarQube-enabled projects`);
              } catch (e: any) {
                console.error('[CardsAPI] ❌ Failed to load projectMapping.json for all-apps quality comparison:', e.message);
                throw new Error(`Cannot load all applications data: ${e.message}`);
              }
            }

            // Fallback regex extraction if LLM didn't extract names
            if (appNames.length < 2) {
              const vsMatch = query.match(/(?:compare\s+(?:code\s+)?quality\s+(?:of\s+|for\s+)?)?(.+?)\s+(?:vs\.?|versus|and)\s+(.+?)(?:\s+(?:code\s+)?quality)?$/i);
              if (vsMatch) {
                appNames = [vsMatch[1]!.trim(), vsMatch[2]!.trim()].filter(n => n.length > 0);
              }
            }

            if (appNames.length < 2) {
              return c.json({
                status: "error",
                message: "Code quality comparison requires at least 2 application names. Try: 'compare code quality for SFDC and CMDM'",
                conversation_id: effectiveConversationId,
              }, 400);
            }

            // Limit to 5 apps for specific comparisons (no limit for "all apps")
            if (!isAllApps && appNames.length > 5) {
              appNames = appNames.slice(0, 5);
            }

            // Build cache key from sorted app names
            const qualCompCacheKey = appNames.map(a => a.toLowerCase()).sort().join("_");

            // Check cache first
            const qualCompCacheResult = await cacheClient.get("qualitycomparison", qualCompCacheKey);
            if (qualCompCacheResult.hit && qualCompCacheResult.data) {
              console.log(`[CardsAPI] ✅ CACHE HIT: qualitycomparison for ${qualCompCacheKey} (age: ${qualCompCacheResult.age}s)`);
              return c.json({
                ...qualCompCacheResult.data,
                conversation_id: effectiveConversationId,
                cached: true,
                cacheAge: qualCompCacheResult.age,
                timestamp: new Date().toISOString(),
              });
            }

            // Fuzzy-match project names (skip if pre-routing already resolved them)
            const resolvedNames = preRoutingFuzzyDone ? appNames : await applyFuzzyMatching(appNames);
            console.log(`[CardsAPI] Quality comparison: resolved ${appNames.length} apps → ${JSON.stringify(resolvedNames)}${preRoutingFuzzyDone ? ' (pre-resolved)' : ''}`);

            if (resolvedNames.length < 2) {
              return c.json({
                status: "error",
                message: `Could not resolve enough application names. Resolved: ${resolvedNames.join(', ')}`,
                conversation_id: effectiveConversationId,
              }, 400);
            }

            const APP_COLORS = [
              '#f59e0b', '#34d399', '#60a5fa', '#c084fc', '#f87171',
              '#06b6d4', '#8b5cf6', '#ec4899', '#14b8a6', '#f97316',
              '#6366f1', '#22c55e', '#e11d48', '#0ea5e9', '#a855f7',
              '#84cc16', '#ef4444', '#3b82f6', '#10b981', '#d946ef',
              '#eab308', '#64748b', '#fb923c', '#2dd4bf', '#818cf8',
              '#a3e635', '#f43f5e', '#38bdf8', '#4ade80', '#c026d3',
            ] as const;
            const numSprints = 6;
            const cqClient = getCodeQualityMetricsClient();

            // Fetch data for ALL apps in parallel
            const appDataPromises = resolvedNames.map(async (appName: string, idx: number) => {
              const [qualityData, snykData, ratingsData, coverageData] = await Promise.all([
                cqClient.getAllQualityDataOptimized(appName, numSprints),
                cqClient.getSnykSprintMetrics(appName, numSprints),
                cqClient.getPerSprintRatings(appName, numSprints),
                cqClient.getPerSprintCoverage(appName, numSprints),
              ]);
              return { appName, idx, qualityData, snykData, ratingsData, coverageData };
            });

            const results = await Promise.allSettled(appDataPromises);

            // Helper: parse "45h" → 5.6 days, "2.5d" → 2.5 days
            const parseTechDebtToDays = (formatted: string): number => {
              if (!formatted || formatted === '0h') return 0;
              if (formatted.endsWith('d')) return parseFloat(formatted) || 0;
              if (formatted.endsWith('h')) return Math.round((parseFloat(formatted) || 0) / 8 * 10) / 10;
              return 0;
            };

            // Helper: numeric rating (1-5) to grade (A-E), default to '0' when no data
            const ratingToGrade = (rating: number | null | undefined): string => {
              if (rating === undefined || rating === null) return '0';
              const grades: Record<number, string> = { 1: 'A', 2: 'B', 3: 'C', 4: 'D', 5: 'E' };
              return grades[Math.round(rating)] || '0';
            };

            // Build apps array and collect trend data
            const apps: any[] = [];
            const trendCollector: Record<string, { sprints: string[], sonar: any[], snyk: any[], coverage: any[], ratings: any[] }> = {};
            const failedApps: string[] = [];

            for (const result of results) {
              if (result.status !== 'fulfilled') {
                failedApps.push('unknown');
                continue;
              }

              const { appName, idx, qualityData, snykData, ratingsData, coverageData } = result.value;
              const metrics = qualityData?.metrics;
              const sprintMetrics = qualityData?.sprintMetrics?.sprintMetrics || [];
              const latestSprint = sprintMetrics[sprintMetrics.length - 1];
              const latestSnyk = snykData && snykData.length > 0 ? snykData[snykData.length - 1] : null;

              // Apply carry-forward to ratingsData (same as single code quality card)
              const carriedRatings = (ratingsData || []).map((s: any) => ({ ...s }));
              let lastRel: number | null = null, lastMaint: number | null = null;
              for (const s of carriedRatings) {
                if (s.reliability_rating != null) lastRel = s.reliability_rating; else s.reliability_rating = lastRel;
                if (s.maintainability_rating != null) lastMaint = s.maintainability_rating; else s.maintainability_rating = lastMaint;
              }

              // Parse coverage from "85.3%" string to number
              const coverageStr = metrics?.code_coverage || '0%';
              const coverageValue = parseFloat(coverageStr.replace('%', '')) || 0;

              apps.push({
                name: toTitleCase(appName),
                color: APP_COLORS[idx % APP_COLORS.length],
                coverage: {
                  value: Math.round(coverageValue * 10) / 10,
                  target: 85,
                },
                sonar: {
                  critical: latestSprint?.blocker_critical_vulnerabilities || 0,
                  high: latestSprint?.high_vulnerabilities || 0,
                  other: latestSprint?.others_vulnerabilities || 0,
                },
                snyk: {
                  critical: latestSnyk ? (latestSnyk.blocker || 0) + (latestSnyk.critical || 0) : 0,
                  high: latestSnyk?.high || 0,
                  other: latestSnyk?.others || 0,
                },
                reliability: {
                  grade: metrics?.reliability_rating || '0',
                  bugs: typeof metrics?.bugs === 'number' ? metrics.bugs : (parseInt(metrics?.bugs) || 0),
                },
                maintainability: {
                  grade: metrics?.maintainability_rating || '0',
                  techDebt: parseTechDebtToDays(metrics?.technical_debt || '0h'),
                },
              });

              // Collect trend data for this app (use toTitleCase key to match apps array)
              trendCollector[toTitleCase(appName)] = {
                sprints: sprintMetrics.map((s: any) => s.sprint_name),
                sonar: sprintMetrics.map((s: any) => ({
                  critical: s.blocker_critical_vulnerabilities || 0,
                  high: s.high_vulnerabilities || 0,
                  other: s.others_vulnerabilities || 0,
                })),
                snyk: snykData && snykData.length > 0
                  ? snykData.map((s: any) => ({
                      critical: (s.blocker || 0) + (s.critical || 0),
                      high: s.high || 0,
                      other: s.others || 0,
                    }))
                  : new Array(sprintMetrics.length).fill({ critical: 0, high: 0, other: 0 }),
                // Apply carry-forward to coverageData; if no coverage data, fill with 0 for each sprint
                coverage: (() => {
                  const sprintCount = sprintMetrics.length;
                  if (!coverageData || coverageData.length === 0) {
                    return new Array(sprintCount).fill(0);
                  }
                  const raw = coverageData.map((c: any) => c.coverage ?? null);
                  let lastCov: number | null = null;
                  return raw.map((v: number | null) => {
                    if (v != null) { lastCov = v; return v; }
                    return lastCov ?? 0;
                  });
                })(),
                ratings: carriedRatings.length > 0
                  ? carriedRatings.map((r: any) => ({
                      reliability: ratingToGrade(r.reliability_rating),
                      maintainability: ratingToGrade(r.maintainability_rating),
                    }))
                  : new Array(sprintMetrics.length).fill({ reliability: '0', maintainability: '0' }),
              };
            }

            if (apps.length < 2) {
              return c.json({
                status: "error",
                message: `Failed to fetch data for enough applications. Succeeded: ${apps.map(a => a.name).join(', ')}`,
                conversation_id: effectiveConversationId,
              }, 500);
            }

            // Sort apps by best code quality grade first (Green → Yellow → Red → NA), then by higher coverage
            // Uses same getWorstGrade() from helpers.ts as handler_reports.ts (line 1225)
            // and same grade→status conversion as cardsApi.ts (line 1733-1746)
            const letterGradeToStatus: Record<string, string> = { 'A': 'Green', 'B': 'Yellow', 'C': 'Yellow', 'D': 'Red', 'E': 'Red' };
            const statusToNumeric: Record<string, number> = { 'Red': 3, 'Yellow': 2, 'Green': 1, 'Unknown': 0, 'NA': 0 };
            const getAppWorstGrade = (app: any): number => {
              const relStatus = letterGradeToStatus[app.reliability.grade] || 'NA';
              const maintStatus = letterGradeToStatus[app.maintainability.grade] || 'NA';
              // Coverage: 0% is Red if the app has SonarQube data (real grades), NA only if truly no data
              const hasSonarData = app.reliability.grade !== '0' || app.maintainability.grade !== '0';
              let covStatus = 'NA';
              if (app.coverage.value > 0) {
                if (app.coverage.value >= 85) covStatus = 'Green';
                else if (app.coverage.value >= 50) covStatus = 'Yellow';
                else covStatus = 'Red';
              } else if (hasSonarData) {
                // App has SonarQube data but 0% coverage → Red
                covStatus = 'Red';
              }
              const worst = getWorstGrade([relStatus, maintStatus, covStatus]);
              return statusToNumeric[worst] ?? 0;
            };
            apps.sort((a: any, b: any) => {
              const aGrade = getAppWorstGrade(a);
              const bGrade = getAppWorstGrade(b);
              // Best grade first (Green=1 before Yellow=2 before Red=3)
              // NA(0) treated as worst so apps with no data sort to end
              const aRank = aGrade === 0 ? 4 : aGrade;
              const bRank = bGrade === 0 ? 4 : bGrade;
              if (aRank !== bRank) return aRank - bRank;
              // Same worst grade: higher coverage first
              return b.coverage.value - a.coverage.value;
            });
            console.log(`[CardsAPI] Sorted ${apps.length} apps by best grade first then coverage: ${apps.map(a => `${a.name}(grade=${getAppWorstGrade(a)}/cov=${a.coverage.value}%)`).join(', ')}`);

            // Build trends object — use first app that HAS sprint data as reference
            const refApp = apps.find(a => (trendCollector[a.name]?.sprints?.length || 0) > 0)?.name || apps[0].name;
            const sprintLabels = trendCollector[refApp]?.sprints || [];

            const buildTrendMap = (extractor: (tc: any, idx: number) => any, defaultVal: any = 0) => {
              const map: Record<string, any[]> = {};
              const len = sprintLabels.length;
              for (const app of apps) {
                const tc = trendCollector[app.name];
                if (!tc) { map[app.name] = new Array(len).fill(defaultVal); continue; }
                const source = extractor(tc, 0);
                const arr = Array.isArray(source) ? source : [];
                // Pad to match sprint count — carry forward last value, or use default if empty
                if (arr.length < len) {
                  const fillVal = arr.length > 0 ? arr[arr.length - 1] : defaultVal;
                  map[app.name] = [...arr, ...new Array(len - arr.length).fill(fillVal)];
                } else {
                  map[app.name] = arr;
                }
              }
              return map;
            };

            const trends = {
              sprints: sprintLabels,
              coverage: buildTrendMap(tc => tc.coverage),
              sonarCritical: buildTrendMap(tc => tc.sonar.map((s: any) => s.critical)),
              sonarHigh: buildTrendMap(tc => tc.sonar.map((s: any) => s.high)),
              sonarOther: buildTrendMap(tc => tc.sonar.map((s: any) => s.other)),
              snykCritical: buildTrendMap(tc => tc.snyk.map((s: any) => s.critical)),
              snykHigh: buildTrendMap(tc => tc.snyk.map((s: any) => s.high)),
              snykOther: buildTrendMap(tc => tc.snyk.map((s: any) => s.other)),
              reliability: buildTrendMap(tc => tc.ratings.map((r: any) => r.reliability), '0'),
              maintainability: buildTrendMap(tc => tc.ratings.map((r: any) => r.maintainability), '0'),
            };

            // Generate deterministic insights
            const sortedByCoverage = [...apps].sort((a, b) => b.coverage.value - a.coverage.value);
            const bestCoverage = sortedByCoverage[0];
            const worstCoverage = sortedByCoverage[sortedByCoverage.length - 1];

            const sortedBySonarCritical = [...apps].sort((a, b) => a.sonar.critical - b.sonar.critical);
            const cleanSonar = sortedBySonarCritical.filter(a => a.sonar.critical === 0);
            const worstSonar = sortedBySonarCritical[sortedBySonarCritical.length - 1];

            const sortedBySnykCritical = [...apps].sort((a, b) => a.snyk.critical - b.snyk.critical);
            const worstSnyk = sortedBySnykCritical[sortedBySnykCritical.length - 1];

            const gradeOrder: Record<string, number> = { 'A': 1, 'B': 2, 'C': 3, 'D': 4, 'E': 5, '0': 6, 'N/A': 6 };

            const insights = {
              sonar: cleanSonar.length > 0
                ? cleanSonar.length === apps.length
                  ? `All ${apps.length} applications have zero critical code vulnerabilities.`
                  : `<b>${cleanSonar.length} out of ${apps.length}</b> applications have zero critical code vulnerabilities.${worstSonar.sonar.critical > 0 ? ` <b>${worstSonar.name}</b> has ${worstSonar.sonar.critical} critical issues that need attention.` : ''}`
                : `All applications have critical code vulnerabilities. <b>${worstSonar.name}</b> has the most with ${worstSonar.sonar.critical} critical issues.`,
              snyk: worstSnyk.snyk.critical > 0
                ? `<b>${worstSnyk.name}</b> has the most critical library vulnerabilities (${worstSnyk.snyk.critical}).${sortedBySnykCritical[0].snyk.critical === 0 ? ` <b>${sortedBySnykCritical[0].name}</b> has zero critical CVEs.` : ''}`
                : `All applications have zero critical library vulnerabilities.`,
              coverage: `<b>${bestCoverage.name}</b> leads at ${bestCoverage.coverage.value}%.${worstCoverage.coverage.value < 85 ? ` <b>${worstCoverage.name}</b> is at ${worstCoverage.coverage.value}%, ${Math.round((85 - worstCoverage.coverage.value) * 10) / 10}% below the 85% target.` : ''}`,
              reliability: (() => {
                const appsWithRelData = apps.filter(a => a.reliability.grade !== '0' && a.reliability.grade !== 'N/A');
                if (appsWithRelData.length === 0) return `No reliability data available for any application.`;
                const bestRel = appsWithRelData.sort((a, b) => (gradeOrder[a.reliability.grade] || 6) - (gradeOrder[b.reliability.grade] || 6))[0];
                const worstRel = appsWithRelData[appsWithRelData.length - 1];
                const noDataCount = apps.length - appsWithRelData.length;
                const noDataSuffix = noDataCount > 0 ? ` ${noDataCount} application${noDataCount > 1 ? 's have' : ' has'} no reliability data.` : '';
                return `<b>${bestRel.name}</b> has the best reliability with ${bestRel.reliability.grade} grade.${worstRel.reliability.grade !== bestRel.reliability.grade ? ` <b>${worstRel.name}</b> has ${worstRel.reliability.grade} grade with ${worstRel.reliability.bugs} bugs.` : ''}${noDataSuffix}`;
              })(),
              maintainability: (() => {
                const appsWithMaintData = apps.filter(a => a.maintainability.grade !== '0' && a.maintainability.grade !== 'N/A');
                if (appsWithMaintData.length === 0) return `No maintainability data available for any application.`;
                const bestMaint = appsWithMaintData.sort((a, b) => (gradeOrder[a.maintainability.grade] || 6) - (gradeOrder[b.maintainability.grade] || 6))[0];
                const worstMaint = appsWithMaintData[appsWithMaintData.length - 1];
                const noDataCount = apps.length - appsWithMaintData.length;
                const noDataSuffix = noDataCount > 0 ? ` ${noDataCount} application${noDataCount > 1 ? 's have' : ' has'} no maintainability data.` : '';
                return `<b>${bestMaint.name}</b> maintains ${bestMaint.maintainability.grade} grade.${worstMaint.maintainability.grade !== bestMaint.maintainability.grade ? ` <b>${worstMaint.name}</b> has ${worstMaint.maintainability.grade} grade with ${worstMaint.maintainability.techDebt} days of tech debt.` : ''}${noDataSuffix}`;
              })(),
            };

            console.log(`[CardsAPI] ✅ Code quality comparison generated for ${apps.length} apps: ${apps.map(a => a.name).join(', ')}`);

            // Cache the response (fire-and-forget)
            const qualCompResponse = {
              status: "success",
              visualization: "code-quality-comparison",
              application_names: apps.map((a: any) => a.name),
              apps,
              trends,
              insights,
            };
            cacheClient.set("qualitycomparison", qualCompCacheKey, qualCompResponse).catch(err => {
              console.error(`[CardsAPI] Failed to cache qualitycomparison: ${err.message}`);
            });

            return c.json({
              ...qualCompResponse,
              conversation_id: effectiveConversationId,
              timestamp: new Date().toISOString(),
            });
          } catch (qualCompError: any) {
            console.error(`[CardsAPI] Code quality comparison error: ${qualCompError.message}`);
            return c.json({
              status: "error",
              message: `Failed to generate code quality comparison: ${qualCompError.message}`,
              conversation_id: effectiveConversationId,
            }, 500);
          }
        }

        // ====================================================================
        //  FUNCTIONAL QUALITY COMPARISON — Production Defects across teams
        // ====================================================================
        else if (extractionResult.metricCategory === "functionalcomparison") {
          console.log(`[CardsAPI] Functional quality comparison query detected`);
          const cacheClient = getCardCacheClient();

          try {
            // Extract project names from LLM extraction
            let funcCompAppNames = extractionResult.projectNames || [];
            let funcCompIsAllApps = false;

            // Detect "all applications/teams" queries — load all Jira-enabled projects
            // LLM returns [] for all-apps queries (per prompt examples). Trust that semantic signal.
            if (funcCompAppNames.length === 0) {
              funcCompIsAllApps = true;
              try {
                const projectMapping = require('../../data/projectMapping.json');
                funcCompAppNames = Object.entries(projectMapping)
                  .filter(([_, cfg]: [string, any]) => cfg.jira && cfg.jira.length > 0)
                  .map(([name]: [string, any]) => name);
                console.log(`[CardsAPI] ✅ "All applications" functional comparison: loaded ${funcCompAppNames.length} Jira-enabled projects`);
              } catch (e: any) {
                console.error('[CardsAPI] ❌ Failed to load projectMapping.json for all-apps functional comparison:', e.message);
                throw new Error(`Cannot load all applications data: ${e.message}`);
              }
            }

            // Fallback regex extraction if LLM didn't extract names
            if (funcCompAppNames.length < 2) {
              const vsMatch = query.match(/(?:compare\s+(?:functional\s+)?(?:quality|defects?)\s+(?:of\s+|for\s+)?)?(.+?)\s+(?:vs\.?|versus|and)\s+(.+?)(?:\s+(?:functional\s+)?(?:quality|defects?))?$/i);
              if (vsMatch) {
                funcCompAppNames = [vsMatch[1]!.trim(), vsMatch[2]!.trim()].filter(n => n.length > 0);
              }
            }

            if (funcCompAppNames.length < 2) {
              return c.json({
                status: "error",
                message: "Functional quality comparison requires at least 2 application names. Try: 'functional quality for SFDC and CMDM' or 'functional quality for all applications'",
                conversation_id: effectiveConversationId,
              }, 400);
            }

            // Limit to 5 apps for specific comparisons (no limit for "all apps")
            if (!funcCompIsAllApps && funcCompAppNames.length > 5) {
              funcCompAppNames = funcCompAppNames.slice(0, 5);
            }

            // Build cache key from sorted app names
            const funcCompCacheKey = funcCompAppNames.map(a => a.toLowerCase()).sort().join("_");

            // Check cache first
            const funcCompCacheResult = await cacheClient.get("functionalcomparison", funcCompCacheKey);
            if (funcCompCacheResult.hit && funcCompCacheResult.data) {
              console.log(`[CardsAPI] ✅ CACHE HIT: functionalcomparison for ${funcCompCacheKey} (age: ${funcCompCacheResult.age}s)`);
              return c.json({
                ...funcCompCacheResult.data,
                conversation_id: effectiveConversationId,
                cached: true,
                cacheAge: funcCompCacheResult.age,
                timestamp: new Date().toISOString(),
              });
            }

            // Fuzzy-match project names (skip if pre-routing already resolved them)
            const funcCompResolvedNames = preRoutingFuzzyDone ? funcCompAppNames : await applyFuzzyMatching(funcCompAppNames);
            console.log(`[CardsAPI] Functional comparison: resolved ${funcCompAppNames.length} apps → ${JSON.stringify(funcCompResolvedNames)}${preRoutingFuzzyDone ? ' (pre-resolved)' : ''}`);

            if (funcCompResolvedNames.length < 2) {
              return c.json({
                status: "error",
                message: `Could not resolve enough application names. Resolved: ${funcCompResolvedNames.join(', ')}`,
                conversation_id: effectiveConversationId,
              }, 400);
            }

            const FUNC_COMP_COLORS = [
              '#f59e0b', '#34d399', '#60a5fa', '#c084fc', '#f87171',
              '#06b6d4', '#8b5cf6', '#ec4899', '#14b8a6', '#f97316',
              '#6366f1', '#22c55e', '#e11d48', '#0ea5e9', '#a855f7',
              '#84cc16', '#ef4444', '#3b82f6', '#10b981', '#d946ef',
              '#eab308', '#64748b', '#fb923c', '#2dd4bf', '#818cf8',
              '#a3e635', '#f43f5e', '#38bdf8', '#4ade80', '#c026d3',
            ] as const;

            const numSprintsFC = 6;
            const jiraClientFC = getJiraDefectsClient();

            // Resolve projectMapping names to actual_applications names
            // e.g., "schl cmdm" → "cmdm" (actual_applications uses shorter names)
            const projectMappingFC = require('../../data/projectMapping.json');
            const resolvedDbNames: Record<string, string> = {};
            await Promise.all(funcCompResolvedNames.map(async (appName: string) => {
              const synonyms = projectMappingFC[appName]?.synonyms || [];
              const dbName = await jiraClientFC.resolveApplicationName([appName, ...synonyms]);
              if (dbName) {
                resolvedDbNames[appName] = dbName;
                console.log(`[CardsAPI] Resolved "${appName}" → "${dbName}" in actual_applications`);
              } else {
                resolvedDbNames[appName] = appName; // fallback to original
                console.warn(`[CardsAPI] Could not resolve "${appName}" in actual_applications, using as-is`);
              }
            }));

            // Fetch data for ALL apps in parallel using TWO data sources:
            // 1. getProductionDefectsDirect() → functional_quality_metrics (current counts, matches left side)
            // 2. getDefectTrendStacked() → sprint_jira_defects (trend charts only)
            const funcCompDataPromises = funcCompResolvedNames.map(async (appName: string, idx: number) => {
              const dbName = resolvedDbNames[appName] || appName;
              const [prodDefects, stackedTrend] = await Promise.all([
                getProductionDefectsDirect(appName),
                jiraClientFC.getDefectTrendStacked(dbName, numSprintsFC),
              ]);
              return { appName, idx, prodDefects, stackedTrend };
            });

            const funcCompResults = await Promise.allSettled(funcCompDataPromises);

            // Status logic (from handler_reports.ts formatFunctionalGrade):
            // RED: any critical/blocker defects in Prod
            // YELLOW: 3+ high defects in Prod
            // GREEN: otherwise
            const getFunctionalStatus = (prodDefects: any): string => {
              if (!prodDefects || prodDefects.error) return "GREEN";
              if (prodDefects.blocker_critical_severity > 0) return "RED";
              if (prodDefects.high_severity >= 3) return "YELLOW";
              return "GREEN";
            };

            // Build teams array and collect trend data
            const funcCompTeams: any[] = [];
            const funcCompTrendData: Record<string, { sprints: string[], prodTotals: number[], qaTotals: number[] }> = {};

            for (const result of funcCompResults) {
              if (result.status !== 'fulfilled') continue;

              const { appName, idx, prodDefects, stackedTrend } = result.value;

              if ('error' in prodDefects) {
                console.warn(`[CardsAPI] Error fetching defects for ${appName}: ${prodDefects.error}`);
                continue;
              }

              const status = getFunctionalStatus(prodDefects);
              const nonProdTotal = prodDefects.non_prod_total || 0;
              const nonProdBlockerCritical = prodDefects.non_prod_blocker_critical || 0;
              const nonProdHigh = prodDefects.non_prod_high || 0;

              funcCompTeams.push({
                name: toTitleCase(appName),
                color: FUNC_COMP_COLORS[idx % FUNC_COMP_COLORS.length],
                quality_score: 0,
                status: status,
                critical_count: (prodDefects.blocker_critical_severity || 0) + (prodDefects.non_prod_blocker_critical || 0),
                blocker_count: (prodDefects.high_severity || 0) + (prodDefects.non_prod_high || 0),
                production_defects: {
                  total: prodDefects.total_open_defects || 0,
                  critical: prodDefects.blocker_critical_severity || 0,
                  high: prodDefects.high_severity || 0,
                  other: prodDefects.others_severity || 0,
                },
                non_production_defects: {
                  total: nonProdTotal,
                  critical: nonProdBlockerCritical,
                  high: nonProdHigh,
                  other: Math.max(0, nonProdTotal - nonProdBlockerCritical - nonProdHigh),
                },
              });

              // Collect trend data from stacked trend
              const sprintNames = stackedTrend.map((s: any) => s.sprint_name);
              const prodTotals = stackedTrend.map((s: any) =>
                (s.prod_blocker_critical || 0) + (s.prod_high || 0) + (s.prod_others || 0)
              );
              const qaTotals = stackedTrend.map((s: any) =>
                (s.qa_blocker_critical || 0) + (s.qa_high || 0) + (s.qa_others || 0)
              );

              funcCompTrendData[toTitleCase(appName)] = { sprints: sprintNames, prodTotals, qaTotals };
            }

            if (funcCompTeams.length < 2) {
              return c.json({
                status: "error",
                message: `Failed to fetch data for enough applications. Succeeded: ${funcCompTeams.map((a: any) => a.name).join(', ')}`,
                conversation_id: effectiveConversationId,
              }, 500);
            }

            // Sort teams: Green first → Yellow → Red, then by total prod defects ascending
            const funcStatusOrder: Record<string, number> = { 'GREEN': 1, 'YELLOW': 2, 'RED': 3 };
            funcCompTeams.sort((a: any, b: any) => {
              const aOrder = funcStatusOrder[a.status] || 4;
              const bOrder = funcStatusOrder[b.status] || 4;
              if (aOrder !== bOrder) return aOrder - bOrder;
              return a.production_defects.total - b.production_defects.total;
            });
            console.log(`[CardsAPI] Sorted ${funcCompTeams.length} teams by status: ${funcCompTeams.map((t: any) => `${t.name}(${t.status})`).join(', ')}`);

            // Build trend charts — use first app that HAS sprint data as reference
            const funcRefApp = funcCompTeams.find((t: any) => (funcCompTrendData[t.name]?.sprints?.length || 0) > 0)?.name || funcCompTeams[0].name;
            const funcSprintLabels = funcCompTrendData[funcRefApp]?.sprints || [];

            // ── Trend Charts (multi-line) ──
            // UI format: lines=[{key,name,color}], series=[{month:"Q3.5", teamA:val, teamB:val}]
            const funcChartLines = funcCompTeams.map((t: any) => ({
              key: t.name,
              name: t.name,
              color: t.color,
            }));

            // Production Defect Trend Chart
            const prodTrendSeries = funcSprintLabels.map((sprint: string, si: number) => {
              const point: Record<string, string | number> = { month: sprint };
              funcCompTeams.forEach((team: any) => {
                const td = funcCompTrendData[team.name];
                point[team.name] = td?.prodTotals?.[si] ?? 0;
              });
              return point;
            });

            const productionDefectTrendChart = {
              title: "Production Defect Trend",
              graphType: "multi-line",
              data: {
                lines: funcChartLines,
                series: prodTrendSeries,
              },
            };

            // Non-Production Defect Trend Chart
            const nonProdTrendSeries = funcSprintLabels.map((sprint: string, si: number) => {
              const point: Record<string, string | number> = { month: sprint };
              funcCompTeams.forEach((team: any) => {
                const td = funcCompTrendData[team.name];
                point[team.name] = td?.qaTotals?.[si] ?? 0;
              });
              return point;
            });

            const nonProductionDefectTrendChart = {
              title: "Non-Production Defect Trend",
              graphType: "multi-line",
              note: "High Non-PROD defect counts indicate code quality issues in QA/UAT/Dev that may escalate to Production if not addressed before deployment.",
              data: {
                lines: funcChartLines,
                series: nonProdTrendSeries,
              },
            };

            // ── Environment Breakdown ──
            const totalProdDefects = funcCompTeams.reduce((sum: number, t: any) => sum + t.production_defects.total, 0);
            const totalProdCritical = funcCompTeams.reduce((sum: number, t: any) => sum + t.production_defects.critical, 0);
            const totalProdHigh = funcCompTeams.reduce((sum: number, t: any) => sum + t.production_defects.high, 0);
            const totalProdOther = funcCompTeams.reduce((sum: number, t: any) => sum + t.production_defects.other, 0);

            const totalNonProdDefects = funcCompTeams.reduce((sum: number, t: any) => sum + t.non_production_defects.total, 0);
            const totalNonProdCritical = funcCompTeams.reduce((sum: number, t: any) => sum + t.non_production_defects.critical, 0);
            const totalNonProdHigh = funcCompTeams.reduce((sum: number, t: any) => sum + t.non_production_defects.high, 0);
            const totalNonProdOther = funcCompTeams.reduce((sum: number, t: any) => sum + t.non_production_defects.other, 0);

            const totalCriticalAllEnvs = totalProdCritical + totalNonProdCritical;
            const totalHighAllEnvs = totalProdHigh + totalNonProdHigh;

            // Calculate change % by comparing last 2 sprints from trend data
            const calcChange = (trendArr: number[]): { change: string, changeDirection: string } => {
              if (trendArr.length < 2) return { change: "0%", changeDirection: "neutral" };
              const last = trendArr[trendArr.length - 1] ?? 0;
              const prev = trendArr[trendArr.length - 2] ?? 0;
              if (prev === 0) return { change: "0%", changeDirection: "neutral" };
              const pctChange = Math.round(((last - prev) / prev) * 100);
              return {
                change: `${Math.abs(pctChange)}%`,
                changeDirection: pctChange > 0 ? "up" : pctChange < 0 ? "down" : "neutral",
              };
            };

            // Aggregate prod/non-prod/critical/high totals per sprint across all teams
            const aggregateProdPerSprint = funcSprintLabels.map((_: string, si: number) =>
              funcCompTeams.reduce((sum: number, t: any) => sum + (funcCompTrendData[t.name]?.prodTotals?.[si] || 0), 0)
            );
            const aggregateNonProdPerSprint = funcSprintLabels.map((_: string, si: number) =>
              funcCompTeams.reduce((sum: number, t: any) => sum + (funcCompTrendData[t.name]?.qaTotals?.[si] || 0), 0)
            );

            const prodChange = calcChange(aggregateProdPerSprint);
            const nonProdChange = calcChange(aggregateNonProdPerSprint);

            const environmentBreakdownChart = {
              title: "Organization Environment Breakdown",
              data: {
                production: {
                  title: "Production Defects",
                  total: totalProdDefects,
                  severity: {
                    critical: totalProdCritical,
                    high: totalProdHigh,
                    others: totalProdOther,
                  },
                },
                nonProduction: {
                  title: "Non-Production Defects",
                  total: totalNonProdDefects,
                  severity: {
                    critical: totalNonProdCritical,
                    high: totalNonProdHigh,
                    others: totalNonProdOther,
                  },
                },
              },
              stats: [
                { label: "Production Defects", value: totalProdDefects, change: prodChange.change, changeDirection: prodChange.changeDirection, color: "#3b82f6" },
                { label: "Non-PROD Defects", value: totalNonProdDefects, change: nonProdChange.change, changeDirection: nonProdChange.changeDirection, color: "#3b82f6" },
                { label: "Critical (All Envs)", value: totalCriticalAllEnvs, change: "0%", changeDirection: "neutral", color: "#ef4444" },
                { label: "High (All Envs)", value: totalHighAllEnvs, change: "0%", changeDirection: "neutral", color: "#ef4444" },
              ],
            };

            // ── Summary ──
            const greenTeams = funcCompTeams.filter((t: any) => t.status === "GREEN");
            const yellowTeams = funcCompTeams.filter((t: any) => t.status === "YELLOW");
            const redTeams = funcCompTeams.filter((t: any) => t.status === "RED");

            // Best Quality: fewest prod defects among GREEN teams (or fewest overall)
            const sortedByProdTotal = [...funcCompTeams].sort((a: any, b: any) => a.production_defects.total - b.production_defects.total);
            const bestQuality = greenTeams.length > 0
              ? [...greenTeams].sort((a: any, b: any) => a.production_defects.total - b.production_defects.total)[0]
              : sortedByProdTotal[0];

            // Most Improved: largest prod defect reduction (last vs previous sprint)
            let mostImproved: any = null;
            let bestDelta = 0;
            for (const team of funcCompTeams) {
              const td = funcCompTrendData[team.name];
              if (td && td.prodTotals.length >= 2) {
                const delta = (td.prodTotals[td.prodTotals.length - 2] ?? 0) - (td.prodTotals[td.prodTotals.length - 1] ?? 0);
                if (delta > bestDelta) {
                  bestDelta = delta;
                  mostImproved = team;
                }
              }
            }

            // Needs Attention: most critical+blocker defects (RED teams first)
            const needsAttention = redTeams.length > 0
              ? [...redTeams].sort((a: any, b: any) => b.critical_count - a.critical_count)[0]
              : [...funcCompTeams].sort((a: any, b: any) => b.critical_count - a.critical_count)[0];

            // Fewest Defects: lowest prod total
            const fewestDefects = sortedByProdTotal[0];

            const summary = {
              title: "Summary",
              items: [
                { label: "Best Quality", value: bestQuality?.name || "N/A" },
                { label: "Most Improved", value: mostImproved?.name || "N/A" },
                { label: "Needs Attention", value: needsAttention?.name || "N/A" },
                { label: "Fewest Defects", value: fewestDefects?.name || "N/A" },
              ],
            };

            // Build overview text
            const overviewParts: string[] = [];
            overviewParts.push(`Organization-wide functional quality metrics across ${funcCompTeams.length} teams.`);
            if (greenTeams.length > 0) overviewParts.push(`${greenTeams.length} team${greenTeams.length > 1 ? 's' : ''} in GREEN status.`);
            if (yellowTeams.length > 0) overviewParts.push(`${yellowTeams.length} team${yellowTeams.length > 1 ? 's' : ''} in YELLOW status.`);
            if (redTeams.length > 0) overviewParts.push(`${redTeams.length} team${redTeams.length > 1 ? 's' : ''} in RED status.`);
            if (bestQuality && bestQuality.status === "GREEN") {
              overviewParts.push(`${bestQuality.name} leads with ${bestQuality.critical_count === 0 ? 'zero critical issues' : bestQuality.production_defects.total + ' total defects'}.`);
            }
            const overview = overviewParts.join(' ');

            console.log(`[CardsAPI] ✅ Functional quality comparison generated for ${funcCompTeams.length} apps: ${funcCompTeams.map((t: any) => t.name).join(', ')}`);

            // Build response matching UI structure
            const funcCompResponse = {
              status: "success",
              data: {
                title: "Functional Quality Overview",
                contentType: "functional-quality-overview",
                teamsContext: {
                  label: "Teams",
                  teams: funcCompTeams.map((t: any) => ({ name: t.name, color: t.color })),
                },
                qualityStatusRankings: {
                  title: "Quality Status Rankings",
                  teams: funcCompTeams,
                  overview: overview,
                },
                productionDefectTrendChart,
                nonProductionDefectTrendChart,
                environmentBreakdownChart,
                summary,
              },
            };

            // Cache the response (fire-and-forget)
            cacheClient.set("functionalcomparison", funcCompCacheKey, funcCompResponse).catch(err => {
              console.error(`[CardsAPI] Failed to cache functionalcomparison: ${err.message}`);
            });

            return c.json({
              ...funcCompResponse,
              conversation_id: effectiveConversationId,
              timestamp: new Date().toISOString(),
            });
          } catch (funcCompError: any) {
            console.error(`[CardsAPI] Functional quality comparison error: ${funcCompError.message}`);
            return c.json({
              status: "error",
              message: `Failed to generate functional quality comparison: ${funcCompError.message}`,
              conversation_id: effectiveConversationId,
            }, 500);
          }
        }

        // Step 4b-UMBRELLA: Umbrella is org-wide (no project name needed) — inject synthetic project
        else if (extractionResult.metricCategory === "umbrella" && extractionResult.projectNames.length === 0) {
          console.log(`[CardsAPI] Umbrella query detected (org-wide) — injecting "organization-wide" as project name`);
          extractionResult.projectNames = ["organization-wide"];
          skipFuzzyMatching = true; // No fuzzy matching needed for umbrella
        }

        // Step 4b-SENTINELONE: SentinelOne is org-wide (no project name needed) — inject synthetic project
        else if (extractionResult.metricCategory === "sentinelone" && extractionResult.projectNames.length === 0) {
          console.log(`[CardsAPI] SentinelOne query detected (org-wide) — injecting "organization-wide" as project name`);
          extractionResult.projectNames = ["organization-wide"];
          skipFuzzyMatching = true; // No fuzzy matching needed for sentinelone
        }

        // Step 4b-SILVERFORT: Silverfort is org-wide (no project name needed) — inject synthetic project
        else if (extractionResult.metricCategory === "silverfort" && extractionResult.projectNames.length === 0) {
          console.log(`[CardsAPI] Silverfort query detected (org-wide) — injecting "organization-wide" as project name`);
          extractionResult.projectNames = ["organization-wide"];
          skipFuzzyMatching = true; // No fuzzy matching needed for silverfort
        }

        // Step 4b-DYNATRACE: Dynatrace is org-wide (no project name needed) — inject synthetic project
        else if (extractionResult.metricCategory === "dynatrace" && extractionResult.projectNames.length === 0) {
          console.log(`[CardsAPI] Dynatrace query detected (org-wide) — injecting "organization-wide" as project name`);
          extractionResult.projectNames = ["organization-wide"];
          skipFuzzyMatching = true; // No fuzzy matching needed for dynatrace
        }

        // Step 4b-DATADOG: DataDog is org-wide (no project name needed) — inject synthetic project
        else if (extractionResult.metricCategory === "datadog" && extractionResult.projectNames.length === 0) {
          console.log(`[CardsAPI] DataDog query detected (org-wide) — injecting "organization-wide" as project name`);
          extractionResult.projectNames = ["organization-wide"];
          skipFuzzyMatching = true; // No fuzzy matching needed for datadog
        }

        // Step 4b-SILVERFORT_DATA: Silverfort data is org-wide (no project name needed) — inject synthetic project
        else if (extractionResult.metricCategory === "silverfort_data" && extractionResult.projectNames.length === 0) {
          console.log(`[CardsAPI] Silverfort data query detected (org-wide) — injecting "organization-wide" as project name`);
          extractionResult.projectNames = ["organization-wide"];
          skipFuzzyMatching = true; // No fuzzy matching needed for silverfort_data
        }

        // Step 4b-ITAM_DATA: ITAM data is org-wide (no project name needed) — inject synthetic project
        else if (extractionResult.metricCategory === "itam_data" && extractionResult.projectNames.length === 0) {
          console.log(`[CardsAPI] ITAM data query detected (org-wide) — injecting "organization-wide" as project name`);
          extractionResult.projectNames = ["organization-wide"];
          skipFuzzyMatching = true;
        }

        // Step 4b-JIRA_TICKETS: Jira tickets is org-wide (no project name needed) — inject synthetic project
        else if (extractionResult.metricCategory === "jira_tickets" && extractionResult.projectNames.length === 0) {
          console.log(`[CardsAPI] Jira tickets query detected (org-wide) — injecting "organization-wide" as project name`);
          extractionResult.projectNames = ["organization-wide"];
          skipFuzzyMatching = true;
        }

        // Step 4c: Handle non-vulnerability/non-umbrella queries without project names
        else if (extractionResult.projectNames.length === 0) {
          console.log(`[CardsAPI] Query has valid metric category but no project names - returning intent-only response`);
          return c.json({
            status: "success",
            card_name: extractionResult.metricCategory,
            data: [],
            timePeriod: extractionResult.timePeriodDays,
            note: "Query extracted successfully but no specific project mentioned",
            conversation_id: effectiveConversationId,  // ✅ FIXED: Add conversation_id
            cached: false,
            timestamp: new Date().toISOString(),
          });
        }

        // Step 5: Apply fuzzy matching to project names (skip if pre-routing already resolved, or vulnerability with default "all")
        const mappedNames = skipFuzzyMatching ? [] : (preRoutingFuzzyDone ? extractionResult.projectNames : await applyFuzzyMatching(extractionResult.projectNames));

        console.log(
          `[CardsAPI] Fuzzy matching result:`,
          JSON.stringify(mappedNames)
        );

        // Step 6: Handle multi-project queries
        if (mappedNames.length > 1) {
          console.log(`[CardsAPI] Multi-project query detected: ${mappedNames.length} projects`);

          // Override cardName and timePeriod for multi-project flow
          const extractedCardName = extractionResult.metricCategory;
          const extractedTimePeriod = extractionResult.timePeriodDays;

          // Fetch MCP tools once (shared across all projects)
          const client = await mastraMCPClient.getClient();
          const toolsMap = await client.getTools();

          if (!toolsMap || Object.keys(toolsMap).length === 0) {
            console.error('[CardsAPI] No MCP tools available');
            return c.json({
              status: "error",
              message: "Service temporarily unavailable (MCP tools not loaded)",
              conversation_id: effectiveConversationId  // ✅ FIXED: Add conversation_id
            }, 503);
          }

          // Fetch cards for all projects in parallel
          const cardPromises = mappedNames.map(async (projName: string) => {
            try {
              // Route to appropriate card fetcher based on cardName
              let cardData;
              const lower = extractedCardName.toLowerCase();

              if (lower === "application_info") {
                const cmdbRaw = await getAppInfo(projName, toolsMap);
                cardData = buildApplicationInfoCard(cmdbRaw, projName);
              } else if (lower === "operational") {
                const cmdbRaw = await getAppInfo(projName, toolsMap);
                const raw = await getOperationalMetrics(projName, toolsMap);
                cardData = buildOperationalCard(raw, cmdbRaw, projName);
              } else if (lower === "quality" || lower === "code_quality") {
                // Use MCP tools only - no redundant direct SonarQube API calls
                // PERF FIX: Removed getTrendingMetrics - it was fetched but never used
                const cqClient = getCodeQualityMetricsClient();
                const [cmdbRaw, raw, sprintMetrics, perSprintCov, snykMetrics, perSprintRatings] = await Promise.all([
                  getAppInfo(projName, toolsMap),
                  getCodeQuality(projName, toolsMap),
                  getCodeQualitySprintMetrics(projName),
                  cqClient.getPerSprintCoverage(projName, 6),
                  cqClient.getSnykSprintMetrics(projName, 6),
                  cqClient.getPerSprintRatings(projName, 6),
                ]);
                cardData = buildCodeQualityCard(raw, cmdbRaw, projName, sprintMetrics, perSprintCov, snykMetrics, perSprintRatings);
                // Generate top 3 insights for multi-project code quality
                try {
                  const analysisService = getCodeQualityAnalysisService();
                  const analysisResult = await analysisService.analyzeCodeQuality(projName, 6, "gemini-2.5-flash");
                  (cardData as any).top3Insights = analysisResult.top3Insights;
                } catch (llmError: any) {
                  console.error(`[CardsAPI] Code quality top 3 insights failed for ${projName}: ${llmError.message}`);
                }
              } else if (lower === "functional" || lower === "functional_defects") {
                const [cmdbRaw, raw, stackedData] = await Promise.all([
                  getAppInfo(projName, toolsMap),
                  getProductionDefectsDirect(projName),
                  getJiraDefectsClient().getDefectTrendStacked(projName, 6),
                ]);
                cardData = buildFunctionalDefectsCard(raw, cmdbRaw, projName, stackedData);
                // Generate top 3 insights for multi-project functional defects
                try {
                  const analysisService = getFunctionalDefectsAnalysisService();
                  const analysisResult = await analysisService.analyzeFunctionalDefects(projName, 6, "gemini-2.5-flash");
                  (cardData as any).top3Insights = analysisResult.top3Insights;
                } catch (llmError: any) {
                  console.error(`[CardsAPI] Functional defects top 3 insights failed for ${projName}: ${llmError.message}`);
                }
              } else if (lower === "performance") {
                const requestedDays = getDaysFromTimePeriod(extractedTimePeriod);
                const [cmdbRaw, performanceData] = await Promise.all([
                  getAppInfo(projName, toolsMap),
                  getPerformanceMetrics(projName, toolsMap, requestedDays),
                ]);
                cardData = buildPerformanceCard(cmdbRaw, projName, performanceData, requestedDays);
              } else if (lower === "sprintdata" || lower === "sprint_data" || lower === "sprint") {
                const [cmdbRaw, sprintData, teamLeadName] = await Promise.all([
                  getAppInfo(projName, toolsMap),
                  getSprintDataMetrics(projName),
                  getTeamLeadInfo(projName),
                ]);
                cardData = buildSprintDataCard(sprintData, cmdbRaw, projName, teamLeadName);
              } else if (lower === "umbrella") {
                // Umbrella is org-wide — no project name or CMDB needed
                const raw = await getUmbrellaMetrics(toolsMap);
                cardData = buildUmbrellaCard(raw);
              } else if (lower === "sentinelone") {
                // SentinelOne is org-wide — no project name or CMDB needed
                const raw = await getSentinelOneMetrics();
                if ((raw as any).error) {
                  cardData = [{ error: `Failed to fetch SentinelOne metrics: ${(raw as any).error}` }];
                } else {
                  cardData = buildSentinelOneCard(raw);
                }
              } else if (lower === "silverfort") {
                // Silverfort is org-wide — identity security / service account protection
                const raw = await getSilverfortMetrics();
                if ((raw as any).error) {
                  cardData = [{ error: `Failed to fetch Silverfort metrics: ${(raw as any).error}` }];
                } else {
                  cardData = buildSilverfortCard(raw);
                }
              } else {
                cardData = [{ error: `Unsupported card type: ${extractedCardName}` }];
              }

              return { projectName: projName, data: cardData };
            } catch (error) {
              console.error(`[CardsAPI] Failed to fetch card for ${projName}:`, error);
              return {
                projectName: projName,
                data: [{ error: `Failed to fetch data: ${error instanceof Error ? error.message : String(error)}` }]
              };
            }
          });

          const results = await Promise.allSettled(cardPromises);

          // Aggregate results into keyed structure
          const aggregatedData: Record<string, any[]> = {};
          const failedProjects: string[] = [];

          results.forEach((result, idx) => {
            // Use fallback name instead of skipping undefined names (better error handling from feature branch)
            const projName = mappedNames[idx] ?? `unknown_${idx}`;
            if (result.status === 'fulfilled') {
              aggregatedData[projName] = result.value.data;

              // FIX: Save card context for each project in multi-project mode
              if (extractedCardName) {
                saveCardContextAsync(
                  effectiveConversationId,
                  user_email,
                  result.value,
                  extractedCardName as CardType,
                  projName,
                  extractedTimePeriod === "NA" ? 0 : extractedTimePeriod,
                  getPermissionMeta()
                );
              }
            } else {
              aggregatedData[projName] = [{ error: "Failed to fetch data" }];
              failedProjects.push(projName);
            }
          });

          // Return multi-project response
          return c.json({
            status: failedProjects.length === 0 ? "success" : "partial_success",
            card_name: extractedCardName,
            data: aggregatedData,
            application_names: mappedNames,
            count: mappedNames.length,
            failures: failedProjects.length > 0 ? failedProjects : undefined,
            timePeriod: extractedTimePeriod,
            conversation_id: effectiveConversationId,  // ✅ FIXED: Add conversation_id
            cached: false,
            timestamp: new Date().toISOString(),
          });
        }

        // Step 7: Single project flow - Override parameters with extracted values
        // Skip overwriting if we already set values for vulnerability card (skipFuzzyMatching=true)
        // BUT for umbrella, we still need to set cardName/timePeriod/projectName
        if (!skipFuzzyMatching) {
          projectName = mappedNames[0] ?? projectName;
          cardName = extractionResult.metricCategory;
          timePeriod = extractionResult.timePeriodDays;
        } else if (extractionResult.metricCategory === "umbrella") {
          projectName = "organization-wide";
          cardName = "umbrella";
          timePeriod = extractionResult.timePeriodDays;
        } else if (extractionResult.metricCategory === "sentinelone") {
          projectName = "organization-wide";
          cardName = "sentinelone";
          timePeriod = extractionResult.timePeriodDays;
        } else if (extractionResult.metricCategory === "silverfort") {
          projectName = "organization-wide";
          cardName = "silverfort";
          timePeriod = extractionResult.timePeriodDays;
        } else if (extractionResult.metricCategory === "dynatrace") {
          projectName = "organization-wide";
          cardName = "dynatrace";
          timePeriod = extractionResult.timePeriodDays;
        } else if (extractionResult.metricCategory === "datadog") {
          projectName = "organization-wide";
          cardName = "datadog";
          timePeriod = extractionResult.timePeriodDays;
        } else if (extractionResult.metricCategory === "silverfort_data") {
          projectName = "organization-wide";
          cardName = "silverfort_data";
          timePeriod = extractionResult.timePeriodDays;
        } else if (extractionResult.metricCategory === "itam_data") {
          projectName = "organization-wide";
          cardName = "itam_data";
          timePeriod = extractionResult.timePeriodDays;
        } else if (extractionResult.metricCategory === "jira_tickets") {
          projectName = "organization-wide";
          cardName = "jira_tickets";
          timePeriod = extractionResult.timePeriodDays;
        }

        console.log(`[CardsAPI] Extracted params: project=${projectName}, card=${cardName}, timePeriod=${timePeriod}`);

      } catch (error) {
        // Enhanced error logging
        console.error('[CardsAPI] Intent extraction failed:', {
          query: query,
          error: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : undefined,
          timestamp: new Date().toISOString(),
        });

        return c.json({
          status: "error",
          message: "Failed to extract intent from query",
          error: error instanceof Error ? error.message : String(error),
          hint: "Try using explicit projectName and metricName parameters",
          conversation_id: effectiveConversationId  // ✅ FIXED: Add conversation_id
        }, 500);
      }
    }

    // ====================================================================
    // PERMISSION GATE (non-query path) — when metricName is provided directly
    // Only runs if the query-mode path above was NOT executed (no query param)
    // BUG-7 FIX: Reuse cached permissions from query path if already resolved
    // ====================================================================
    if (!query || query.trim() === '' || query.trim().toLowerCase() === 'undefined') {
      const directPermissions = permissionsResolved && cachedPermissions
        ? cachedPermissions
        : await resolvePermissions(jwtUser?.groups, jwtUser?.email, requestBody.user_role);
      // Cache for reuse in dashboard per-card RBAC filtering
      if (!cachedPermissions) {
        cachedPermissions = directPermissions;
        permissionsResolved = true;
      }

      const directGateResult = checkPermission(directPermissions, cardName || null);

      if (!directGateResult.allowed) {
        const deniedCategory = directGateResult.deniedCategory || cardName || "unknown";
        console.log(`[PermissionGate] DENIED Cards (direct): User ${user_email} (role=${directPermissions.resolvedRole}) cannot access "${deniedCategory}". Allowed: [${directPermissions.allowedMcpServers.join(", ")}]`);

        // BUG-15 FIX: Async audit log for cards (direct path) denial
        try {
          const { pgSessionClient } = await import("../setup");
          pgSessionClient.insertSession({
            id: crypto.randomUUID(),
            session_id: `cards-audit-${Date.now()}`,
            user_email: user_email || "unknown",
            conversation_id: effectiveConversationId,
            question: `[Cards Direct] ${cardName} for ${projectName}`,
            answer: directGateResult.denialResponse!,
            metadata: { permission_denied: true, denied_category: deniedCategory, endpoint: "/v1/cards/get_all_metrics" },
            session_expire_ts: new Date(Date.now() + 24 * 60 * 60 * 1000),
          }).catch((e: any) => console.error("[PermissionGate] Cards audit log error (non-critical):", e));
        } catch (e) { /* non-critical */ }

        return c.json({
          status: "error",
          error: "permission_denied",
          message: directGateResult.denialResponse,
          denied_category: deniedCategory,
          allowed_categories: directPermissions.allowedMcpServers,
          conversation_id: effectiveConversationId,
          timestamp: new Date().toISOString(),
        }, 403);
      }
    }

    // ====================================================================
    // VALIDATION - Ensure projectName and cardName are set
    // ====================================================================
    // Handle "NA" as if not provided (common when frontend sends default values)
    const effectiveProjectName = (projectName && projectName !== "NA") ? projectName : null;
    const effectiveCardName = (cardName && cardName !== "NA") ? cardName : null;

    if (!effectiveProjectName || !effectiveCardName) {
      return c.json({
        status: "error",
        message: "projectName and metricName are required (or provide query parameter with actual question text)",
        hint: "If using query mode, ensure the query parameter contains your actual question, not 'undefined'",
        conversation_id: effectiveConversationId  // ✅ FIXED: Add conversation_id
      }, 400);
    }

    // Use effective values for rest of processing
    projectName = effectiveProjectName;
    cardName = effectiveCardName;

    // CRITICAL FIX #2: Add input validation for projectName and cardName
    const projectValidation = validateProjectName(projectName);
    if (!projectValidation.isValid) {
      console.warn(`[CardsAPI] Invalid project name: ${projectName} - ${projectValidation.error}`);
      return c.json(
        {
          status: "error",
          message: `Invalid project name: ${projectValidation.error}`,
          conversation_id: effectiveConversationId  // ✅ FIXED: Add conversation_id
        },
        400
      );
    }

    const cardValidation = validateCardName(cardName);
    if (!cardValidation.isValid) {
      console.warn(`[CardsAPI] Invalid card name: ${cardName} - ${cardValidation.error}`);
      return c.json(
        {
          status: "error",
          message: `Invalid card name: ${cardValidation.error}`,
          allowed_cards: ['operational', 'quality', 'functional', 'performance', 'sprintdata', 'vulnerability', 'umbrella', 'sentinelone', 'silverfort', 'dynatrace', 'datadog', 'silverfort_data', 'itam_data', 'jira_tickets', 'all', 'dashboard'],
          conversation_id: effectiveConversationId  // ✅ FIXED: Add conversation_id
        },
        400
      );
    }

    // Use sanitized values from validation
    const sanitizedProjectName = projectValidation.sanitized!;
    const safeCardName = cardValidation.sanitized!;

    // ================================================================
    // NORMALIZE PROJECT NAME: Resolve synonyms to canonical names
    // This ensures "rco ca" → "reading clubs online ca" for consistent
    // MCP server calls and cache keys
    // ================================================================
    // FIX: Skip fuzzy matching for vulnerability cards when projectName is "all" or multi-platform
    // "all" is a valid platform filter value for vulnerability queries, NOT a project name
    // Multi-platform values like "Windows Server, Linux Server" should also skip fuzzy matching
    // Fuzzy matching "all" can incorrectly match to other project names like "payment portal"
    const isVulnCard = safeCardName.toLowerCase() === 'vulnerability' ||
                       safeCardName.toLowerCase() === 'vulnerabilities' ||
                       safeCardName.toLowerCase() === 'vuln';
    const isAllPlatforms = sanitizedProjectName.toLowerCase() === 'all';
    const isMultiPlatform = isVulnCard && sanitizedProjectName.includes(',');

    const isUmbrellaCard = safeCardName.toLowerCase() === 'umbrella';
    const isSentinelOneCard = safeCardName.toLowerCase() === 'sentinelone';
    const isSilverfortCard = safeCardName.toLowerCase() === 'silverfort';
    const isDynatraceCard = safeCardName.toLowerCase() === 'dynatrace';
    const isDataDogCard = safeCardName.toLowerCase() === 'datadog';
    const isSilverfortDataCard = safeCardName.toLowerCase() === 'silverfort_data';
    const isITAMDataCard = safeCardName.toLowerCase() === 'itam_data';
    const isJiraTicketsCard = safeCardName.toLowerCase() === 'jira_tickets';

    let safeProjectName: string;
    if (isUmbrellaCard) {
      // Umbrella is org-wide — no project name resolution needed
      console.log(`[CardsAPI] Umbrella card (org-wide) - skipping project name resolution`);
      safeProjectName = 'organization-wide';
    } else if (isSentinelOneCard) {
      // SentinelOne is org-wide — no project name resolution needed
      console.log(`[CardsAPI] SentinelOne card (org-wide) - skipping project name resolution`);
      safeProjectName = 'organization-wide';
    } else if (isSilverfortCard) {
      // Silverfort is org-wide — no project name resolution needed
      console.log(`[CardsAPI] Silverfort card (org-wide) - skipping project name resolution`);
      safeProjectName = 'organization-wide';
    } else if (isDynatraceCard) {
      // Dynatrace is org-wide — no project name resolution needed
      console.log(`[CardsAPI] Dynatrace card (org-wide) - skipping project name resolution`);
      safeProjectName = 'organization-wide';
    } else if (isDataDogCard) {
      // DataDog is org-wide — no project name resolution needed
      console.log(`[CardsAPI] DataDog card (org-wide) - skipping project name resolution`);
      safeProjectName = 'organization-wide';
    } else if (isSilverfortDataCard) {
      // Silverfort data is org-wide — no project name resolution needed
      console.log(`[CardsAPI] Silverfort data card (org-wide) - skipping project name resolution`);
      safeProjectName = 'organization-wide';
    } else if (isDataDogCard) {
      // DataDog is org-wide — no project name resolution needed
      console.log(`[CardsAPI] DataDog card (org-wide) - skipping project name resolution`);
      safeProjectName = 'organization-wide';
    } else if (isITAMDataCard) {
      // ITAM data is org-wide — no project name resolution needed
      console.log(`[CardsAPI] ITAM data card (org-wide) - skipping project name resolution`);
      safeProjectName = 'organization-wide';
    } else if (isJiraTicketsCard) {
      // Jira tickets is org-wide — no project name resolution needed
      console.log(`[CardsAPI] Jira tickets card (org-wide) - skipping project name resolution`);
      safeProjectName = 'organization-wide';
    } else if (isVulnCard && isAllPlatforms) {
      // For vulnerability cards with "all" platforms, skip fuzzy matching
      console.log(`[CardsAPI] Vulnerability card with 'all' platforms - skipping project name resolution`);
      safeProjectName = 'all';
    } else if (isMultiPlatform) {
      // For vulnerability cards with multi-platform (comma-separated), skip fuzzy matching
      // e.g., "Windows Server, Linux Server" → pass through as-is for DB layer to handle
      console.log(`[CardsAPI] Vulnerability card with multi-platform '${sanitizedProjectName}' - skipping project name resolution`);
      safeProjectName = sanitizedProjectName;
    } else {
      const sharedManager = getSharedPoolManager();
      const canonicalProjectName = await sharedManager.resolveProjectName(sanitizedProjectName);
      safeProjectName = canonicalProjectName || sanitizedProjectName;

      if (canonicalProjectName && canonicalProjectName !== sanitizedProjectName) {
        console.log(`[CardsAPI] 🔄 Normalized project name: "${sanitizedProjectName}" → "${canonicalProjectName}"`);
      }
    }

    // Log request received
    console.log(`\n[CardsAPI] ========================================`);
    console.log(`[CardsAPI] REQUEST START: project="${safeProjectName}", card="${safeCardName}", timePeriod=${timePeriod}`);
    console.log(`[CardsAPI] ========================================`);

    try {
      console.log('[CardsAPI] Step 1/4: Connecting to MCP client...');
      const client = await mastraMCPClient.getClient();
      console.log('[CardsAPI] ✓ MCP client connected');

      console.log('[CardsAPI] Step 2/4: Fetching available tools...');
      const toolsMap = await client.getTools();
      console.log(`[CardsAPI] ✓ Tools fetched: ${Object.keys(toolsMap).length} tools available`);

      // Production Fix #2: Validate MCP tools are available
      if (!toolsMap || Object.keys(toolsMap).length === 0) {
        console.error('[CardsAPI] No MCP tools available');
        return c.json({
          status: "error",
          message: "Service temporarily unavailable (MCP tools not loaded)",
          conversation_id: effectiveConversationId,  // ✅ FIXED: Add conversation_id
          timestamp: new Date().toISOString(),
        }, 503);
      }

      const lower = safeCardName;

      // ====================================================================
      // 1) APPLICATION INFO (with caching)
      // ====================================================================
      if (lower === "application_info") {
        console.log(`[CardsAPI] Step 3/4: Processing APPLICATION_INFO card for ${safeProjectName}...`);

        // Check cache first
        const cacheClient = getCardCacheClient();
        const cacheResult = await cacheClient.get("application_info", safeProjectName);

        if (cacheResult.hit && cacheResult.data) {
          console.log(`[CardsAPI] ✅ CACHE HIT: APPLICATION_INFO card for ${safeProjectName} (age: ${cacheResult.age}s)`);

          // CRITICAL FIX: Save card to database even on cache hit (for mode="card" support)
          const cacheResponse = {
            status: "success",
            card_name: "application_info",
            data: cacheResult.data,
            application_name: safeProjectName,
            timePeriod: timePeriod,
            cached: true,
            cacheAge: cacheResult.age,
            timestamp: new Date().toISOString(),
            // NOTE: suggestedQuestion removed - use /v1/insights endpoint instead
          };

          // Save card context for follow-up questions (fire-and-forget)
          const cardContextId = saveCardContextAsync(
            effectiveConversationId,
            user_email,
            cacheResponse,
            "application_info",
            safeProjectName,
            timePeriod,
            getPermissionMeta()
          );

          (cacheResponse as any).cardContextId = cardContextId;
          (cacheResponse as any).sessionId = sessionId;
          (cacheResponse as any).conversation_id = effectiveConversationId;

          return c.json(cacheResponse);
        }

        // Cache miss - fetch fresh data
        const cmdbRaw = await getAppInfo(safeProjectName, toolsMap);
        console.log(`[CardsAPI] ✓ Application info retrieved`);

        // Production Fix #1: Check for errors in tool results
        if (cmdbRaw?.error) {
          console.error(`[CardsAPI] CMDB fetch failed for ${safeProjectName}: ${cmdbRaw.error}`);
          return c.json({
            status: "error",
            message: `Failed to fetch application info: ${cmdbRaw.error}`,
            card_name: "application_info",
            application_name: safeProjectName,
            timestamp: new Date().toISOString(),
          }, 500);
        }

        const uiBlocks = buildApplicationInfoCard(cmdbRaw, safeProjectName);

        // Store in cache (fire and forget)
        cacheClient.set("application_info", safeProjectName, uiBlocks).catch(err => {
          console.error(`[CardsAPI] Failed to cache application_info card: ${err.message}`);
        });

        console.log(`[CardsAPI] Step 4/4: Building response...`);
        console.log(`[CardsAPI] ✅ SUCCESS: APPLICATION_INFO card for ${safeProjectName}`);
        console.log(`[CardsAPI] ========================================\n`);

        const response = {
          status: "success",
          card_name: "application_info",
          data: uiBlocks,
          application_name: safeProjectName,
          timePeriod: timePeriod,
          cached: false,
          timestamp: new Date().toISOString(),
        };

        // Fire-and-forget: Save card context for follow-up questions
        // FIX Bug #2: Pass raw data for extraction, not UI blocks
        const contextResponse = {
          ...response,
          data: cmdbRaw,  // Raw CMDB data
          uiBlocks: uiBlocks
        };

        const cardContextId = saveCardContextAsync(
          effectiveConversationId,
          user_email,
          contextResponse,  // Use contextResponse with raw data
          "application_info",
          safeProjectName,
          timePeriod,
          getPermissionMeta()
        );

        // Add cardContextId to response for frontend
        (response as any).cardContextId = cardContextId;
        (response as any).sessionId = sessionId;
        (response as any).conversation_id = effectiveConversationId;

        return c.json(response);
      }

      // ====================================================================
      // 2) OPERATIONAL (with caching)
      // ====================================================================
      if (lower === "operational") {
        console.log(`[CardsAPI] Step 3/4: Processing OPERATIONAL card for ${safeProjectName}...`);

        // Check cache first
        const cacheClient = getCardCacheClient();
        const cacheResult = await cacheClient.get("operational", safeProjectName);

        if (cacheResult.hit && cacheResult.data) {
          console.log(`[CardsAPI] ✅ CACHE HIT: OPERATIONAL card for ${safeProjectName} (age: ${cacheResult.age}s)`);

          // NOTE: No LLM calls in get_all_metrics - use /v1/insights endpoint instead

          // CRITICAL FIX: Save card to database even on cache hit (for mode="card" support)
          const cacheResponse = {
            status: "success",
            card_name: "operational",
            data: cacheResult.data.uiBlocks || cacheResult.data,
            // NOTE: top3Insights and suggestedQuestions removed - use /v1/insights endpoint instead
            application_name: safeProjectName,
            timePeriod: timePeriod,
            cached: true,
            cacheAge: cacheResult.age,
            timestamp: new Date().toISOString(),
          };

          // Save card context for follow-up questions (fire-and-forget)
          const cardContextId = saveCardContextAsync(
            effectiveConversationId,
            user_email,
            cacheResponse,
            "operational",
            safeProjectName,
            timePeriod,
            getPermissionMeta()
          );

          (cacheResponse as any).cardContextId = cardContextId;
          (cacheResponse as any).sessionId = sessionId;
          (cacheResponse as any).conversation_id = effectiveConversationId;

          return c.json(cacheResponse);
        }

        // Cache miss - fetch fresh data
        const cmdbRaw = await getAppInfo(safeProjectName, toolsMap);
        const raw = await getOperationalMetrics(safeProjectName, toolsMap);
        console.log(`[CardsAPI] ✓ Operational metrics retrieved`);

        // Production Fix #1: Check for errors in tool results
        if (raw?.error) {
          console.error(`[CardsAPI] Operational metrics fetch failed for ${safeProjectName}: ${raw.error}`);
          return c.json({
            status: "error",
            message: `Failed to fetch operational metrics: ${raw.error}`,
            card_name: "operational",
            application_name: safeProjectName,
            timestamp: new Date().toISOString(),
          }, 500);
        }

        const uiBlocks = buildOperationalCard(raw, cmdbRaw, safeProjectName);

        // ================================================================
        // GENERATE SUGGESTED QUESTIONS FOR EACH CARD (FOR BULB ICON)
        // ================================================================
        console.log(`[CardsAPI] 🔍 Generating suggested questions for each operational card...`);

        // Extract raw metrics for question generation
        const uptimeRaw = raw.uptime_raw || parseFloat(raw.uptime_30d || "0") || 0;
        const mttrRaw = raw.mttr_raw || parseFloat(raw.avg_mttr_min || "0") || 0;
        const mttaRaw = raw.mtta_raw || parseFloat(raw.avg_mtta_min || "0") || 0;

        // Prepare data structures for question generation
        const opAppInfoData: OperationalAppInfoData = {
          application_name: safeProjectName,
          application_owner: cmdbRaw.application_owner,
          business_owner: cmdbRaw.business_owner,
          business_criticality: cmdbRaw.business_criticality,
          data_classification: cmdbRaw.data_classification,
          install_status: cmdbRaw.install_status,
          data_hosting: cmdbRaw.data_hosting,
          uptime_percent: uptimeRaw,
          total_incidents: raw.total_incidents_30d ?? 0,
          critical_incidents: raw.p1_critical ?? 0,
        };

        const opMetricsData: OperationalMetricsData = {
          application_name: safeProjectName,
          uptime_percent: uptimeRaw,
          total_incidents: raw.total_incidents_30d ?? 0,
          mttr_minutes: mttrRaw,
          mtta_minutes: mttaRaw,
          system_status: raw.system_status || "OPERATIONAL",
        };

        const opTrendsData: OperationalTrendsData = {
          application_name: safeProjectName,
          monthly_data: [], // Will be populated from chart data if available
        };

        const incidentsData: ProductionIncidentsData = {
          application_name: safeProjectName,
          total_incidents: raw.total_incidents_30d ?? 0,
          p1_critical: raw.p1_critical ?? 0,
          p2_high: raw.p2_high ?? 0,
          p3_medium: raw.p3_medium ?? 0,
          p4_low: raw.p4_low ?? 0,
          badge_status: "good",
        };

        const uptimeData: UptimeData = {
          application_name: safeProjectName,
          uptime_percent: uptimeRaw,
          target_sla: 99.90,
          total_downtime_hours: raw.total_downtime_hours ?? 0,
          system_status: raw.system_status || "OPERATIONAL",
          badge_status: "good",
        };

        const mttrMttaData: MttrMttaData = {
          application_name: safeProjectName,
          mttr_minutes: mttrRaw,
          mtta_minutes: mttaRaw,
          mttr_target: 15,
          mtta_target: 5,
          badge_status: "good",
        };

        const backupData: BackupStatusData = {
          application_name: safeProjectName,
          last_backup: "2 hours ago",
          backup_frequency: "Every 4 hours",
          success_rate_percent: 100,
          badge_status: "good",
        };

        // NOTE: All LLM calls removed from get_all_metrics for faster response
        // Use /v1/insights endpoint to get top3Insights and suggestedQuestions separately

        // Store in cache (no LLM calls - just card data)
        const cacheData = {
          uiBlocks: uiBlocks,
          rawData: raw,  // Store raw data for /v1/insights endpoint
        };
        cacheClient.set("operational", safeProjectName, cacheData).catch(err => {
          console.error(`[CardsAPI] Failed to cache operational card: ${err.message}`);
        });

        console.log(`[CardsAPI] ✅ SUCCESS: OPERATIONAL card for ${safeProjectName}`);
        console.log(`[CardsAPI] ========================================\n`);

        const response = {
          status: "success",
          card_name: "operational",
          data: uiBlocks,
          // NOTE: top3Insights and suggestedQuestions removed - use /v1/insights endpoint instead
          application_name: safeProjectName,
          timePeriod: timePeriod,
          cached: false,
          timestamp: new Date().toISOString(),
        };

        // Fire-and-forget: Save card context for follow-up questions
        // FIX Bug #2: Pass raw data for extraction
        const contextResponse = {
          ...response,
          data: raw,  // Raw operational metrics data
          uiBlocks: uiBlocks
        };

        const cardContextId = saveCardContextAsync(
          effectiveConversationId,
          user_email,
          contextResponse,
          "operational",
          safeProjectName,
          timePeriod,
          getPermissionMeta()
        );

        // Add cardContextId to response for frontend
        (response as any).cardContextId = cardContextId;
        (response as any).sessionId = sessionId;
        (response as any).conversation_id = effectiveConversationId;

        return c.json(response);
      }

      // ====================================================================
      // 2b) UMBRELLA — Cisco DNS Security (org-wide, with caching)
      // ====================================================================
      if (lower === "umbrella") {
        console.log(`[CardsAPI] Step 3/4: Processing UMBRELLA card (org-wide)...`);

        const cacheClient = getCardCacheClient();
        const cacheResult = await cacheClient.get("umbrella", "organization-wide");

        if (cacheResult.hit) {
          console.log(`[CardsAPI] ✅ CACHE HIT: UMBRELLA card (age: ${cacheResult.age}s)`);
          const cached = cacheResult.data;
          cached.id = uuidv4();
          cached.cached = true;
          cached.cacheAge = cacheResult.age;
          cached.timestamp = new Date().toISOString();
          cached.sessionId = sessionId;
          cached.conversation_id = effectiveConversationId;
          return c.json(cached);
        }

        // Cache miss - fetch fresh data from 3 MCP tools in parallel
        const raw = await getUmbrellaMetrics(toolsMap);
        console.log(`[CardsAPI] ✓ Umbrella metrics retrieved`);

        if (raw?.error) {
          console.error(`[CardsAPI] Umbrella metrics fetch failed: ${raw.error}`);
          return c.json({
            status: "error",
            message: `Failed to fetch Umbrella metrics: ${raw.error}`,
            card_name: "umbrella",
            application_name: "organization-wide",
            timestamp: new Date().toISOString(),
          }, 500);
        }

        const uiBlocks = buildUmbrellaCard(raw);

        // Build per-OS scope data and multi-view trend data
        const scopeData = buildPerOsScopeData(raw);
        const trendDataByScope: Record<string, any> = {};
        for (const scopeKey of Object.keys(scopeData)) {
          const sv = scopeData[scopeKey];
          trendDataByScope[scopeKey] = generateUmbrellaTrendDataMultiView({
            compliant: sv.compliant, outdated: sv.outdated,
            notInstalled: sv.notInstalled, inactive: sv.inactive,
            coveragePercent: sv.coveragePercent, compliancePercent: sv.compliancePercent,
            total: sv.total,
          }, scopeKey === "all" ? raw.compliance_trend : undefined);
        }

        // Compute nonCompliantRows from Block5 (used in response + cache)
        const umbNonCompliantRows = (() => {
          const block5 = uiBlocks.find((b: any) => b.cardKey === "umbrella_noncompliant_table");
          return (block5?.rows || []).map((d: any) => ({
            name: d.name || "",
            os: d.os || "",
            dept: d.department || "—",
            status: d.status || "",
            iv: d.client_version || "—",
            lv: d.latest_for_os || "—",
            b: d.versions_behind ?? "—",
            ls: d.last_seen || "—",
          }));
        })();

        console.log(`[CardsAPI] ✅ SUCCESS: UMBRELLA card (7 blocks)`);
        console.log(`[CardsAPI] ========================================\n`);

        // Build reference-format fields for frontend spec
        const refScopeData: Record<string, any> = {};
        for (const [k, v] of Object.entries(scopeData)) { refScopeData[k] = toRefScopeData(v); }

        // Patch scopeData.all with ground-truth counts from NCR (the table is the source of truth)
        const umbNcrCounts: Record<string, number> = {};
        for (const r of umbNonCompliantRows) { umbNcrCounts[r.status] = (umbNcrCounts[r.status] || 0) + 1; }
        if (refScopeData.all) {
          const umbGtNi = umbNcrCounts["not_installed"] || umbNcrCounts["Not Installed"] || 0;
          refScopeData.all.o = umbNcrCounts["version_outdated"] || umbNcrCounts["Ver. Outdated"] || 0;
          refScopeData.all.ni = umbGtNi;
          refScopeData.all.none = umbGtNi;
          refScopeData.all.notInst = `${umbGtNi} endpoints`;
          refScopeData.all.inactive = umbNcrCounts["inactive"] || 0;
          refScopeData.all.d = umbNcrCounts["decommissioned"] || 0;
          refScopeData.all.nd = umbNcrCounts["no_cmdb_match"] || 0;
          // Read c from compliance block (deriving from NCR can go negative when NCR includes no_cmdb_match agents beyond CMDB total)
          const umbCompBlock = uiBlocks.find((b: any) => b.cardKey?.includes("compliance_summary"));
          const umbBlockC = umbCompBlock?.metrics?.find((m: any) => m.label === "COMPLIANT")?.value;
          refScopeData.all.c = umbBlockC != null ? parseInt(String(umbBlockC).replace(/,/g, ""), 10) || 0 : refScopeData.all.c;
        }

        // Response: UI blocks + lean reference data (no rawData/visualizations/trendDataByScope)
        // Strip Block5 rows from data — full rows are in nonCompliantRows
        const leanUiBlocks = uiBlocks.map((b: any) =>
          b.cardKey?.includes("noncompliant") ? { ...b, rows: [] } : b
        );
        const response: Record<string, any> = {
          status: "success",
          card_name: "umbrella",
          meta: {
            lastSuccessfulSync: raw.last_sync_timestamp || "",
            latestRoamingClientVersions: Object.entries(raw.latest_version_per_os || {}).map(([os, ver]) => ({ os, version: ver })),
          },
          data: leanUiBlocks,
          scopeData: refScopeData,
          trendData: toRefTrendData(trendDataByScope),
          nonCompliantRows: umbNonCompliantRows,
          versionDistribution: raw.version_distribution_table || [],
          pagination: { pageSize: 10, totalCount: umbNonCompliantRows.length },
        };

        // Lean card context: smart per-OS sampling + aggregations for LLM follow-ups
        const { device_rows: _devRows, ...rawWithoutDeviceRows } = raw;
        // Per-OS 2000 rows (not flat 50)
        const umbByOs: Record<string, any[]> = {};
        for (const r of (uiBlocks.find((b: any) => b.cardKey?.includes("noncompliant"))?.rows || [])) {
          const os = r.os || "unknown";
          (umbByOs[os] = umbByOs[os] || []).push(r);
        }
        const umbSampledRows: any[] = [];
        for (const osRows of Object.values(umbByOs)) umbSampledRows.push(...osRows.slice(0, 2000));

        // Pre-aggregated summaries (complete, no truncation needed)
        const umbAggRows = Object.entries(
          umbNonCompliantRows.reduce((acc: any, r: any) => {
            const k = `${r.os}|${r.iv}|${r.status}`;
            acc[k] = (acc[k] || 0) + 1;
            return acc;
          }, {} as Record<string, number>)
        ).map(([k, cnt]) => {
          const [os, ver, status] = k.split("|");
          return { os, version: ver, status, count: cnt };
        }).sort((a: any, b: any) => b.count - a.count);

        const umbDeptAgg = Object.entries(
          umbNonCompliantRows.reduce((acc: any, r: any) => {
            const dept = r.dept || "Unknown";
            const k = `${dept}|${r.status}`;
            acc[k] = (acc[k] || 0) + 1;
            return acc;
          }, {} as Record<string, number>)
        ).map(([k, cnt]) => {
          const [dept, status] = k.split("|");
          return { department: dept, status, count: cnt };
        }).sort((a: any, b: any) => b.count - a.count);

        const contextResponse = {
          card_name: "umbrella",
          meta: response.meta,
          scopeData: response.scopeData,
          trendData: response.trendData,
          data: rawWithoutDeviceRows,
          uiBlocks: uiBlocks.map((b: any) =>
            b.cardKey?.includes("noncompliant") ? { ...b, rows: umbSampledRows } : b
          ),
          aggregations: {
            perOsVersionCompliance: umbAggRows,
            perDepartmentCompliance: umbDeptAgg,
            totalDevices: umbNonCompliantRows.length,
          },
        };

        const cardContextId = saveCardContextAsync(
          effectiveConversationId,
          user_email,
          contextResponse,
          "umbrella",
          "organization-wide",
          timePeriod,
          getPermissionMeta()
        );

        (response as any).cardContextId = cardContextId;
        (response as any).sessionId = sessionId;
        (response as any).conversation_id = effectiveConversationId;

        // Cache the complete response for fast cache-hit path
        cacheClient.set("umbrella", "organization-wide", response).catch(err => {
          console.error(`[CardsAPI] Failed to cache umbrella card: ${err.message}`);
        });

        return c.json(response);
      }

      // ====================================================================
      // 2c) SENTINELONE — Endpoint Security (org-wide, with caching)
      // ====================================================================
      if (lower === "sentinelone") {
        console.log(`[CardsAPI] Step 3/4: Processing SENTINELONE card (org-wide)...`);

        const cacheClient = getCardCacheClient();
        const cacheResult = await cacheClient.get("sentinelone", "organization-wide");

        if (cacheResult.hit) {
          console.log(`[CardsAPI] ✅ CACHE HIT: SENTINELONE card (age: ${cacheResult.age}s)`);
          const cached = cacheResult.data;
          cached.id = uuidv4();
          cached.cached = true;
          cached.cacheAge = cacheResult.age;
          cached.timestamp = new Date().toISOString();
          cached.sessionId = sessionId;
          cached.conversation_id = effectiveConversationId;
          return c.json(cached);
        }

        if (false) { // dead code — kept for reference of old cache response shape
          const cacheResponse = {
            application_name: "organization-wide",
            timePeriod: timePeriod,
            cached: true,
            cacheAge: cacheResult.age,
            timestamp: new Date().toISOString(),
          };

          (cacheResponse as any).sessionId = sessionId;
          (cacheResponse as any).conversation_id = effectiveConversationId;

          return c.json(cacheResponse);
        }

        // Cache miss - fetch fresh data
        const raw = await getSentinelOneMetrics();
        console.log(`[CardsAPI] ✓ SentinelOne metrics retrieved`);

        if ((raw as any).error) {
          console.error(`[CardsAPI] SentinelOne metrics fetch failed: ${(raw as any).error}`);
          return c.json({
            status: "error",
            message: `Failed to fetch SentinelOne metrics: ${(raw as any).error}`,
            card_name: "sentinelone",
            application_name: "organization-wide",
            timestamp: new Date().toISOString(),
          }, 500);
        }

        const uiBlocks = buildSentinelOneCard(raw);

        // Build per-OS scope data and multi-view trend data
        const scopeData = buildSentinelOnePerOsScopeData(raw);
        const trendDataByScope: Record<string, any> = {};
        for (const scopeKey of Object.keys(scopeData)) {
          const sv = scopeData[scopeKey];
          trendDataByScope[scopeKey] = generateSentinelOneTrendDataMultiView({
            compliant: sv.compliant, outdated: sv.outdated,
            notInstalled: sv.notInstalled, inactive: sv.inactive,
            coveragePercent: sv.coveragePercent, compliancePercent: sv.compliancePercent,
            total: sv.total,
          }, scopeKey === "all" ? raw.compliance_history : undefined);
        }

        // Compute nonCompliantRows from Block5 (used in response + cache)
        const s1NonCompliantRows = (() => {
          const block5 = uiBlocks.find((b: any) => b.cardKey === "sentinelone_noncompliant_table");
          return (block5?.rows || []).map((w: any) => ({
            name: w.cmdb_computer_name || "",
            os: w.cmdb_os_type || "",
            status: w.compliance_status || "",
            agentVer: w.s1_agent_version || "—",
            latestVer: w.latest_version_for_os || "—",
            behind: w.versions_behind ?? "—",
            lastSeen: w.s1_last_active_date || "—",
          }));
        })();

        // Cache stores the complete response (set after response is built below)

        console.log(`[CardsAPI] ✅ SUCCESS: SENTINELONE card (5 blocks)`);
        console.log(`[CardsAPI] ========================================\n`);

        // Build reference-format fields for frontend spec
        const refScopeData: Record<string, any> = {};
        for (const [k, v] of Object.entries(scopeData)) { refScopeData[k] = toRefScopeData(v); }

        // Patch scopeData.all with ground-truth counts from NCR (the table is the source of truth)
        const s1NcrCounts: Record<string, number> = {};
        for (const r of s1NonCompliantRows) { s1NcrCounts[r.status] = (s1NcrCounts[r.status] || 0) + 1; }
        if (refScopeData.all) {
          const s1GtNi = s1NcrCounts["not_installed"] || 0;
          refScopeData.all.o = s1NcrCounts["version_outdated"] || 0;
          refScopeData.all.ni = s1GtNi;
          refScopeData.all.none = s1GtNi;
          refScopeData.all.notInst = `${s1GtNi} endpoints`;
          refScopeData.all.inactive = s1NcrCounts["inactive"] || 0;
          refScopeData.all.d = s1NcrCounts["decommissioned"] || 0;
          refScopeData.all.nd = s1NcrCounts["no_cmdb_match"] || 0;
          // Read c from compliance block (not derived — NCR includes no_cmdb_match agents beyond CMDB total)
          const s1CompBlock = uiBlocks.find((b: any) => b.cardKey?.includes("compliance_summary"));
          const s1BlockC = s1CompBlock?.metrics?.find((m: any) => m.label === "Compliant")?.value;
          refScopeData.all.c = s1BlockC != null ? parseInt(String(s1BlockC).replace(/,/g, ""), 10) || 0 : refScopeData.all.c;
        }

        // Response: UI blocks + lean reference data (no rawData/visualizations/trendDataByScope)
        // Strip Block5 rows from data — full rows are in nonCompliantRows
        const leanUiBlocks = uiBlocks.map((b: any) =>
          b.cardKey?.includes("noncompliant") ? { ...b, rows: [] } : b
        );
        const response: Record<string, any> = {
          status: "success",
          card_name: "sentinelone",
          meta: {
            lastSuccessfulSync: raw.sync_health?.last_run_at || "",
            latestGaAgentVersions: (raw.latest_versions || []).map((v: any) => ({
              os: (v.os_type || "unknown").charAt(0).toUpperCase() + (v.os_type || "unknown").slice(1),
              version: v.latest_version || "Unknown",
            })),
            latestGaAgentVersion: (raw.latest_versions || []).map((v: any) => `${v.os_type}: ${v.latest_version}`).join(" | "),
          },
          data: leanUiBlocks,
          scopeData: refScopeData,
          trendData: toRefTrendData(trendDataByScope),
          nonCompliantRows: s1NonCompliantRows,
          pagination: { pageSize: 10, totalCount: s1NonCompliantRows.length },
        };

        // Lean card context: smart per-OS sampling + aggregations for LLM follow-ups
        const { non_compliant_workstations: _ncw, no_cmdb_match_agents: _ncma, ...rawWithoutNCW } = raw;
        // Per-OS 2000 rows (not flat 50)
        const PER_OS_BUDGET = 2000;
        const s1ByOs: Record<string, any[]> = {};
        for (const r of (uiBlocks.find((b: any) => b.cardKey?.includes("noncompliant"))?.rows || [])) {
          const os = r.cmdb_os_type || "unknown";
          (s1ByOs[os] = s1ByOs[os] || []).push(r);
        }
        const s1SampledRows: any[] = [];
        for (const osRows of Object.values(s1ByOs)) s1SampledRows.push(...osRows.slice(0, PER_OS_BUDGET));

        // Pre-aggregated summaries (complete, no truncation needed)
        const s1Agg: Record<string, Record<string, number>> = {};
        for (const r of s1NonCompliantRows) {
          const key = `${r.os}|${r.agentVer}|${r.status}`;
          s1Agg[key] = (s1Agg[key] || 0) as any;
          s1Agg[key] = ((s1Agg[key] as any) || 0) + 1;
        }
        const s1AggRows = Object.entries(
          s1NonCompliantRows.reduce((acc: any, r: any) => {
            const k = `${r.os}|${r.agentVer}|${r.status}`;
            acc[k] = (acc[k] || 0) + 1;
            return acc;
          }, {} as Record<string, number>)
        ).map(([k, cnt]) => {
          const [os, ver, status] = k.split("|");
          return { os, version: ver, status, count: cnt };
        }).sort((a: any, b: any) => b.count - a.count);

        const contextResponse = {
          card_name: "sentinelone",
          meta: response.meta,
          scopeData: response.scopeData,
          trendData: response.trendData,
          data: rawWithoutNCW,
          uiBlocks: uiBlocks.map((b: any) =>
            b.cardKey?.includes("noncompliant") ? { ...b, rows: s1SampledRows } : b
          ),
          aggregations: {
            perOsVersionCompliance: s1AggRows,
            totalDevices: s1NonCompliantRows.length,
          },
        };

        const cardContextId = saveCardContextAsync(
          effectiveConversationId,
          user_email,
          contextResponse,
          "sentinelone",
          "organization-wide",
          timePeriod,
          getPermissionMeta()
        );

        (response as any).cardContextId = cardContextId;
        (response as any).sessionId = sessionId;
        (response as any).conversation_id = effectiveConversationId;

        // Cache the complete response for fast cache-hit path
        cacheClient.set("sentinelone", "organization-wide", response).catch(err => {
          console.error(`[CardsAPI] Failed to cache sentinelone card: ${err.message}`);
        });

        return c.json(response);
      }

      // ====================================================================
      // 3) QUALITY (formerly CODE_QUALITY - supports both names) (with caching)
      // ====================================================================
      if (lower === "quality" || lower === "code_quality") {
        console.log(`[CardsAPI] Step 3/4: Processing QUALITY card for ${safeProjectName}...`);

        // Check cache first
        const cacheClient = getCardCacheClient();
        const cacheResult = await cacheClient.get("quality", safeProjectName);

        if (cacheResult.hit && cacheResult.data) {
          console.log(`[CardsAPI] ✅ CACHE HIT: QUALITY card for ${safeProjectName} (age: ${cacheResult.age}s)`);

          // NOTE: No LLM calls in get_all_metrics - use /v1/insights endpoint instead
          const cachedData = cacheResult.data;

          // Return cached data (uiBlocks might be nested or direct)
          const uiBlocks = cachedData.uiBlocks || cachedData;
          // FIX: Extract raw data for context saving (extractor expects raw data, not UI blocks)
          const rawData = cachedData.rawData || null;

          // CRITICAL FIX: Save card to database even on cache hit (for mode="card" support)
          const cacheResponse = {
            status: "success",
            card_name: "quality",
            data: uiBlocks,
            application_name: safeProjectName,
            timePeriod: timePeriod,
            cached: true,
            cacheAge: cacheResult.age,
            timestamp: new Date().toISOString(),
            // NOTE: top3Insights and suggestedQuestions removed - use /v1/insights endpoint instead
          };

          // Save card context for follow-up questions (fire-and-forget)
          // FIX: Pass raw data for extraction, not UI blocks
          const contextResponse = rawData ? {
            ...cacheResponse,
            data: rawData,  // Raw code quality data for extractor
            uiBlocks: uiBlocks,
          } : cacheResponse;

          const cardContextId = saveCardContextAsync(
            effectiveConversationId,
            user_email,
            contextResponse,
            "quality",
            safeProjectName,
            timePeriod,
            getPermissionMeta()
          );

          (cacheResponse as any).cardContextId = cardContextId;
          (cacheResponse as any).sessionId = sessionId;
          (cacheResponse as any).conversation_id = effectiveConversationId;

          return c.json(cacheResponse);
        }

        // Cache miss - fetch fresh data
        // PERFORMANCE FIX V2: CMDB runs in parallel with getAllQualityDataOptimized
        // getAllQualityDataOptimized has internal parallelism (single connection = less overhead)
        // Phase 1: team + metrics in parallel, Phase 2: vuln + sprint in parallel
        const parallelFetchStart = Date.now();

        const codeQualityClient = getCodeQualityMetricsClient();

        // V2: Simple parallel - CMDB + getAllQualityDataOptimized + per-sprint coverage + snyk + ratings
        // FIX: Fetch perSprintCoverage separately — perSprintRatings.coverage can be null
        // when the coverage metric isn't in the ncloc-based query, but getPerSprintCoverage has it
        const [cmdbRaw, qualityData, snykSprintMetrics, perSprintRatings, perSprintCoverage] = await Promise.all([
          (async () => { const s = Date.now(); const r = await getAppInfo(safeProjectName, toolsMap); console.log(`[PERF] ⏱️ getAppInfo (CMDB): ${Date.now() - s}ms`); return r; })(),
          (async () => { const s = Date.now(); const r = await codeQualityClient.getAllQualityDataOptimized(safeProjectName, 6); console.log(`[PERF] ⏱️ getAllQualityDataOptimized: ${Date.now() - s}ms`); return r; })(),
          (async () => { const s = Date.now(); const r = await codeQualityClient.getSnykSprintMetrics(safeProjectName, 6); console.log(`[PERF] ⏱️ getSnykSprintMetrics: ${Date.now() - s}ms`); return r; })(),
          (async () => { const s = Date.now(); const r = await codeQualityClient.getPerSprintRatings(safeProjectName, 6); console.log(`[PERF] ⏱️ getPerSprintRatings: ${Date.now() - s}ms`); return r; })(),
          (async () => { const s = Date.now(); const r = await codeQualityClient.getPerSprintCoverage(safeProjectName, 6); console.log(`[PERF] ⏱️ getPerSprintCoverage: ${Date.now() - s}ms`); return r; })(),
        ]);

        // Extract combined results
        const raw = qualityData.metrics;
        const sprintMetrics = qualityData.sprintMetrics;

        console.log(`[PERF] ⏱️ Parallel data fetch TOTAL: ${Date.now() - parallelFetchStart}ms`);
        console.log(`[CardsAPI] ✓ Code quality metrics retrieved via DirectDB (OPTIMIZED: 5 parallel calls, coverage fetched separately)`);

        // Production Fix #1: Check for errors in tool results
        if (raw?.error) {
          console.error(`[CardsAPI] Code quality fetch failed for ${safeProjectName}: ${raw.error}`);
          return c.json({
            status: "error",
            message: `Failed to fetch code quality metrics: ${raw.error}`,
            card_name: "quality",
            application_name: safeProjectName,
            timestamp: new Date().toISOString(),
          }, 500);
        }

        const uiBlocks = buildCodeQualityCard(raw, cmdbRaw, safeProjectName, sprintMetrics, perSprintCoverage, snykSprintMetrics, perSprintRatings);

        // Store in cache (no LLM calls - just card data)
        const cacheData = {
          uiBlocks: uiBlocks,
          rawData: raw,  // Store raw data for /v1/insights endpoint
        };
        cacheClient.set("quality", safeProjectName, cacheData).catch(err => {
          console.error(`[CardsAPI] Failed to cache quality card: ${err.message}`);
        });

        console.log(`[CardsAPI] ✅ SUCCESS: QUALITY card for ${safeProjectName}`);
        console.log(`[PERF] ⏱️ TOTAL ENDPOINT TIME: ${Date.now() - endpointStartTime}ms`);
        console.log(`[CardsAPI] ========================================\n`);

        const response = {
          status: "success",
          card_name: "quality",
          data: uiBlocks,
          application_name: safeProjectName,
          timePeriod: timePeriod,
          cached: false,
          timestamp: new Date().toISOString(),
          // NOTE: top3Insights and suggestedQuestions removed - use /v1/insights endpoint instead
        };

        // Fire-and-forget: Save card context for follow-up questions
        // FIX Bug #2: Pass raw data for extraction
        const contextResponse = {
          ...response,
          data: raw,  // Raw code quality data
          uiBlocks: uiBlocks  // No embedded suggestedQuestion
        };

        const cardContextId = saveCardContextAsync(
          effectiveConversationId,
          user_email,
          contextResponse,
          "quality",
          safeProjectName,
          timePeriod,
          getPermissionMeta()
        );

        // Add cardContextId to response for frontend
        (response as any).cardContextId = cardContextId;
        (response as any).sessionId = sessionId;
        (response as any).conversation_id = effectiveConversationId;

        return c.json(response);
      }

      // ====================================================================
      // 4) FUNCTIONAL (formerly FUNCTIONAL_DEFECTS - supports both names) (with caching)
      // ====================================================================
      if (lower === "functional" || lower === "functional_defects") {
        console.log(`[CardsAPI] Step 3/4: Processing FUNCTIONAL card for ${safeProjectName}...`);

        // Check cache first (same pattern as operational card)
        const cacheClient = getCardCacheClient();
        console.log(`[CardsAPI] 🔵 Checking cache for functional:${safeProjectName}...`);
        const cacheResult = await cacheClient.get("functional", safeProjectName);
        console.log(`[CardsAPI] 🔵 Cache result: hit=${cacheResult.hit}, cacheKey=${cacheResult.cacheKey}, hasData=${!!cacheResult.data}, age=${cacheResult.age}s`);

        if (cacheResult.hit && cacheResult.data) {
          console.log(`[CardsAPI] ✅ CACHE HIT: FUNCTIONAL card for ${safeProjectName} (age: ${cacheResult.age}s)`);

          // Return cached data (uiBlocks might be nested or direct)
          // NOTE: top3Insights generation removed - use /v1/insights endpoint instead
          const cachedData = cacheResult.data;
          const uiBlocks = cachedData.uiBlocks || cachedData;

          const cacheResponse = {
            status: "success",
            card_name: "functional",
            data: uiBlocks,
            application_name: safeProjectName,
            timePeriod: timePeriod,
            cached: true,
            cacheAge: cacheResult.age,
            timestamp: new Date().toISOString(),
            // NOTE: top3Insights and suggestedQuestions removed - use /v1/insights endpoint instead
          };

          // Save card context for follow-up questions (fire-and-forget)
          const cardContextId = saveCardContextAsync(
            effectiveConversationId,
            user_email,
            cacheResponse,
            "functional",
            safeProjectName,
            timePeriod,
            getPermissionMeta()
          );

          (cacheResponse as any).cardContextId = cardContextId;
          (cacheResponse as any).sessionId = sessionId;
          (cacheResponse as any).conversation_id = effectiveConversationId;

          return c.json(cacheResponse);
        }

        // Cache miss - fetch fresh data
        console.log(`[CardsAPI] CACHE MISS: Fetching fresh FUNCTIONAL data for ${safeProjectName}...`);
        const [cmdbRaw, raw, stackedData] = await Promise.all([
          getAppInfo(safeProjectName, toolsMap),
          getProductionDefectsDirect(safeProjectName),
          getJiraDefectsClient().getDefectTrendStacked(safeProjectName, 6),
        ]);
        console.log(`[CardsAPI] ✓ Functional defects retrieved`);

        // Production Fix #1: Check for errors in tool results
        if ('error' in raw) {
          console.error(`[CardsAPI] Functional defects fetch failed for ${safeProjectName}: ${raw.error}`);
          return c.json({
            status: "error",
            message: `Failed to fetch functional defects: ${raw.error}`,
            card_name: "functional",
            application_name: safeProjectName,
            timestamp: new Date().toISOString(),
          }, 500);
        }

        const uiBlocks = buildFunctionalDefectsCard(raw, cmdbRaw, safeProjectName, stackedData);

        // NOTE: All LLM calls removed from get_all_metrics for faster response
        // Use /v1/insights endpoint to get top3Insights and suggestedQuestions separately

        // Store in cache (no LLM calls - just card data)
        const cacheData = {
          uiBlocks: uiBlocks,
          rawData: raw,  // Store raw data for /v1/insights endpoint
        };

        // DEBUG: Await cache set to verify it's working
        try {
          const cacheSetResult = await cacheClient.set("functional", safeProjectName, cacheData);
          console.log(`[CardsAPI] 🔵 CACHE SET RESULT for functional:${safeProjectName}: ${cacheSetResult ? 'SUCCESS' : 'FAILED'}`);

          // Immediately verify the cache was stored
          const verifyResult = await cacheClient.get("functional", safeProjectName);
          console.log(`[CardsAPI] 🔵 CACHE VERIFY after SET: hit=${verifyResult.hit}, hasData=${!!verifyResult.data}, hasUiBlocks=${!!verifyResult.data?.uiBlocks}`);
        } catch (cacheErr: any) {
          console.error(`[CardsAPI] ❌ CACHE SET ERROR for functional:${safeProjectName}: ${cacheErr.message}`);
          console.error(`[CardsAPI] ❌ Cache error stack: ${cacheErr.stack}`);
        }

        console.log(`[CardsAPI] ✅ SUCCESS: FUNCTIONAL card for ${safeProjectName}`);
        console.log(`[CardsAPI] ========================================\n`);

        const response = {
          status: "success",
          card_name: "functional",
          data: uiBlocks,
          application_name: safeProjectName,
          timePeriod: timePeriod,
          cached: false,
          timestamp: new Date().toISOString(),
          // NOTE: top3Insights and suggestedQuestions removed - use /v1/insights endpoint instead
        };

        // Fire-and-forget: Save card context for follow-up questions
        const contextResponse = {
          ...response,
          data: raw,  // Raw functional defects data
          uiBlocks: uiBlocks  // No embedded suggestedQuestion
        };

        const cardContextId = saveCardContextAsync(
          effectiveConversationId,
          user_email,
          contextResponse,
          "functional",
          safeProjectName,
          timePeriod,
          getPermissionMeta()
        );

        (response as any).cardContextId = cardContextId;
        (response as any).sessionId = sessionId;
        (response as any).conversation_id = effectiveConversationId;

        return c.json(response);
      }

      // ====================================================================
      // 5) PERFORMANCE (DYNAMIC - with Datadog integration) (with caching)
      // ====================================================================
      if (lower === "performance") {
        console.log(`[CardsAPI] Step 3/4: Processing PERFORMANCE card for ${safeProjectName}...`);
        // Get actual requested days (not converted to months)
        const requestedDays = getDaysFromTimePeriod(timePeriod);
        console.log(`[CardsAPI] Performance card: timePeriod=${timePeriod} -> requestedDays=${requestedDays}`);

        // Check cache first (include days in cache key via time_period param)
        const cacheClient = getCardCacheClient();
        const cacheResult = await cacheClient.get("performance", safeProjectName, undefined, requestedDays);

        if (cacheResult.hit && cacheResult.data) {
          console.log(`[CardsAPI] ✅ CACHE HIT: PERFORMANCE card for ${safeProjectName} (age: ${cacheResult.age}s)`);

          // NOTE: No LLM calls in get_all_metrics - use /v1/insights endpoint instead
          const cachedData = cacheResult.data;

          // Return cached data (uiBlocks might be nested or direct)
          const uiBlocks = cachedData.uiBlocks || cachedData;

          // CRITICAL FIX: Save card to database even on cache hit (for mode="card" support)
          const cacheResponse = {
            status: "success",
            card_name: "performance",
            data: uiBlocks,
            application_name: safeProjectName,
            timePeriod: timePeriod,
            cached: true,
            cacheAge: cacheResult.age,
            timestamp: new Date().toISOString(),
            // NOTE: top3Insights and suggestedQuestions removed - use /v1/insights endpoint instead
          };

          // Save card context for follow-up questions (fire-and-forget)
          const cardContextId = saveCardContextAsync(
            effectiveConversationId,
            user_email,
            cacheResponse,
            "performance",
            safeProjectName,
            timePeriod,
            getPermissionMeta()
          );

          (cacheResponse as any).cardContextId = cardContextId;
          (cacheResponse as any).sessionId = sessionId;
          (cacheResponse as any).conversation_id = effectiveConversationId;

          return c.json(cacheResponse);
        }

        // Cache miss - fetch fresh data
        // Fetch CMDB and performance metrics in parallel
        const [cmdbRaw, performanceData] = await Promise.all([
          getAppInfo(safeProjectName, toolsMap),
          getPerformanceMetrics(safeProjectName, toolsMap, requestedDays),
        ]);

        console.log(`[CardsAPI] ✓ Performance data retrieved`);

        // Build UI blocks with dynamic performance data
        const uiBlocks = buildPerformanceCard(cmdbRaw, safeProjectName, performanceData, requestedDays);

        // NOTE: All LLM calls removed from get_all_metrics for faster response
        // Use /v1/insights endpoint to get top3Insights and suggestedQuestions separately

        // Store in cache (no LLM calls - just card data)
        const cacheData = {
          uiBlocks: uiBlocks,
          rawData: performanceData,  // Store raw data for /v1/insights endpoint
        };
        cacheClient.set("performance", safeProjectName, cacheData, undefined, requestedDays).catch(err => {
          console.error(`[CardsAPI] Failed to cache performance card: ${err.message}`);
        });

        console.log(`[CardsAPI] ✅ SUCCESS: PERFORMANCE card for ${safeProjectName}`);
        console.log(`[CardsAPI] ========================================\n`);

        // Fire-and-forget: Save card context for follow-up questions
        // FIX Bug #2: Create separate response with raw data for card context storage
        const contextResponse = {
          status: "success",
          card_name: "performance",
          data: performanceData,  // Pass raw data for extraction, not UI blocks
          uiBlocks: uiBlocks,     // Store UI blocks separately
          application_name: safeProjectName,
          timePeriod: timePeriod,
          cached: false,
          timestamp: new Date().toISOString(),
        };

        const cardContextId = saveCardContextAsync(
          effectiveConversationId,
          user_email,
          contextResponse,
          "performance",
          safeProjectName,
          timePeriod,
          getPermissionMeta()
        );

        // Build response with card context ID for frontend
        const response = {
          status: "success",
          card_name: "performance",
          data: uiBlocks,
          application_name: safeProjectName,
          timePeriod: timePeriod,
          conversation_id: effectiveConversationId,  // ✅ FIXED: Add conversation_id
          cached: false,
          timestamp: new Date().toISOString(),
          cardContextId: cardContextId,  // IMPORTANT: Frontend uses this for follow-up questions
          sessionId: sessionId,           // Session for retrieving all cards
          // NOTE: top3Insights and suggestedQuestions removed - use /v1/insights endpoint instead
        };

        return c.json(response);
      }

      // ====================================================================
      // 6) SPRINT DATA (Direct DB - Sprint Velocity & Jira Metrics) (with caching)
      // ====================================================================
      if (lower === "sprintdata" || lower === "sprint_data" || lower === "sprint") {
        console.log(`[CardsAPI] Step 3/4: Processing SPRINTDATA card for ${safeProjectName}...`);

        // Check cache first
        const cacheClient = getCardCacheClient();
        const cacheResult = await cacheClient.get("sprintdata", safeProjectName);

        if (cacheResult.hit && cacheResult.data) {
          console.log(`[CardsAPI] ✅ CACHE HIT: SPRINTDATA card for ${safeProjectName} (age: ${cacheResult.age}s)`);

          // NOTE: No LLM calls in get_all_metrics - use /v1/insights endpoint instead
          const cachedData = cacheResult.data;

          // Return cached data (uiBlocks might be nested or direct)
          const uiBlocks = cachedData.uiBlocks || cachedData;

          // CRITICAL FIX: Save card to database even on cache hit (for mode="card" support)
          const cacheResponse = {
            status: "success",
            card_name: "sprintdata",
            data: uiBlocks,
            application_name: safeProjectName,
            cached: true,
            cacheAge: cacheResult.age,
            timestamp: new Date().toISOString(),
            // NOTE: top3Insights and suggestedQuestions removed - use /v1/insights endpoint instead
          };

          // Save card context for follow-up questions (fire-and-forget)
          const cardContextId = saveCardContextAsync(
            effectiveConversationId,
            user_email,
            cacheResponse,
            "sprintdata",
            safeProjectName,
            timePeriod,
            getPermissionMeta()
          );

          (cacheResponse as any).cardContextId = cardContextId;
          (cacheResponse as any).sessionId = sessionId;
          (cacheResponse as any).conversation_id = effectiveConversationId;

          return c.json(cacheResponse);
        }

        // Cache miss - fetch fresh data
        // Fetch CMDB, Sprint data, and Team Lead in parallel
        const [cmdbRaw, sprintData, teamLeadName] = await Promise.all([
          getAppInfo(safeProjectName, toolsMap),
          getSprintDataMetrics(safeProjectName),
          getTeamLeadInfo(safeProjectName),
        ]);

        console.log(`[CardsAPI] ✓ Sprint data retrieved`);

        // Check for errors
        if (sprintData.error && !sprintData.teamInfo) {
          console.error(`[CardsAPI] Sprint data fetch failed for ${safeProjectName}: ${sprintData.error}`);
          return c.json({
            status: "error",
            message: `Failed to fetch sprint data: ${sprintData.error}`,
            card_name: "sprintdata",
            application_name: safeProjectName,
            timestamp: new Date().toISOString(),
          }, 500);
        }

        // Build UI blocks with sprint data
        const uiBlocks = buildSprintDataCard(sprintData, cmdbRaw, safeProjectName, teamLeadName);

        // NOTE: All LLM calls removed from get_all_metrics for faster response
        // Use /v1/insights endpoint to get top3Insights and suggestedQuestions separately

        // Store in cache (no LLM calls - just card data)
        const cacheData = {
          uiBlocks: uiBlocks,
          rawData: sprintData,  // Store raw data for /v1/insights endpoint
        };
        cacheClient.set("sprintdata", safeProjectName, cacheData).catch(err => {
          console.error(`[CardsAPI] Failed to cache sprintdata card: ${err.message}`);
        });

        console.log(`[CardsAPI] ✅ SUCCESS: SPRINTDATA card for ${safeProjectName}`);
        console.log(`[CardsAPI] ========================================\n`);

        const response = {
          status: "success",
          card_name: "sprintdata",
          data: uiBlocks,
          application_name: safeProjectName,
          cached: false,
          timestamp: new Date().toISOString(),
          // NOTE: top3Insights and suggestedQuestions removed - use /v1/insights endpoint instead
        };

        // Fire-and-forget: Save card context for follow-up questions
        // FIX Bug #2: Pass raw data for extraction
        const contextResponse = {
          ...response,
          data: sprintData,  // Raw sprint data
          uiBlocks: uiBlocks
        };

        const cardContextId = saveCardContextAsync(
          effectiveConversationId,
          user_email,
          contextResponse,
          "sprintdata",
          safeProjectName,
          timePeriod || 30, // Default to 30 days if not specified
          getPermissionMeta()
        );

        // Add cardContextId to response for frontend
        (response as any).cardContextId = cardContextId;
        (response as any).sessionId = sessionId;
        (response as any).conversation_id = effectiveConversationId;

        return c.json(response);
      }

      // ====================================================================
      // SILVERFORT — Identity Security (org-wide, with caching)
      // ====================================================================
      if (lower === "silverfort") {
        // Check if query is about alerts or auth logs - skip to silverfort_data handler
        const queryLower = (query || "").toLowerCase();
        if (queryLower.includes("alert") || queryLower.includes("auth") || queryLower.includes("login") || queryLower.includes("authentication") || queryLower.includes("mfa") || queryLower.includes("failed")) {
          console.log(`[CardsAPI] Silverfort query contains alerts/auth keywords - skipping to silverfort_data handler`);
          // Don't process silverfort, let it fall through to silverfort_data check below
        } else {
          console.log(`[CardsAPI] Step 3/4: Processing SILVERFORT card (org-wide)...`);

        const cacheClient = getCardCacheClient();
        const cacheResult = await cacheClient.get("silverfort", "organization-wide");

        if (cacheResult.hit) {
          console.log(`[CardsAPI] CACHE HIT: SILVERFORT card (age: ${cacheResult.age}s)`);
          const cached = cacheResult.data;
          cached.id = uuidv4();
          cached.cached = true;
          cached.cacheAge = cacheResult.age;
          cached.timestamp = new Date().toISOString();
          cached.sessionId = sessionId;
          cached.conversation_id = effectiveConversationId;
          return c.json(cached);
        }

        const raw = await getSilverfortMetrics();
        if ((raw as any).error) {
          return c.json({
            status: "error", message: `Silverfort metrics error: ${(raw as any).error}`,
            card_name: "silverfort", application_name: "organization-wide",
          }, 500);
        }

        const uiBlocks = buildSilverfortCard(raw);

        // ── Build scopeData (template-aligned: all, servers, shares, cloud) ──
        const riskScoreMap: Record<string, number> = { low: 25, medium: 50, high: 75, critical: 95, unknown: 0 };
        const sfScopeData = (() => {
          const scopes: Record<string, any> = {};
          const buildSAScope = (rows: typeof raw.service_account_rows, total: number) => {
            const prot = rows.filter(r => r.is_protected).length;
            return {
              totalResourcesCmdb: total,
              monitoredResources: total - rows.filter(r => r.category === "dormant").length,
              protectedResources: prot,
              unprotectedResources: total - prot,
              riskLow: rows.filter(r => r.risk_level === "low").length,
              riskMedium: rows.filter(r => r.risk_level === "medium").length,
              riskHigh: rows.filter(r => r.risk_level === "high").length,
              riskCritical: rows.filter(r => r.risk_level === "critical").length,
              staleResourcesOver72h: rows.filter(r => r.category === "dormant").length,
              coveragePercent: total > 0 ? +((prot / total) * 100).toFixed(1) : 0,
            };
          };
          const emptyScope = { totalResourcesCmdb: 0, monitoredResources: 0, protectedResources: 0, unprotectedResources: 0, riskLow: 0, riskMedium: 0, riskHigh: 0, riskCritical: 0, staleResourcesOver72h: 0, coveragePercent: 0 };

          // "all" scope — SAs + server summary
          const saScope = buildSAScope(raw.service_account_rows, raw.total_service_accounts);
          const srvTotal = raw.total_cmdb_servers || 0;
          const srvMon = raw.servers_monitored || 0;
          scopes.all = {
            totalResourcesCmdb: saScope.totalResourcesCmdb + srvTotal,
            monitoredResources: saScope.monitoredResources + srvMon,
            protectedResources: saScope.protectedResources + srvMon,
            unprotectedResources: saScope.unprotectedResources + (srvTotal - srvMon),
            riskLow: saScope.riskLow + (raw.server_risk_low || 0),
            riskMedium: saScope.riskMedium + (raw.server_risk_medium || 0),
            riskHigh: saScope.riskHigh + (raw.server_risk_high || 0),
            riskCritical: saScope.riskCritical + (raw.server_risk_critical || 0),
            staleResourcesOver72h: saScope.staleResourcesOver72h,
            coveragePercent: (saScope.totalResourcesCmdb + srvTotal) > 0
              ? +(((saScope.protectedResources + srvMon) / (saScope.totalResourcesCmdb + srvTotal)) * 100).toFixed(1) : 0,
          };

          // "servers" scope — from CMDB server compliance data
          const srvRows = raw.server_rows || [];
          const srvMonRows = srvRows.filter(s => s.found);
          scopes.servers = {
            totalResourcesCmdb: srvRows.length,
            monitoredResources: srvMonRows.length,
            protectedResources: srvMonRows.length,
            unprotectedResources: srvRows.length - srvMonRows.length,
            riskLow: srvRows.filter(s => (s.risk_level || "").toLowerCase() === "low").length,
            riskMedium: srvRows.filter(s => (s.risk_level || "").toLowerCase() === "medium").length,
            riskHigh: srvRows.filter(s => (s.risk_level || "").toLowerCase() === "high").length,
            riskCritical: srvRows.filter(s => (s.risk_level || "").toLowerCase() === "critical").length,
            staleResourcesOver72h: 0,
            coveragePercent: srvRows.length > 0 ? +((srvMonRows.length / srvRows.length) * 100).toFixed(1) : 0,
          };

          // "shares" and "cloud" — empty placeholders (no API data yet)
          scopes.shares = { ...emptyScope };
          scopes.cloud = { ...emptyScope };
          return scopes;
        })();

        // ── Build trendData (template-aligned: per-scope nesting) ──
        const sfTrendRaw = generateSilverfortTrendData(raw);
        const sfMonths = sfTrendRaw.coverage.map((d: any) => d.month);
        const sfTrendData: Record<string, any> = {
          coverage: {} as Record<string, any>,
          risk: {} as Record<string, any>,
          stale: {} as Record<string, any>,
        };
        for (const scopeKey of ["all", "servers", "shares", "cloud"]) {
          sfTrendData.coverage[scopeKey] = sfTrendRaw.coverage.map((d: any) => ({
            month: d.month, coveragePct: d.coverage, unprotected: d.unprotected, target95: 95,
          }));
          sfTrendData.risk[scopeKey] = sfTrendRaw.risk;
          sfTrendData.stale[scopeKey] = sfTrendRaw.coverage.map((d: any) => ({
            month: d.month, stale: raw.category_dormant,
          }));
        }

        // ── Build resources (Requirements Section 9.3 — full field set) ──
        const categoryTypeMap: Record<string, string> = {
          machine_to_machine: "Service Account", hybrid: "Hybrid",
          dormant: "Dormant", scanners: "Scanner", unknown: "Unknown",
        };
        const now = Date.now();

        // ── Derive policy_count per SA from capData (count of non-"none" policy matches) ──
        const policyCountMap = new Map<string, number>();
        for (const p of (raw.access_paths || [])) {
          const action = p.policy_action || "none";
          if (action !== "none") {
            policyCountMap.set(p.identity_name, (policyCountMap.get(p.identity_name) || 0) + 1);
          }
        }

        // ── SA Resources with Section 10.1 Protection Status truth table ──
        const sfResources = raw.service_account_rows.map(r => {
          const lastSeenDate = r.last_seen ? new Date(r.last_seen.replace(/(\d{2})\/(\d{2})\/(\d{4})/, "$3-$1-$2")) : null;
          const hoursSince = lastSeenDate && !isNaN(lastSeenDate.getTime())
            ? Math.round((now - lastSeenDate.getTime()) / 3600000) : null;
          const policyCount = policyCountMap.get(r.display_name) || 0;

          // Section 10.1 Protection Status truth table:
          //   Not in Silverfort  — last_seen = null
          //   Service Account    — is_service_account_target = true
          //   Protected          — is_protected = true AND is_service_account_target = false
          //   Monitored          — is_protected = false AND policy_count > 0
          //   Discovered         — is_protected = false AND policy_count = 0
          const isSATarget = true; // All SA rows are service account targets
          let protectionStatus = "Discovered";
          if (!r.last_seen || r.last_seen === "Not seen") protectionStatus = "Not in Silverfort";
          else if (isSATarget) protectionStatus = "Service Account";
          else if (r.is_protected) protectionStatus = "Protected";
          else if (policyCount > 0) protectionStatus = "Monitored";

          return {
            name: r.display_name,
            type: categoryTypeMap[r.category] || r.category,
            risk_level: r.risk_level.charAt(0).toUpperCase() + r.risk_level.slice(1),
            risk_score: riskScoreMap[r.risk_level.toLowerCase()] || 0,
            policy_count: policyCount,
            is_protected: r.is_protected,
            is_service_account_target: isSATarget,
            last_seen: r.last_seen || null,
            h: hoursSince,
            hours_since_seen: hoursSince,
            user: r.upn || r.display_name,
            status: protectionStatus,
            protection_status: protectionStatus,
            inCMDB: true,
            in_cmdb: true,
            reasons: [] as string[],
            authentication_summary: null as any,
            resourceKind: "service_account",
          };
        });

        // ── Server Resources with Section 10.1 truth table ──
        const serverResources = (raw.server_rows || []).map(s => {
          // Servers: if found by getEntityRisk → "Monitored", else → "Not in Silverfort"
          const protectionStatus = s.found ? "Monitored" : "Not in Silverfort";
          return {
            name: s.server_name,
            type: s.server_type || "Server",
            risk_level: s.risk_level ? s.risk_level.charAt(0).toUpperCase() + s.risk_level.slice(1) : "Unknown",
            risk_score: riskScoreMap[(s.risk_level || "unknown").toLowerCase()] || 0,
            policy_count: 0,
            is_protected: s.found,
            is_service_account_target: false,
            last_seen: null as string | null,
            h: null as number | null,
            hours_since_seen: null as number | null,
            user: s.server_name,
            status: protectionStatus,
            protection_status: protectionStatus,
            inCMDB: true,
            in_cmdb: true,
            reasons: s.risk_reasons || [],
            authentication_summary: null as any,
            resourceKind: "server",
            ip: s.ip,
            location: s.location,
            os: s.os,
          };
        });
        const allResources = [...sfResources, ...serverResources];

        // ── Build CAP data (Critical Asset Protection — identity→asset paths) ──
        const capData = (raw.access_paths || []).map((p: any) => ({
          identity: p.identity_name,
          itype: p.identity_type,
          asset: p.asset_name,
          atype: p.asset_type,
          policy: p.policy_action,
          risk: p.risk_level.charAt(0).toUpperCase() + p.risk_level.slice(1),
          incidents: p.incident_count,
          effBlast: p.eff_blast,
          obsBlast: p.obs_blast,
          observed: p.observed,
          status: p.status,
        }));

        // ── Build BLAST data (unique identities, sorted by effBlast desc) ──
        const blastMap = new Map<string, any>();
        for (const p of capData) {
          const existing = blastMap.get(p.identity);
          if (!existing || p.effBlast > existing.effBlast) {
            blastMap.set(p.identity, {
              id: p.identity,
              effBlast: p.effBlast,
              obsBlast: p.obsBlast,
              policy: (p.policy === "mfa" || p.policy === "block") ? "protected" : p.policy,
              risk: p.risk,
              observed: p.observed,
            });
          }
        }
        const blastData = [...blastMap.values()].sort((a, b) => b.effBlast - a.effBlast);

        // ── Requirements Section 5.2/5.3: Compute kpi, footprint, risk_distribution, status_matrix ──
        const covPct = sfScopeData.all?.coveragePercent || 0;
        const sfKpi = {
          coverage_pct: covPct,
          coverage_status: covPct >= 95 ? "ok" : covPct >= 88 ? "warn" : "crit",
          unprotected_count: allResources.filter(r => r.protection_status === "Not in Silverfort").length,
          high_critical_count: allResources.filter(r => ["High", "Critical"].includes(r.risk_level)).length,
        };
        const sfFootprint = {
          total: allResources.length,
          monitored: allResources.filter(r => r.protection_status !== "Not in Silverfort").length,
          with_policy: allResources.filter(r => r.is_protected || r.policy_count > 0).length,
          no_policy: allResources.filter(r => !r.is_protected && r.policy_count === 0).length,
        };
        const sfRiskDistribution = {
          low: allResources.filter(r => r.risk_level === "Low").length,
          medium: allResources.filter(r => r.risk_level === "Medium").length,
          high: allResources.filter(r => r.risk_level === "High").length,
          critical: allResources.filter(r => r.risk_level === "Critical").length,
        };
        const sfStatusMatrix = {
          protected: allResources.filter(r => r.protection_status === "Protected").length,
          visible: allResources.filter(r => ["Discovered", "Monitored", "Service Account"].includes(r.protection_status)).length,
          high_critical: sfKpi.high_critical_count,
          unprotected: sfKpi.unprotected_count,
          inactive: allResources.filter(r => r.hours_since_seen != null && r.hours_since_seen > 72).length,
          not_in_cmdb: allResources.filter(r => !r.in_cmdb).length,
        };

        const sfResponse: Record<string, any> = {
          status: "success",
          id: uuidv4(),
          card_name: "silverfort",
          cardName: "silverfort",
          query_text: query || "silverfort dashboard",
          response_text: `Silverfort identity security analysis. Protection Coverage: ${raw.protection_pct}%, Service Accounts: ${raw.total_service_accounts}, Protected: ${raw.protected_count}. CMDB Servers: ${raw.total_cmdb_servers}, Monitored: ${raw.servers_monitored}. Access Paths: ${capData.length} (${capData.filter((p: any) => p.status === "protected").length} protected).`,
          meta: {
            lastApiSync: raw.last_sync_at || "Unknown",
            title: "Silverfort — Lateral Movement Risk Dashboard",
            subtitle: "Critical Asset Protection \u00b7 Access Path Analysis \u00b7 Blast Radius \u00b7 MFA & Block Coverage",
          },
          months: sfMonths,
          data: uiBlocks,
          kpi: sfKpi,
          footprint: sfFootprint,
          risk_distribution: sfRiskDistribution,
          status_matrix: sfStatusMatrix,
          scopeData: sfScopeData,
          trendData: sfTrendData,
          resources: allResources,
          capData,
          blastData,
          pagination: { pageSize: 10, page: 1, total: allResources.length },
          application_name: "organization-wide",
          timePeriod: timePeriod || "30",
          timestamp: new Date().toISOString(),
          sessionId,
          conversation_id: effectiveConversationId,
        };

        console.log(`[CardsAPI] SUCCESS: SILVERFORT card (${uiBlocks.length} blocks, ${raw.total_service_accounts} SAs, ${raw.total_cmdb_servers} servers, ${capData.length} access paths)`);

        cacheClient.set("silverfort", "organization-wide", sfResponse).catch(err => {
          console.error(`[CardsAPI] Failed to cache silverfort card: ${err.message}`);
        });

        return c.json(sfResponse);
        }
      }

      // ====================================================================
      // DYNATRACE — Logs and Metrics (org-wide)
      // ====================================================================
      if (lower === "dynatrace") {
        console.log(`[CardsAPI] Step 3/4: Processing DYNATRACE card (org-wide)...`);

        // Extract parameters from query
        const queryLower = (query || "").toLowerCase();
        const isLogsQuery = queryLower.includes("log") || queryLower.includes("error");

        // Determine which tool to call
        const toolName = isLogsQuery ? "demo_dynatrace_query_dynatrace_logs" : "demo_dynatrace_query_dynatrace_metrics";
        const tool = toolsMap[toolName];

        if (!tool) {
          return c.json({
            status: "error",
            message: `Dynatrace tool not available: ${toolName}`,
            card_name: "dynatrace",
          }, 500);
        }

        // Extract parameters from query
        const logLevel = queryLower.includes("error") ? "ERROR" : queryLower.includes("warn") ? "WARN" : queryLower.includes("info") ? "INFO" : undefined;
        const metricName = queryLower.includes("cpu") ? "cpu_usage" : queryLower.includes("memory") ? "memory_usage" : undefined;

        // Call MCP tool
        const params = isLogsQuery
          ? { log_level: logLevel, limit: 100 }
          : { metric_name: metricName, limit: 100 };

        const result = await executeMCPToolWithTimeout(
          toolName,
          tool.execute({ context: { input_data: params } })
        );

        console.log(`[CardsAPI] SUCCESS: DYNATRACE card (${isLogsQuery ? 'logs' : 'metrics'})`);

        // Extract the table data from MCP response
        const mcpData = result?.structuredContent?.data || result?.data || result;
        const projectsData = mcpData?.projectsData || {};
        const rows = projectsData.rows || [];
        const headers = projectsData.headers || [];
        
        // Build UI blocks for visualization
        const uiBlocks = [];
        
        if (isLogsQuery) {
          // Group logs by service_name
          const logsByService: Record<string, any[]> = {};
          rows.forEach((row: any) => {
            const service = row.service_name || 'Unknown';
            if (!logsByService[service]) logsByService[service] = [];
            logsByService[service].push(row);
          });
          
          // Create summary card
          uiBlocks.push({
            id: `dynatrace-summary-${Date.now()}`,
            type: 'data',
            category: 1,
            cardKey: 'dynatrace_logs_summary',
            title: 'Dynatrace Logs Summary',
            contentType: 'multi-field-two-column',
            fields: [
              { label: 'Total Logs', value: rows.length.toString() },
              { label: 'Services', value: Object.keys(logsByService).length.toString() },
              { label: 'Log Level', value: logLevel || 'All' },
              { label: 'Environment', value: 'All' }
            ]
          });
          
          // Create chart for logs by service
          const serviceNames = Object.keys(logsByService);
          const serviceCounts = serviceNames.map(s => logsByService[s].length);
          
          uiBlocks.push({
            id: `dynatrace-chart-${Date.now()}`,
            type: 'chart',
            category: 2,
            cardKey: 'dynatrace_logs_by_service',
            title: 'Logs by Service',
            contentType: 'chart',
            graphType: 'bar',
            data: {
              series: serviceNames.map((name, i) => ({
                name,
                value: serviceCounts[i],
                color: '#3b82f6'
              }))
            }
          });
        } else {
          // Metrics query
          const metricsByService: Record<string, any[]> = {};
          rows.forEach((row: any) => {
            const service = row.service_name || 'Unknown';
            if (!metricsByService[service]) metricsByService[service] = [];
            metricsByService[service].push(row);
          });
          
          // Create summary card
          uiBlocks.push({
            id: `dynatrace-metrics-summary-${Date.now()}`,
            type: 'data',
            category: 1,
            cardKey: 'dynatrace_metrics_summary',
            title: 'Dynatrace Metrics Summary',
            contentType: 'multi-field-two-column',
            fields: [
              { label: 'Total Metrics', value: rows.length.toString() },
              { label: 'Services', value: Object.keys(metricsByService).length.toString() },
              { label: 'Metric Type', value: metricName || 'All' },
              { label: 'Environment', value: 'All' }
            ]
          });
          
          // Create chart for metrics by service
          const serviceNames = Object.keys(metricsByService);
          const avgValues = serviceNames.map(s => {
            const metrics = metricsByService[s];
            const sum = metrics.reduce((acc: number, m: any) => acc + parseFloat(m.value || 0), 0);
            return (sum / metrics.length).toFixed(2);
          });
          
          uiBlocks.push({
            id: `dynatrace-metrics-chart-${Date.now()}`,
            type: 'chart',
            category: 2,
            cardKey: 'dynatrace_metrics_by_service',
            title: `${metricName || 'Metrics'} by Service`,
            contentType: 'chart',
            graphType: 'bar',
            data: {
              series: serviceNames.map((name, i) => ({
                name,
                value: parseFloat(avgValues[i]),
                color: '#f59e0b'
              }))
            }
          });
        }
        
        // Return in format expected by frontend
        const response = {
          status: "success",
          card_name: "operational",  // Use operational so frontend can render charts
          data: uiBlocks,
          rawData: {
            projectsData: projectsData,
            chartData: projectsData.format === "table" ? {
              headers: projectsData.headers,
              rows: projectsData.rows
            } : null
          },
          application_name: "organization-wide",
          timePeriod: timePeriod || "30",
          timestamp: new Date().toISOString(),
          sessionId,
          conversation_id: effectiveConversationId,
        };

        return c.json(response);
      }

      // ====================================================================
      // DATADOG — Logs and APM (org-wide)
      // ====================================================================
      if (lower === "datadog") {
        console.log(`[CardsAPI] Step 3/4: Processing DATADOG card (org-wide)...`);

        const toolName = "demo_datadog_query_datadog_data";
        const tool = toolsMap[toolName];

        if (!tool) {
          return c.json({
            status: "error",
            message: `DataDog tool not available: ${toolName}`,
            card_name: "datadog",
          }, 500);
        }

        // Extract parameters from query
        const queryLower = (query || "").toLowerCase();
        const logLevel = queryLower.includes("error") || queryLower.includes("fatal") ? "ERROR" : 
                        queryLower.includes("warn") ? "WARN" : 
                        queryLower.includes("info") ? "INFO" : undefined;
        const environment = queryLower.includes("production") ? "production" : 
                           queryLower.includes("staging") ? "staging" : undefined;

        // Call MCP tool
        const params = { log_level: logLevel, environment, limit: 100 };
        const result = await executeMCPToolWithTimeout(
          toolName,
          tool.execute({ context: { input_data: params } })
        );

        console.log(`[CardsAPI] SUCCESS: DATADOG card`);

        // Extract table data
        const mcpData = result?.structuredContent?.data || result?.data || result;
        const projectsData = mcpData?.projectsData || {};
        const rows = projectsData.rows || [];
        
        // Build UI blocks
        const uiBlocks = [];
        
        // Group logs by service_name
        const logsByService: Record<string, any[]> = {};
        rows.forEach((row: any) => {
          const service = row.service_name || 'Unknown';
          if (!logsByService[service]) logsByService[service] = [];
          logsByService[service].push(row);
        });
        
        // Summary card
        uiBlocks.push({
          id: `datadog-summary-${Date.now()}`,
          type: 'data',
          category: 1,
          cardKey: 'datadog_logs_summary',
          title: 'DataDog Logs Summary',
          contentType: 'multi-field-two-column',
          fields: [
            { label: 'Total Logs', value: rows.length.toString() },
            { label: 'Services', value: Object.keys(logsByService).length.toString() },
            { label: 'Log Level', value: logLevel || 'All' },
            { label: 'Environment', value: environment || 'All' }
          ]
        });
        
        // Chart for logs by service
        const serviceNames = Object.keys(logsByService);
        const serviceCounts = serviceNames.map(s => logsByService[s].length);
        
        uiBlocks.push({
          id: `datadog-chart-${Date.now()}`,
          type: 'chart',
          category: 2,
          cardKey: 'datadog_logs_by_service',
          title: 'Logs by Service',
          contentType: 'chart',
          graphType: 'bar',
          data: {
            series: serviceNames.map((name, i) => ({
              name,
              value: serviceCounts[i],
              color: '#632ca6'
            }))
          }
        });
        
        const response = {
          status: "success",
          card_name: "operational",
          data: uiBlocks,
          rawData: {
            projectsData: projectsData,
            chartData: projectsData.format === "table" ? {
              headers: projectsData.headers,
              rows: projectsData.rows
            } : null
          },
          application_name: "organization-wide",
          timePeriod: timePeriod || "30",
          timestamp: new Date().toISOString(),
          sessionId,
          conversation_id: effectiveConversationId,
        };

        return c.json(response);
      }

      // ====================================================================
      // SILVERFORT_DATA — Alerts and Auth Logs (org-wide)
      // Also catches silverfort queries with alert/auth keywords
      // ====================================================================
      if (lower === "silverfort_data" || (lower === "silverfort" && (query || "").toLowerCase().match(/alert|auth|login|authentication|mfa|failed/))) {
        console.log(`[CardsAPI] Step 3/4: Processing SILVERFORT_DATA card (org-wide)...`);

        const toolName = "demo_silverfort_data_query_silverfort_data";
        const tool = toolsMap[toolName];

        if (!tool) {
          return c.json({
            status: "error",
            message: `Silverfort data tool not available: ${toolName}`,
            card_name: "silverfort_data",
          }, 500);
        }

        // Determine table type and filters from query
        const queryLower = (query || "").toLowerCase();
        const isAlertsQuery = queryLower.includes("alert");
        const isAuthQuery = queryLower.includes("auth") || queryLower.includes("login") || queryLower.includes("authentication");
        
        const tableType = isAlertsQuery ? "alerts" : (isAuthQuery ? "auth_logs" : "alerts");
        
        // Extract filters
        const severity = queryLower.includes("high") ? "HIGH" : queryLower.includes("medium") ? "MEDIUM" : queryLower.includes("low") ? "LOW" : undefined;
        const status = queryLower.includes("open") ? "Open" : queryLower.includes("acknowledged") ? "Acknowledged" : queryLower.includes("resolved") ? "Resolved" : undefined;
        const authStatus = queryLower.includes("failed") ? "Failed" : queryLower.includes("success") ? "Success" : undefined;
        const mfaUsed = queryLower.includes("mfa") || queryLower.includes("multi-factor") ? true : undefined;

        // Call MCP tool
        const params = {
          table_type: tableType,
          severity,
          status,
          auth_status: authStatus,
          mfa_used: mfaUsed,
          limit: 100
        };

        const result = await executeMCPToolWithTimeout(
          toolName,
          tool.execute({ context: { input_data: params } })
        );

        console.log(`[CardsAPI] SUCCESS: SILVERFORT_DATA card (${tableType})`);

        // Extract table data
        const mcpData = result?.structuredContent?.data || result?.data || result;
        const projectsData = mcpData?.projectsData || {};
        const rows = projectsData.rows || [];
        
        // Build UI blocks with dynamic charts
        const uiBlocks = [];
        
        if (tableType === 'alerts') {
          // Group by severity
          const bySeverity: Record<string, any[]> = {};
          rows.forEach((row: any) => {
            const sev = row.severity || 'Unknown';
            if (!bySeverity[sev]) bySeverity[sev] = [];
            bySeverity[sev].push(row);
          });
          
          // Summary card
          uiBlocks.push({
            id: `silverfort-alerts-summary-${Date.now()}`,
            type: 'data',
            category: 1,
            cardKey: 'silverfort_alerts_summary',
            title: 'Silverfort Alerts Summary',
            contentType: 'multi-field-two-column',
            fields: [
              { label: 'Total Alerts', value: rows.length.toString() },
              { label: 'High Severity', value: (bySeverity['HIGH'] || []).length.toString() },
              { label: 'Medium Severity', value: (bySeverity['MEDIUM'] || []).length.toString() },
              { label: 'Low Severity', value: (bySeverity['LOW'] || []).length.toString() }
            ]
          });
          
          // Chart by severity
          const severities = Object.keys(bySeverity);
          uiBlocks.push({
            id: `silverfort-alerts-chart-${Date.now()}`,
            type: 'chart',
            category: 2,
            cardKey: 'silverfort_alerts_by_severity',
            title: 'Alerts by Severity',
            contentType: 'chart',
            graphType: 'bar',
            data: {
              series: severities.map(sev => ({
                name: sev,
                value: bySeverity[sev].length,
                color: sev === 'HIGH' ? '#ef4444' : sev === 'MEDIUM' ? '#f59e0b' : '#10b981'
              }))
            }
          });
        } else {
          // Auth logs - group by status
          const byStatus: Record<string, any[]> = {};
          rows.forEach((row: any) => {
            const stat = row.auth_status || 'Unknown';
            if (!byStatus[stat]) byStatus[stat] = [];
            byStatus[stat].push(row);
          });
          
          // Summary card
          const withMFA = rows.filter((r: any) => r.mfa_used).length;
          const avgRisk = rows.length > 0 ? (rows.reduce((sum: number, r: any) => sum + (r.risk_score || 0), 0) / rows.length).toFixed(1) : '0';
          
          uiBlocks.push({
            id: `silverfort-auth-summary-${Date.now()}`,
            type: 'data',
            category: 1,
            cardKey: 'silverfort_auth_summary',
            title: 'Silverfort Auth Logs Summary',
            contentType: 'multi-field-two-column',
            fields: [
              { label: 'Total Attempts', value: rows.length.toString() },
              { label: 'Failed', value: (byStatus['Failed'] || []).length.toString() },
              { label: 'With MFA', value: withMFA.toString() },
              { label: 'Avg Risk Score', value: avgRisk }
            ]
          });
          
          // Chart by status
          const statuses = Object.keys(byStatus);
          uiBlocks.push({
            id: `silverfort-auth-chart-${Date.now()}`,
            type: 'chart',
            category: 2,
            cardKey: 'silverfort_auth_by_status',
            title: 'Auth Attempts by Status',
            contentType: 'chart',
            graphType: 'bar',
            data: {
              series: statuses.map(stat => ({
                name: stat,
                value: byStatus[stat].length,
                color: stat === 'Failed' ? '#ef4444' : '#10b981'
              }))
            }
          });
        }
        
        const response = {
          status: "success",
          card_name: "operational",
          data: uiBlocks,
          rawData: {
            projectsData: projectsData,
            chartData: projectsData.format === "table" ? {
              headers: projectsData.headers,
              rows: projectsData.rows
            } : null
          },
          application_name: "organization-wide",
          timePeriod: timePeriod || "30",
          timestamp: new Date().toISOString(),
          sessionId,
          conversation_id: effectiveConversationId,
        };

        return c.json(response);
      }

      // ====================================================================
      // ITAM_DATA — Assets and Configuration Items (org-wide)
      // ====================================================================
      if (lower === "itam_data") {
        console.log(`[CardsAPI] Step 3/4: Processing ITAM_DATA card (org-wide)...`);

        const toolName = "demo_itam_query_itam_data";
        const tool = toolsMap[toolName];

        if (!tool) {
          return c.json({ status: "error", message: `ITAM tool not available: ${toolName}`, card_name: "itam_data" }, 500);
        }

        const queryLower = (query || "").toLowerCase();
        const tableType = queryLower.includes("ci") || queryLower.includes("configuration") ? "ci" : "assets";
        const assetType = queryLower.includes("laptop") ? "Laptop" : queryLower.includes("switch") ? "Switch" : undefined;
        const status = queryLower.includes("retired") ? "Retired" : queryLower.includes("active") ? "Active" : undefined;
        const environment = queryLower.includes("prod") ? "Prod" : queryLower.includes("dev") ? "Dev" : undefined;

        const result = await executeMCPToolWithTimeout(toolName, tool.execute({ context: { input_data: { table_type: tableType, asset_type: assetType, status, environment, limit: 100 } } }));
        
        const mcpData = result?.structuredContent?.data || result?.data || result;
        const rows = mcpData?.projectsData?.rows || [];
        const uiBlocks = [];
        
        if (tableType === 'assets') {
          const byType: Record<string, any[]> = {};
          rows.forEach((r: any) => { const t = r.asset_type || 'Unknown'; if (!byType[t]) byType[t] = []; byType[t].push(r); });
          uiBlocks.push({ id: `itam-summary-${Date.now()}`, type: 'data', category: 1, cardKey: 'itam_assets_summary', title: 'ITAM Assets Summary', contentType: 'multi-field-two-column', fields: [{ label: 'Total Assets', value: rows.length.toString() }, { label: 'Laptops', value: (byType['Laptop'] || []).length.toString() }, { label: 'Switches', value: (byType['Switch'] || []).length.toString() }, { label: 'Active', value: rows.filter((r: any) => r.status === 'Active').length.toString() }] });
          uiBlocks.push({ id: `itam-chart-${Date.now()}`, type: 'chart', category: 2, cardKey: 'itam_assets_by_type', title: 'Assets by Type', contentType: 'chart', graphType: 'bar', data: { series: Object.keys(byType).map(t => ({ name: t, value: byType[t].length, color: '#3b82f6' })) } });
        } else {
          const byEnv: Record<string, any[]> = {};
          rows.forEach((r: any) => { const e = r.environment || 'Unknown'; if (!byEnv[e]) byEnv[e] = []; byEnv[e].push(r); });
          uiBlocks.push({ id: `itam-ci-summary-${Date.now()}`, type: 'data', category: 1, cardKey: 'itam_ci_summary', title: 'Configuration Items Summary', contentType: 'multi-field-two-column', fields: [{ label: 'Total CIs', value: rows.length.toString() }, { label: 'Production', value: (byEnv['Prod'] || []).length.toString() }, { label: 'Development', value: (byEnv['Dev'] || []).length.toString() }, { label: 'Active', value: rows.filter((r: any) => r.status === 'Active').length.toString() }] });
          uiBlocks.push({ id: `itam-ci-chart-${Date.now()}`, type: 'chart', category: 2, cardKey: 'itam_ci_by_env', title: 'CIs by Environment', contentType: 'chart', graphType: 'bar', data: { series: Object.keys(byEnv).map(e => ({ name: e, value: byEnv[e].length, color: '#10b981' })) } });
        }
        
        return c.json({ status: "success", card_name: "operational", data: uiBlocks, rawData: { projectsData: mcpData?.projectsData }, application_name: "organization-wide", timePeriod: timePeriod || "30", timestamp: new Date().toISOString(), sessionId, conversation_id: effectiveConversationId });
      }

      // ====================================================================
      // JIRA_TICKETS — Jira Tickets (org-wide)
      // ====================================================================
      if (lower === "jira_tickets") {
        console.log(`[CardsAPI] Step 3/4: Processing JIRA_TICKETS card (org-wide)...`);

        const toolName = "demo_jira_tickets_query_jira_tickets";
        const tool = toolsMap[toolName];

        if (!tool) {
          return c.json({ status: "error", message: `Jira Tickets tool not available: ${toolName}`, card_name: "jira_tickets" }, 500);
        }

        const queryLower = (query || "").toLowerCase();
        const status = queryLower.includes("open") ? "Open" : queryLower.includes("closed") ? "Closed" : queryLower.includes("done") ? "Done" : undefined;
        const priority = queryLower.includes("high") ? "High" : queryLower.includes("highest") ? "Highest" : undefined;

        const result = await executeMCPToolWithTimeout(toolName, tool.execute({ context: { input_data: { status, priority, limit: 100 } } }));
        
        const mcpData = result?.structuredContent?.data || result?.data || result;
        const rows = mcpData?.projectsData?.rows || [];
        const uiBlocks = [];
        
        const byStatus: Record<string, any[]> = {};
        rows.forEach((r: any) => { const s = r.status || 'Unknown'; if (!byStatus[s]) byStatus[s] = []; byStatus[s].push(r); });
        
        uiBlocks.push({ id: `jira-summary-${Date.now()}`, type: 'data', category: 1, cardKey: 'jira_tickets_summary', title: 'Jira Tickets Summary', contentType: 'multi-field-two-column', fields: [{ label: 'Total Tickets', value: rows.length.toString() }, { label: 'Open', value: (byStatus['Open'] || []).length.toString() }, { label: 'In Progress', value: (byStatus['In Progress'] || []).length.toString() }, { label: 'Done', value: (byStatus['Done'] || []).length.toString() }] });
        uiBlocks.push({ id: `jira-chart-${Date.now()}`, type: 'chart', category: 2, cardKey: 'jira_tickets_by_status', title: 'Tickets by Status', contentType: 'chart', graphType: 'bar', data: { series: Object.keys(byStatus).map(s => ({ name: s, value: byStatus[s].length, color: s === 'Done' ? '#10b981' : s === 'Open' ? '#ef4444' : '#f59e0b' })) } });
        
        return c.json({ status: "success", card_name: "operational", data: uiBlocks, rawData: { projectsData: mcpData?.projectsData }, application_name: "organization-wide", timePeriod: timePeriod || "30", timestamp: new Date().toISOString(), sessionId, conversation_id: effectiveConversationId });
      }

      // ====================================================================
      // 7) VULNERABILITY (Platform Vulnerability Dashboard) (with caching)
      // ====================================================================
      if (lower === "vulnerability" || lower === "vulnerabilities" || lower === "vuln") {
        // Debug: Log raw request values
        console.log(`[CardsAPI] VULNERABILITY - Raw request values:
          - projectName (raw): "${projectName}"
          - vulnerabilityType (raw): "${vulnerabilityType}"
          - hostedAt (raw): "${hostedAt}"
          - severity (raw): "${severity}"
          - aging (raw): "${aging}"
          - safeProjectName: "${safeProjectName}"`);

        // Get vulnerability type filter (defaults to "all" if not provided)
        // Also handle 'string' which Swagger sends as a placeholder when user doesn't fill the field
        const safeVulnerabilityType = vulnerabilityType &&
          vulnerabilityType !== 'undefined' &&
          vulnerabilityType !== 'null' &&
          vulnerabilityType !== 'NA' &&
          vulnerabilityType !== 'string'  // Swagger placeholder fix
          ? vulnerabilityType
          : "all";

        // Get hosted_at filter (defaults to "all" if not provided)
        // Values: "OnPrem", "Oracle", "Invia", "Cloud", "AWS", "all" — NOTE: Hadoop and Appliance are now platform types
        const safeHostedAt = hostedAt &&
          hostedAt !== 'undefined' &&
          hostedAt !== 'null' &&
          hostedAt !== 'NA' &&
          hostedAt !== 'string'  // Swagger placeholder fix
          ? hostedAt
          : "all";

        // Get severity filter (defaults to "all" if not provided)
        // Values: "Critical", "High", "Medium", "Low", "all"
        const safeSeverity = severity &&
          severity !== 'undefined' &&
          severity !== 'null' &&
          severity !== 'NA' &&
          severity !== 'string'  // Swagger placeholder fix
          ? severity
          : "all";

        // Get aging filter (defaults to "all" if not provided)
        // Values: "0-60 Days", "60-90 Days", "90+ Days", "all"
        const safeAging = aging &&
          aging !== 'undefined' &&
          aging !== 'null' &&
          aging !== 'NA' &&
          aging !== 'string'  // Swagger placeholder fix
          ? aging
          : "all";

        const vulnCardStartTime = Date.now();
        console.log(`\n${'='.repeat(80)}`);
        console.log(`[CardsAPI] VULNERABILITY CARD REQUEST`);
        console.log(`[CardsAPI]   platform: "${safeProjectName}", vulnType: "${safeVulnerabilityType}", hostedAt: "${safeHostedAt}", severity: "${safeSeverity}", aging: "${safeAging}"`);
        console.log(`${'='.repeat(80)}`);

        // Display values: transform backend values to match frontend dropdown labels
        // Platform: "all" → "All Platforms" to match dropdown item
        const displayPlatform = safeProjectName.toLowerCase() === 'all' ? 'All Platforms' : safeProjectName;

        // Aging values need " Days" suffix to match frontend dropdown items (e.g., "0-60" → "0-60 Days")
        const displayAging = safeAging === 'all' ? 'all'
          : safeAging.split(',').map(v => {
              const trimmed = v.trim();
              return /Days$/i.test(trimmed) ? trimmed : `${trimmed} Days`;
            }).join(', ');

        const cacheClient = getCardCacheClient();

        // Create cache key that includes platform, vulnerability type, hosted_at, severity, and aging
        const cacheKey = `${safeProjectName}_${safeVulnerabilityType}_${safeHostedAt}_${safeSeverity}_${safeAging}`;

        // Check cache for vulnerability card data (with combined key)
        const cacheResult = await cacheClient.get("vulnerability", cacheKey);

        // Check cache for platforms dropdown (separate cache entry)
        const platformsCacheResult = await cacheClient.get("vulnerability_platforms", "dropdown");

        // Check cache for vulnerability types dropdown (separate cache entry)
        const vulnTypesCacheResult = await cacheClient.get("vulnerability_types", "dropdown");

        // Check cache for hosting locations dropdown (separate cache entry)
        const hostingLocationsCacheResult = await cacheClient.get("vulnerability_hosting_locations", "dropdown");

        // Check cache for severities dropdown (separate cache entry)
        const severitiesCacheResult = await cacheClient.get("vulnerability_severities", "dropdown");

        // Check cache for aging buckets dropdown (separate cache entry)
        const agingCacheResult = await cacheClient.get("vulnerability_aging", "dropdown");

        if (cacheResult.hit && cacheResult.data && platformsCacheResult.hit && platformsCacheResult.data && vulnTypesCacheResult.hit && vulnTypesCacheResult.data && hostingLocationsCacheResult.hit && hostingLocationsCacheResult.data && severitiesCacheResult.hit && severitiesCacheResult.data && agingCacheResult.hit && agingCacheResult.data) {
          console.log(`[CardsAPI] ✅ CACHE HIT: VULNERABILITY card for platform ${safeProjectName}, type ${safeVulnerabilityType}, hostedAt ${safeHostedAt}, severity ${safeSeverity}, aging ${safeAging} (age: ${cacheResult.age}s)`);
          console.log(`[CardsAPI] ✅ CACHE HIT: VULNERABILITY platforms dropdown (age: ${platformsCacheResult.age}s)`);
          console.log(`[CardsAPI] ✅ CACHE HIT: VULNERABILITY types dropdown (age: ${vulnTypesCacheResult.age}s)`);
          console.log(`[CardsAPI] ✅ CACHE HIT: VULNERABILITY hosting locations dropdown (age: ${hostingLocationsCacheResult.age}s)`);
          console.log(`[CardsAPI] ✅ CACHE HIT: VULNERABILITY severities dropdown (age: ${severitiesCacheResult.age}s)`);
          console.log(`[CardsAPI] ✅ CACHE HIT: VULNERABILITY aging dropdown (age: ${agingCacheResult.age}s)`);

          // NOTE: No LLM calls in get_all_metrics - use /v1/insights endpoint instead

          // Build selectedFilters from request params (not cached data) to ensure sync
          const selectedFilters = {
            platform: displayPlatform,
            vulnerabilityType: safeVulnerabilityType,
            hostedAt: safeHostedAt,
            severity: safeSeverity,
            aging: displayAging,
          };

          // Store last-used vulnerability filters (for /v1/insights endpoint sync)
          // Store under both user_email and "latest" — insights endpoint may have different user_email when auth is disabled
          const filtersPayloadCacheHit = { platform: safeProjectName, vulnerabilityType: safeVulnerabilityType, hostedAt: safeHostedAt, severity: safeSeverity, aging: safeAging };
          try {
            await Promise.all([
              cacheClient.set("vulnerability_last_filters", user_email || "unknown", filtersPayloadCacheHit),
              cacheClient.set("vulnerability_last_filters", "latest", filtersPayloadCacheHit),
            ]);
            console.log(`[CardsAPI] ✅ Vulnerability filters stored (cache-hit path): platform=${safeProjectName}, vulnType=${safeVulnerabilityType}, hostedAt=${safeHostedAt}, severity=${safeSeverity}, aging=${safeAging}`);
          } catch (err: any) {
            console.error(`[CardsAPI] Failed to cache vulnerability filters: ${err.message}`);
          }

          // Remove top3Insights from response - use /v1/insights endpoint instead
          const { top3Insights: _ignoredInsightsCache, ...cacheDataWithoutInsightsStandard } = cacheResult.data;

          // Save card context for conversation history (cache-hit path)
          const cachedUiBlocks = cacheResult.data.visualizations || cacheResult.data.data || [];
          const cachedRawData = cacheResult.data.rawData || null;
          const vulnCacheContextResponse = {
            status: "success",
            card_name: "vulnerability",
            data: cachedRawData || cachedUiBlocks,
            uiBlocks: cachedUiBlocks,
            application_name: safeProjectName,
            cached: true,
            timestamp: new Date().toISOString(),
          };
          saveCardContextAsync(
            effectiveConversationId,
            user_email,
            vulnCacheContextResponse,
            "vulnerability",
            safeProjectName,
            0,
            getPermissionMeta()
          );

          return c.json({
            ...cacheDataWithoutInsightsStandard,
            // Override with current request filters to ensure frontend sync
            vulnerabilityType: safeVulnerabilityType,
            hostedAt: safeHostedAt,
            severity: safeSeverity,
            aging: displayAging,
            selectedFilters,  // Explicit filter state for frontend sync
            // NOTE: top3Insights and suggestedQuestions removed - use /v1/insights endpoint instead
            availablePlatforms: platformsCacheResult.data,
            availableVulnerabilityTypes: vulnTypesCacheResult.data,
            availableHostingLocations: hostingLocationsCacheResult.data,
            availableSeverities: severitiesCacheResult.data,
            availableAgingBuckets: agingCacheResult.data,
            conversation_id: effectiveConversationId,  // ✅ FIXED: Add conversation_id
            cached: true,
            cacheAge: cacheResult.age,
            timestamp: new Date().toISOString(),
          });
        }

        // Cache miss - fetch fresh data
        // ================================================================
        // OPTIMIZATION: Start dropdown fetches IN PARALLEL with main DB fetch
        // Total = MAX(db_fetch, dropdown_fetch) instead of SUM(db_fetch + dropdown_fetch)
        // Saves ~2s when dropdowns are not cached
        // ================================================================

        // 1. Build dropdown promises BEFORE starting DB fetch
        const dropdownPromises: Promise<any>[] = [];
        const dropdownKeys: string[] = [];
        if (!platformsCacheResult.hit || !platformsCacheResult.data) {
          dropdownKeys.push('platforms');
          dropdownPromises.push(getVulnerabilityMetricsClient().getAvailablePlatforms());
        }
        if (!vulnTypesCacheResult.hit || !vulnTypesCacheResult.data) {
          dropdownKeys.push('vulnTypes');
          dropdownPromises.push(getVulnerabilityMetricsClient().getAvailableVulnerabilityTypes());
        }
        if (!hostingLocationsCacheResult.hit || !hostingLocationsCacheResult.data) {
          dropdownKeys.push('hostingLocations');
          dropdownPromises.push(getVulnerabilityMetricsClient().getAvailableHostingLocations());
        }
        if (!severitiesCacheResult.hit || !severitiesCacheResult.data) {
          dropdownKeys.push('severities');
          dropdownPromises.push(getVulnerabilityMetricsClient().getAvailableSeverities());
        }
        if (!agingCacheResult.hit || !agingCacheResult.data) {
          dropdownKeys.push('aging');
          dropdownPromises.push(getVulnerabilityMetricsClient().getAvailableAgingBuckets());
        }

        // 2. Fire off dropdown fetch NOW (non-blocking) so it runs alongside DB fetch
        const dropdownFetchPromise = dropdownPromises.length > 0
          ? Promise.all(dropdownPromises)
          : Promise.resolve([]);
        const parallelStartTime = Date.now();
        console.log(`[CardsAPI] Dropdown cache: platforms=${platformsCacheResult.hit ? 'HIT' : 'MISS'}, types=${vulnTypesCacheResult.hit ? 'HIT' : 'MISS'}, locations=${hostingLocationsCacheResult.hit ? 'HIT' : 'MISS'}, severities=${severitiesCacheResult.hit ? 'HIT' : 'MISS'}, aging=${agingCacheResult.hit ? 'HIT' : 'MISS'}`);
        console.log(`[CardsAPI] Starting DB fetch + ${dropdownKeys.length} dropdown fetches IN PARALLEL...`);

        // 3. Start main DB fetch (this is the long-running one)
        let vulnData: VulnerabilityMetricsResult;
        try {
          vulnData = await withTimeoutLegacy(
            getVulnerabilityMetrics(safeProjectName, safeVulnerabilityType, safeHostedAt, safeSeverity, safeAging),
            180000,
            'Vulnerability card metrics fetch'
          );
        } catch (fetchError: any) {
          if (fetchError instanceof TimeoutError) {
            console.error(`[CardsAPI] Vulnerability data fetch TIMED OUT after 180s`);
            return c.json({
              status: "error",
              message: "Vulnerability data fetch timed out after 3 minutes. The database query is taking longer than expected. Please try again or contact support if the issue persists.",
              card_name: "vulnerability",
              platform: safeProjectName,
              vulnerabilityType: safeVulnerabilityType,
              hostedAt: safeHostedAt,
              severity: safeSeverity,
              aging: safeAging,
              timeout: true,
              timestamp: new Date().toISOString(),
            }, 504);
          }
          throw fetchError;
        }

        const dbFetchTime = Date.now() - vulnCardStartTime;
        console.log(`[CardsAPI] DB FETCH completed in ${dbFetchTime}ms | ${vulnData.summary.totalOpen} total vulnerabilities`);

        if (vulnData.error) {
          console.error(`[CardsAPI] Vulnerability metrics fetch failed: ${vulnData.error}`);
          return c.json({
            status: "error",
            message: `Failed to fetch vulnerability metrics: ${vulnData.error}`,
            card_name: "vulnerability",
            platform: safeProjectName,
            vulnerabilityType: safeVulnerabilityType,
            hostedAt: safeHostedAt,
            severity: safeSeverity,
            aging: safeAging,
            timestamp: new Date().toISOString(),
          }, 500);
        }

        const uiBlocks = buildVulnerabilityCard(vulnData, safeProjectName);

        // 4. Await dropdown results (likely already done since DB fetch took longer)
        const dropdownResults = await dropdownFetchPromise;

        // Map dropdown results back to their keys
        const dropdownData: Record<string, any> = {};
        dropdownKeys.forEach((key, index) => {
          dropdownData[key] = dropdownResults[index];
        });

        // Process platforms
        let availablePlatformsWithAll: Array<{ name: string; count: number }>;
        if (platformsCacheResult.hit && platformsCacheResult.data) {
          console.log(`[CardsAPI] ✅ CACHE HIT: Using cached platforms dropdown`);
          availablePlatformsWithAll = platformsCacheResult.data;
        } else {
          const availablePlatforms = dropdownData['platforms'];
          const allPlatformsTotal = availablePlatforms.reduce((sum: number, p: any) => sum + p.count, 0);
          availablePlatformsWithAll = [
            { name: "All Platforms", count: allPlatformsTotal },
            ...availablePlatforms
          ];
          // Cache asynchronously (don't await)
          cacheClient.set("vulnerability_platforms", "dropdown", availablePlatformsWithAll).catch(err => {
            console.error(`[CardsAPI] Failed to cache platforms dropdown: ${err.message}`);
          });
          console.log(`[CardsAPI] ✓ Platforms dropdown fetched & cached (${availablePlatforms.length} platforms)`);
        }

        // Process vulnerability types
        let availableVulnTypesWithAll: Array<{ name: string; count: number }>;
        if (vulnTypesCacheResult.hit && vulnTypesCacheResult.data) {
          console.log(`[CardsAPI] ✅ CACHE HIT: Using cached vulnerability types dropdown`);
          availableVulnTypesWithAll = vulnTypesCacheResult.data;
        } else {
          const availableVulnTypes = dropdownData['vulnTypes'];
          const allVulnTypesTotal = availableVulnTypes.reduce((sum: number, t: any) => sum + t.count, 0);
          availableVulnTypesWithAll = [
            { name: "All Types", count: allVulnTypesTotal },
            ...availableVulnTypes
          ];
          // Cache asynchronously (don't await)
          cacheClient.set("vulnerability_types", "dropdown", availableVulnTypesWithAll).catch(err => {
            console.error(`[CardsAPI] Failed to cache vulnerability types dropdown: ${err.message}`);
          });
          console.log(`[CardsAPI] ✓ Vulnerability types dropdown fetched & cached (${availableVulnTypes.length} types)`);
        }

        // Process hosting locations
        let availableHostingLocationsWithAll: Array<{ name: string; count: number }>;
        if (hostingLocationsCacheResult.hit && hostingLocationsCacheResult.data) {
          console.log(`[CardsAPI] ✅ CACHE HIT: Using cached hosting locations dropdown`);
          availableHostingLocationsWithAll = hostingLocationsCacheResult.data;
        } else {
          const availableHostingLocations = dropdownData['hostingLocations'];
          const allHostingLocationsTotal = availableHostingLocations.reduce((sum: number, h: any) => sum + h.count, 0);
          availableHostingLocationsWithAll = [
            { name: "All Locations", count: allHostingLocationsTotal },
            ...availableHostingLocations
          ];
          // Cache asynchronously (don't await)
          cacheClient.set("vulnerability_hosting_locations", "dropdown", availableHostingLocationsWithAll).catch(err => {
            console.error(`[CardsAPI] Failed to cache hosting locations dropdown: ${err.message}`);
          });
          console.log(`[CardsAPI] ✓ Hosting locations dropdown fetched & cached (${availableHostingLocations.length} locations)`);
        }

        // Process severities
        let availableSeveritiesWithAll: Array<{ name: string; count: number }>;
        if (severitiesCacheResult.hit && severitiesCacheResult.data) {
          console.log(`[CardsAPI] ✅ CACHE HIT: Using cached severities dropdown`);
          availableSeveritiesWithAll = severitiesCacheResult.data;
        } else {
          const availableSeverities = dropdownData['severities'];
          const allSeveritiesTotal = availableSeverities.reduce((sum: number, s: any) => sum + s.count, 0);
          availableSeveritiesWithAll = [
            { name: "All Severities", count: allSeveritiesTotal },
            ...availableSeverities
          ];
          // Cache asynchronously (don't await)
          cacheClient.set("vulnerability_severities", "dropdown", availableSeveritiesWithAll).catch(err => {
            console.error(`[CardsAPI] Failed to cache severities dropdown: ${err.message}`);
          });
          console.log(`[CardsAPI] ✓ Severities dropdown fetched & cached (${availableSeverities.length} severities)`);
        }

        // Process aging buckets (fixed list without counts)
        let availableAgingWithAll: Array<{ name: string }>;
        if (agingCacheResult.hit && agingCacheResult.data) {
          console.log(`[CardsAPI] ✅ CACHE HIT: Using cached aging dropdown`);
          availableAgingWithAll = agingCacheResult.data;
        } else {
          const availableAging = dropdownData['aging'];
          availableAgingWithAll = [
            { name: "All Aging" },
            ...availableAging
          ];
          // Cache asynchronously (don't await)
          cacheClient.set("vulnerability_aging", "dropdown", availableAgingWithAll).catch(err => {
            console.error(`[CardsAPI] Failed to cache aging dropdown: ${err.message}`);
          });
          console.log(`[CardsAPI] ✓ Aging dropdown fetched & cached (${availableAging.length} buckets)`);
        }

        const dropdownWaitTime = Date.now() - parallelStartTime;
        console.log(`[CardsAPI] Dropdowns resolved in ${dropdownWaitTime}ms after DB fetch (${dropdownKeys.length} fetched, ran in parallel with DB)`);

        console.log(`[CardsAPI] ✅ SUCCESS: VULNERABILITY card for platform ${safeProjectName}, type ${safeVulnerabilityType}, hostedAt ${safeHostedAt}, severity ${safeSeverity}, aging ${safeAging}`);
        console.log(`[CardsAPI] ========================================\n`);

        // Build response object (no LLM-generated fields - use /v1/insights endpoint)
        // IMPORTANT: selectedFilters provides explicit filter state for frontend
        // The frontend should use these values to sync its filter dropdowns
        const selectedFilters = {
          platform: displayPlatform,
          vulnerabilityType: safeVulnerabilityType,
          hostedAt: safeHostedAt,
          severity: safeSeverity,
          aging: displayAging,
        };
        const responseData = {
          status: "success",
          id: uuidv4(),
          query_text: `Vulnerability analysis for ${safeProjectName}`,
          projectName: displayPlatform,
          cardName: "vulnerability",
          vulnerabilityType: safeVulnerabilityType,
          hostedAt: safeHostedAt,
          severity: safeSeverity,
          aging: displayAging,
          selectedFilters,  // Explicit filter state for frontend sync
          response_text: `Analysis completed for vulnerability metrics in platform ${safeProjectName}, type ${safeVulnerabilityType}, hostedAt ${safeHostedAt}, severity ${safeSeverity}, aging ${safeAging}.`,
          llm_provider: "Google Gemini",
          model: "gemini-2.5-flash",
          visualizations: uiBlocks,
          // Also include legacy fields for backwards compatibility
          data: uiBlocks,
          card_name: "vulnerability",
          platform: displayPlatform,
          // NOTE: top3Insights, remediationInsights, and remediation data removed - use /v1/insights endpoint instead
          // OPTIMIZATION: Remediation data (patchImpactAnalysis, assetHotspots, remediationStatistics)
          // moved to /v1/insights endpoint for faster dashboard load (saves 6 DB queries)
          rawData: vulnData,  // Store raw data for /v1/insights endpoint
        };

        // Store vulnerability card data in cache (fire and forget) with combined key
        cacheClient.set("vulnerability", cacheKey, responseData).catch(err => {
          console.error(`[CardsAPI] Failed to cache vulnerability card: ${err.message}`);
        });

        // Store last-used vulnerability filters (for /v1/insights endpoint sync)
        // Store under both user_email and "latest" — insights endpoint may have different user_email when auth is disabled
        const filtersPayloadCacheMiss = { platform: safeProjectName, vulnerabilityType: safeVulnerabilityType, hostedAt: safeHostedAt, severity: safeSeverity, aging: safeAging };
        try {
          await Promise.all([
            cacheClient.set("vulnerability_last_filters", user_email || "unknown", filtersPayloadCacheMiss),
            cacheClient.set("vulnerability_last_filters", "latest", filtersPayloadCacheMiss),
          ]);
          console.log(`[CardsAPI] ✅ Vulnerability filters stored (cache-miss path): platform=${safeProjectName}, vulnType=${safeVulnerabilityType}, hostedAt=${safeHostedAt}, severity=${safeSeverity}, aging=${safeAging}`);
        } catch (err: any) {
          console.error(`[CardsAPI] Failed to cache vulnerability filters: ${err.message}`);
        }

        // Save card context for conversation history (cache-miss path)
        const vulnContextResponse = {
          status: "success",
          card_name: "vulnerability",
          data: vulnData,  // Raw vulnerability data for extractor
          uiBlocks: uiBlocks,  // UI blocks for rendering in history
          application_name: safeProjectName,
          cached: false,
          timestamp: new Date().toISOString(),
        };
        saveCardContextAsync(
          effectiveConversationId,
          user_email,
          vulnContextResponse,
          "vulnerability",
          safeProjectName,
          0,
          getPermissionMeta()
        );

        // Return response (no LLM-generated fields)
        const totalApiTime = Date.now() - vulnCardStartTime;
        console.log(`\n${'='.repeat(80)}`);
        console.log(`[CardsAPI] VULNERABILITY CARD COMPLETE`);
        console.log(`[CardsAPI]   DB Fetch:        ${dbFetchTime}ms`);
        console.log(`[CardsAPI]   Dropdown wait:   ${dropdownWaitTime}ms (ran in parallel with DB fetch)`);
        console.log(`[CardsAPI]   TOTAL API:       ${totalApiTime}ms`);
        console.log(`[CardsAPI]   Filters: platform=${safeProjectName}, vulnType=${safeVulnerabilityType}, hostedAt=${safeHostedAt}, severity=${safeSeverity}, aging=${safeAging}`);
        console.log(`${'='.repeat(80)}\n`);
        return c.json({
          ...responseData,
          // NOTE: top3Insights and suggestedQuestions removed - use /v1/insights endpoint instead
          availablePlatforms: availablePlatformsWithAll,
          availableVulnerabilityTypes: availableVulnTypesWithAll,
          availableHostingLocations: availableHostingLocationsWithAll,
          availableSeverities: availableSeveritiesWithAll,
          availableAgingBuckets: availableAgingWithAll,
          conversation_id: effectiveConversationId,  // ✅ FIXED: Add conversation_id
          cached: false,
          timestamp: new Date().toISOString(),
        });
      }

      // ====================================================================
      // 8) FULL DASHBOARD — ALL CARDS
      // ====================================================================
      if (lower === "all" || lower === "dashboard") {
        console.log(`[CardsAPI] Step 3/4: Processing DASHBOARD (all cards) for ${safeProjectName}...`);
        // Get actual requested days (not converted to months)
        const requestedDays = getDaysFromTimePeriod(timePeriod);

        // ── Per-card RBAC: determine which cards the user can see ──
        const DASHBOARD_CARD_CATEGORIES: Record<string, string | null> = {
          application_info: null,       // Always allowed (CMDB metadata, no MCP category)
          operational: "operational",
          quality: "quality",
          functional: "functional",
          performance: "performance",
        };

        const perms = cachedPermissions || await resolvePermissions(
          jwtUser?.groups, jwtUser?.email, requestBody.user_role
        );
        const allowedCards = new Set<string>();
        for (const [card, category] of Object.entries(DASHBOARD_CARD_CATEGORIES)) {
          if (!category || perms.allowedMcpServers.includes(category)) {
            allowedCards.add(card);
          }
        }
        const allCardNames = Object.keys(DASHBOARD_CARD_CATEGORIES);
        const filteredCards = allCardNames.filter(c => !allowedCards.has(c));
        if (filteredCards.length > 0) {
          console.log(`[CardsAPI] RBAC: Filtered out cards [${filteredCards.join(', ')}] for role=${perms.resolvedRole}`);
        }

        console.log(`[CardsAPI] Fetching all 8 data sources with concurrency limit (max 3 concurrent)...`);
        // FIXED: Use allSettledWithConcurrency for graceful degradation + concurrency limiting
        // Prevents resource exhaustion by limiting to 3 concurrent operations at a time
        // With singleton DatadogPerformanceClient (Fix #1), no race condition from pool creation
        // Removed redundant getSonarQubeMetrics() - buildCodeQualityCard uses MCP data only
        // PERF FIX: Removed getTrendingMetrics - it was fetched but never used in buildCodeQualityCard
        const dashCqClient = getCodeQualityMetricsClient();
        const results = await allSettledWithConcurrency<any>([
          () => getAppInfo(safeProjectName, toolsMap),                                                                        // [0] always
          () => allowedCards.has("operational")  ? getOperationalMetrics(safeProjectName, toolsMap) : Promise.resolve(null),   // [1]
          () => allowedCards.has("quality")      ? getCodeQuality(safeProjectName, toolsMap) : Promise.resolve(null),          // [2]
          () => allowedCards.has("functional")   ? getProductionDefectsDirect(safeProjectName) : Promise.resolve(null),        // [3]
          () => allowedCards.has("performance")  ? getPerformanceMetrics(safeProjectName, toolsMap, requestedDays) : Promise.resolve(null), // [4]
          () => allowedCards.has("quality")      ? getCodeQualitySprintMetrics(safeProjectName) : Promise.resolve(null),       // [5]
          () => allowedCards.has("functional")   ? getJiraDefectsClient().getDefectTrendStacked(safeProjectName, 6) : Promise.resolve(null), // [6]
          () => allowedCards.has("quality")      ? dashCqClient.getPerSprintCoverage(safeProjectName, 6) : Promise.resolve(null),  // [7]
          () => allowedCards.has("quality")      ? dashCqClient.getSnykSprintMetrics(safeProjectName, 6) : Promise.resolve(null),  // [8]
          () => allowedCards.has("quality")      ? dashCqClient.getPerSprintRatings(safeProjectName, 6) : Promise.resolve(null),   // [9]
        ], { concurrency: 3, operationName: 'dashboard-cards' });
        console.log(`[CardsAPI] ✓ All card data fetched (${results.filter(r => r.status === 'fulfilled').length}/10 succeeded)`);

        // Extract results with fallback to error object for failed promises
        // Using non-null assertions since we know results has exactly 9 elements
        const cmdbRaw = results[0]!.status === 'fulfilled'
          ? (results[0] as PromiseFulfilledResult<any>).value
          : { error: "CMDB data unavailable" };

        const operationalRaw = results[1]!.status === 'fulfilled'
          ? (results[1] as PromiseFulfilledResult<any>).value
          : { error: "Operational metrics unavailable", uptime_30d: "NA", total_incidents_30d: "NA", avg_mtta_min: "NA", avg_mttr_min: "NA", system_status: "UNKNOWN" };

        const codeQualityRaw = results[2]!.status === 'fulfilled'
          ? (results[2] as PromiseFulfilledResult<any>).value
          : { error: "Code quality data unavailable", overall_quality_rating: "NA", critical_vulnerabilities: "NA", high_vulnerabilities: "NA", code_coverage: "NA", last_analysis: "NA" };

        const functionalDefectsRaw = results[3]!.status === 'fulfilled'
          ? (results[3] as PromiseFulfilledResult<any>).value
          : { error: "Functional defects data unavailable", total_open_defects: "NA", critical_severity: "NA", high_severity: "NA", medium_severity: "NA", low_severity: "NA" };

        const numMonthsForEmpty = Math.ceil(requestedDays / 30);
        const performanceRaw = results[4]!.status === 'fulfilled'
          ? (results[4] as PromiseFulfilledResult<any>).value as PerformanceMetrics
          : generateEmptyPerformanceData(numMonthsForEmpty);

        const codeQualitySprintMetrics = results[5]!.status === 'fulfilled'
          ? (results[5] as PromiseFulfilledResult<any>).value as CodeQualityMetricsResult
          : { sprintMetrics: [], error: "Code quality sprint metrics unavailable" };

        // PERF FIX: Removed trendingMetrics - was fetched but never used in buildCodeQualityCard
        const stackedDefectData = results[6]!.status === 'fulfilled'
          ? (results[6] as PromiseFulfilledResult<any>).value as SprintDefectStackedRow[]
          : [];

        const dashPerSprintCoverage = results[7]!.status === 'fulfilled'
          ? (results[7] as PromiseFulfilledResult<any>).value as { sprint_name: string; coverage: number | null }[]
          : [];

        const dashSnykSprintMetrics = results[8]!.status === 'fulfilled'
          ? (results[8] as PromiseFulfilledResult<any>).value as { sprint_name: string; blocker: number; critical: number; high: number; others: number; blocker_critical_0_60: number; blocker_critical_60_90: number; blocker_critical_90_plus: number; high_0_60: number; high_60_90: number; high_90_plus: number; others_0_60: number; others_60_90: number; others_90_plus: number }[]
          : [];

        const dashPerSprintRatings = results[9]!.status === 'fulfilled'
          ? (results[9] as PromiseFulfilledResult<any>).value as { sprint_name: string; reliability_rating: number | null; maintainability_rating: number | null; coverage: number | null; duplicated_lines_density: number | null }[]
          : [];

        // Production Fix #6: Log and track failures for debugging
        const failedCards: string[] = [];
        results.forEach((result, index) => {
          if (result.status === 'rejected') {
            const names = ['CMDB', 'Operational', 'CodeQuality', 'FunctionalDefects', 'Performance', 'CodeQualitySprintMetrics', 'StackedDefectData', 'PerSprintCoverage', 'SnykSprintMetrics', 'PerSprintRatings'];
            const cardName = names[index];
            if (cardName) {
              console.error(`[CardsAPI] ${cardName} fetch failed:`, result.reason);
              failedCards.push(cardName);
            }
          }
        });

        const applicationInfoBlocks = buildApplicationInfoCard(cmdbRaw, safeProjectName);
        const operationalBlocks     = allowedCards.has("operational")  ? buildOperationalCard(operationalRaw, cmdbRaw, safeProjectName) : [];
        const codeQualityBlocks     = allowedCards.has("quality")      ? buildCodeQualityCard(codeQualityRaw, cmdbRaw, safeProjectName, codeQualitySprintMetrics, dashPerSprintCoverage, dashSnykSprintMetrics, dashPerSprintRatings) : [];
        const functionalBlocks      = allowedCards.has("functional")   ? buildFunctionalDefectsCard(functionalDefectsRaw, cmdbRaw, safeProjectName, stackedDefectData) : [];
        const performanceBlocks     = allowedCards.has("performance")  ? buildPerformanceCard(cmdbRaw, safeProjectName, performanceRaw, requestedDays) : [];

        // NOTE: top3Insights generation removed from dashboard - use /v1/insights endpoint instead

        // Only include cards the user is allowed to see
        const fullDashboard: Record<string, any> = {};
        if (allowedCards.has("application_info")) fullDashboard.application_info = applicationInfoBlocks;
        if (allowedCards.has("operational"))      fullDashboard.operational = operationalBlocks;
        if (allowedCards.has("quality"))          fullDashboard.quality = codeQualityBlocks;
        if (allowedCards.has("functional"))       fullDashboard.functional = functionalBlocks;
        if (allowedCards.has("performance"))      fullDashboard.performance = performanceBlocks;

        const allowedCount = allowedCards.size;
        const statusMsg = failedCards.length === 0
          ? `✅ SUCCESS: ${allowedCount}/${allCardNames.length} cards${filteredCards.length > 0 ? ` (${filteredCards.length} filtered by RBAC)` : ''}`
          : `⚠️ PARTIAL SUCCESS: ${allowedCount - failedCards.length}/${allowedCount} cards (failed: ${failedCards.join(', ')})${filteredCards.length > 0 ? ` (${filteredCards.length} filtered by RBAC)` : ''}`;
        console.log(`[CardsAPI] ${statusMsg} for ${safeProjectName}`);
        console.log(`[CardsAPI] ========================================\n`);

        const response = {
          status: failedCards.length === 0 ? "success" : "partial_success",
          card_name: "all",
          data: fullDashboard,
          application_name: safeProjectName,
          timePeriod: timePeriod,
          failures: failedCards.length > 0 ? failedCards : undefined,
          filtered_cards: filteredCards.length > 0 ? filteredCards : undefined,  // Cards omitted by RBAC
          conversation_id: effectiveConversationId,  // ✅ FIXED: Add conversation_id
          cached: false,
          timestamp: new Date().toISOString(),
        };

        // Fire-and-forget: Save card context for each sub-card in dashboard
        // This allows follow-up questions on individual cards within the dashboard
        const cardTypesToSave: Array<{ type: CardType; data: any; raw: any }> = [
          { type: "application_info", data: applicationInfoBlocks, raw: cmdbRaw },
          { type: "operational", data: operationalBlocks, raw: operationalRaw },
          { type: "quality", data: codeQualityBlocks, raw: codeQualityRaw },
          { type: "functional", data: functionalBlocks, raw: functionalDefectsRaw },
          { type: "performance", data: performanceBlocks, raw: performanceRaw },
        ].filter(({ type }) => allowedCards.has(type));

        cardTypesToSave.forEach(({ type, data, raw }) => {
          // Only save if card didn't fail
          if (!failedCards.some(failed => failed.toLowerCase().includes(type.toLowerCase()))) {
            const subResponse = {
              ...response,
              card_name: type,
              data: raw,  // FIX Bug #2: Pass raw data instead of UI blocks for proper extraction
              uiBlocks: data,  // Store UI blocks separately for reference
            };
            saveCardContextAsync(
              sessionId,
              user_email,
              subResponse,
              type,
              safeProjectName,
              timePeriod,
              getPermissionMeta()
            );
          }
        });

        return c.json(response);
      }

      // ====================================================================
      // INVALID CARD NAME - Production Fix #3: Better error structure
      // ====================================================================
      return c.json(
        {
          status: "error",
          message: `Invalid metricName: ${safeCardName}`,
          card_name: safeCardName,
          allowed_cards: ["application_info", "operational", "quality", "functional", "performance", "sprintdata", "vulnerability", "umbrella", "sentinelone", "silverfort", "dynatrace", "datadog", "silverfort_data", "itam_data", "jira_tickets", "all", "dashboard"],
          conversation_id: effectiveConversationId,  // ✅ FIXED: Add conversation_id
          timestamp: new Date().toISOString(),
        },
        400
      );
    } catch (err: any) {
      console.error(`\n[CardsAPI] ========================================`);
      console.error(`[CardsAPI] ❌ ERROR in /get_all_metrics`);
      console.error(`[CardsAPI] Project: ${safeProjectName}, Card: ${safeCardName}`);
      console.error(`[CardsAPI] Error: ${err?.message || String(err)}`);
      console.error(`[CardsAPI] Stack: ${err?.stack || 'No stack trace'}`);
      console.error(`[CardsAPI] ========================================\n`);

      return c.json(
        {
          status: "error",
          message: err?.message || String(err),
          error: err?.stack || String(err),
          conversation_id: effectiveConversationId,  // ✅ FIXED: Add conversation_id
          timestamp: new Date().toISOString(),
        },
        500
      );
    }
  }
);

// ====================================================================
// V1/INSIGHTS - Separate endpoint for Top 3 Insights generation
// ====================================================================

/**
 * POST /v1/insights - Generate Top 3 Insights for a specific card type
 *
 * This endpoint is SEPARATE from get_all_metrics and only generates insights.
 * It does NOT return card/chart data - use get_all_metrics for that.
 *
 * Supported card types: functional, quality, operational, performance, sprintdata
 */
// DEBUG: Log all requests to /v1/insights before any middleware
cardsAPI.use("/v1/insights", async (c, next) => {
  console.log(`\n[InsightsAPI] ========== REQUEST RECEIVED ==========`);
  console.log(`[InsightsAPI] Method: ${c.req.method}`);
  console.log(`[InsightsAPI] URL: ${c.req.url}`);
  console.log(`[InsightsAPI] Headers: Authorization present: ${!!c.req.header("Authorization")}`);
  await next();
});

cardsAPI.post(
  "/v1/insights",
  describeRoute({
    tags: ["Insights"],
    summary: "Generate Top 3 Insights for a specific card type",
    description: `
**Generates AI-powered Top 3 Insights separately from card data for faster dashboard loading.**

## Features
- JWT authentication support (optional, controlled by JWT_ENABLED env var)
- Separate from get_all_metrics (no card data re-fetch)
- LLM-powered analysis (Gemini 2.5 Flash or GPT-4.1)
- 3-5 second generation time
- Fresh insights on every request (no caching)
- Progressive enhancement pattern (card first, insights later)

## Authentication
- **JWT_ENABLED=false** (default): No authentication required (read-only operation)
- **JWT_ENABLED=true**: JWT \`sub\` claim can be used for future RBAC
- **Authorization Header**: \`Bearer <jwt-token>\` (optional, for future features)

## Session Management
This endpoint does NOT use session_id or conversation_id (stateless insight generation). Insights are generated fresh on each request based on latest card data.

## Why Separate Endpoint?
Before: Monolithic /get_all_metrics (5-8s) - data + insights together
After: Separated endpoints - /get_all_metrics (1-2s) + /v1/insights (3-5s)
Result: 60-75% faster card loading (user sees data immediately, insights load in background)

## Use Cases
- Dashboard progressive loading (fetch card data first, then insights)
- Refresh insights without re-fetching card data
- A/B testing different insight prompts
- Cost optimization (insights are optional)

## Supported Card Types
- functional: Jira defects analysis
- quality: SonarQube code quality analysis
- operational: Uptime/incidents analysis
- performance: Datadog APM/RUM analysis
- sprintdata: Sprint velocity/burndown analysis
- vulnerability: Snyk/Qualys security analysis
- umbrella: Cisco Umbrella DNS security analysis

## Performance
- **Request time**: 3-5s (LLM generation)
- **No caching**: Fresh insights on every request
- **Cost**: ~$0.002-0.008 per request (LLM tokens)

Use this endpoint when you need insights without re-fetching card data.
    `,
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: {
            type: "object",
            required: ["projectName", "cardType"],
            properties: {
              projectName: {
                type: "string",
                description: "The project/application name (e.g., 'CMDM', 'CPTK')",
                example: "CMDM",
              },
              cardType: {
                type: "string",
                enum: ["functional", "quality", "operational", "performance", "sprintdata", "vulnerability", "umbrella"],
                description: "The type of card to generate insights for",
                example: "functional",
              },
              timePeriod: {
                type: "number",
                description: "Time period in sprints (default: 6)",
                default: 6,
                example: 6,
              },
              query: {
                type: "string",
                description: "Optional user question for dynamic insights",
                example: "What are the main issues?",
              },
              platform: {
                type: "string",
                description: "Vulnerability filter: platform (e.g., 'Windows Server', 'Linux'). Defaults to 'all'.",
                example: "all",
              },
              vulnerabilityType: {
                type: "string",
                description: "Vulnerability filter: type (e.g., 'OS', 'NON-OS'). Defaults to 'all'.",
                example: "all",
              },
              hostedAt: {
                type: "string",
                description: "Vulnerability filter: hosting location (e.g., 'AWS', 'OnPrem'). Defaults to 'all'.",
                example: "all",
              },
              severity: {
                type: "string",
                description: "Vulnerability filter: severity level (e.g., 'Critical', 'High'). Defaults to 'all'.",
                example: "all",
              },
              aging: {
                type: "string",
                description: "Vulnerability filter: aging bucket (e.g., '30 Days', '90 Days'). Defaults to 'all'.",
                example: "all",
              },
            },
          },
        },
      },
    },
    responses: {
      200: {
        description: "Success - Insights generated",
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                status: { type: "string", example: "success" },
                cardType: { type: "string" },
                projectName: { type: "string" },
                top3Insights: {
                  type: "array",
                  items: { type: "string" },
                  description: "AI-generated top 3 insights",
                },
                suggestedQuestions: {
                  type: "object",
                  description: "Suggested follow-up questions",
                },
                model: { type: "string", description: "AI model used" },
                timeTakenMs: { type: "number" },
                timestamp: { type: "string" },
              },
            },
          },
        },
      },
      400: {
        description: "Bad Request - Invalid parameters",
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                status: { type: "string", example: "error" },
                message: { type: "string" },
                cardType: { type: "string" },
                projectName: { type: "string" },
                timestamp: { type: "string" },
              },
            },
          },
        },
      },
      500: {
        description: "Internal Server Error",
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                status: { type: "string", example: "error" },
                message: { type: "string" },
                error: { type: "string" },
                timestamp: { type: "string" },
              },
            },
          },
        },
      },
    },
  }),
  // JWT extraction now handled by global middleware (cardsAPI.use(extractJWTUser()))
  zValidator(
    "json",
    z.object({
      projectName: z.string().min(1, "projectName is required"),
      cardType: z.enum(["functional", "quality", "operational", "performance", "sprintdata", "vulnerability", "umbrella", "sentinelone"]),
      timePeriod: z.number().optional().default(6),
      query: z.string().optional(), // Optional user question for dynamic insights
      platform: z.string().optional(),
      vulnerabilityType: z.string().optional(),
      hostedAt: z.string().optional(),
      severity: z.string().optional(),
      aging: z.string().optional(),
      user_role: z.string().optional().default("SSO_AnnotetPulse_Admin").describe("User role for authorization. Defaults to SSO_AnnotetPulse_Admin."),
    })
  ),
  async (c) => {
    const startTime = Date.now();
    const body = c.req.valid("json");
    const { projectName, cardType, timePeriod, query } = body;

    // Get user email from JWT context (set by requireAuth middleware)
    const jwtUser = c.get("jwtUser");
    const user_email = jwtUser?.email || "unknown";

    // === PERMISSION GATE for Insights ===
    const insightsPermissions = await resolvePermissions(
      jwtUser?.groups,
      jwtUser?.email,
      body.user_role
    );

    const insightsGateResult = checkPermission(insightsPermissions, cardType);

    if (!insightsGateResult.allowed) {
      console.log(`[PermissionGate] DENIED Insights: User ${user_email} (role=${insightsPermissions.resolvedRole}) cannot access "${cardType}". Allowed: [${insightsPermissions.allowedMcpServers.join(", ")}]`);

      // BUG-15 FIX: Async audit log for insights denial (same pattern as chat endpoints)
      try {
        const { pgSessionClient } = await import("../setup");
        pgSessionClient.insertSession({
          id: crypto.randomUUID(),
          session_id: `insights-audit-${Date.now()}`,
          user_email,
          conversation_id: `insights-${projectName}-${cardType}`,
          question: query || `[Insights] ${cardType} for ${projectName}`,
          answer: insightsGateResult.denialResponse!,
          metadata: { permission_denied: true, denied_category: insightsGateResult.deniedCategory, endpoint: "/v1/insights" },
          session_expire_ts: new Date(Date.now() + 24 * 60 * 60 * 1000),
        }).catch((e: any) => console.error("[PermissionGate] Insights audit log error (non-critical):", e));
      } catch (e) { /* non-critical */ }

      // BUG-11 FIX: Add timestamp for consistency with cards API denial response
      return c.json({
        status: "error",
        error: "permission_denied",
        message: insightsGateResult.denialResponse,
        denied_category: insightsGateResult.deniedCategory,
        allowed_categories: insightsPermissions.allowedMcpServers,
        timestamp: new Date().toISOString(),
      }, 403);
    }

    // Extract vulnerability filter params (default to "all" if not provided or undefined string)
    const safePlatform = body.platform && body.platform !== 'undefined' ? body.platform : "all";
    const safeVulnerabilityType = body.vulnerabilityType && body.vulnerabilityType !== 'undefined' ? body.vulnerabilityType : "all";
    const safeHostedAt = body.hostedAt && body.hostedAt !== 'undefined' ? body.hostedAt : "all";
    const safeSeverity = body.severity && body.severity !== 'undefined' ? body.severity : "all";
    const safeAging = body.aging && body.aging !== 'undefined' ? body.aging : "all";

    console.log(`\n[InsightsAPI] ========================================`);
    console.log(`[InsightsAPI] 🔍 POST /v1/insights`);
    console.log(`[InsightsAPI] Project: ${projectName}, CardType: ${cardType}`);
    console.log(`[InsightsAPI] TimePeriod: ${timePeriod}, HasQuery: ${!!query}`);
    console.log(`[InsightsAPI] Filters: platform=${safePlatform}, vulnType=${safeVulnerabilityType}, hostedAt=${safeHostedAt}, severity=${safeSeverity}, aging=${safeAging}`);
    console.log(`[InsightsAPI] User: ${user_email}`);
    console.log(`[InsightsAPI] ========================================`);

    try {
      // Validate project name
      const validationResult = validateProjectName(projectName);
      if (!validationResult.isValid) {
        return c.json({
          status: "error",
          message: validationResult.error,
          cardType,
          projectName,
          timestamp: new Date().toISOString(),
        }, 400);
      }
      const sanitizedProjectName = validationResult.sanitized!;

      // ================================================================
      // NORMALIZE PROJECT NAME: Resolve synonyms to canonical names
      // This ensures "rco ca" → "reading clubs online ca" for consistent
      // MCP server calls and cache keys
      // ================================================================
      const sharedManager = getSharedPoolManager();
      const canonicalProjectName = await sharedManager.resolveProjectName(sanitizedProjectName);
      const safeProjectName = canonicalProjectName || sanitizedProjectName;

      if (canonicalProjectName && canonicalProjectName !== sanitizedProjectName) {
        console.log(`[InsightsAPI] 🔄 Normalized project name: "${sanitizedProjectName}" → "${canonicalProjectName}"`);
      }

      // ================================================================
      // CACHE CHECK: Check if insights are already cached
      // ================================================================
      const cacheClient = getCardCacheClient();

      // For vulnerability: read last-applied filters from cache (stored by /get_all_metrics)
      // This keeps insights in sync with the right-side card data without frontend changes
      let effectivePlatform = safePlatform;
      let effectiveVulnType = safeVulnerabilityType;
      let effectiveHostedAt = safeHostedAt;
      let effectiveSeverity = safeSeverity;
      let effectiveAging = safeAging;

      if (cardType === "vulnerability") {
        try {
          // Try user-specific key first, then fall back to "latest" (handles auth-disabled case)
          let storedFiltersResult = await cacheClient.get("vulnerability_last_filters", user_email);
          if (!storedFiltersResult.hit && user_email !== "latest") {
            console.log(`[InsightsAPI] No stored filters for user "${user_email}", trying "latest" fallback...`);
            storedFiltersResult = await cacheClient.get("vulnerability_last_filters", "latest");
          }
          if (storedFiltersResult.hit && storedFiltersResult.data) {
            const sf = storedFiltersResult.data;
            effectivePlatform = sf.platform || "all";
            effectiveVulnType = sf.vulnerabilityType || "all";
            effectiveHostedAt = sf.hostedAt || "all";
            effectiveSeverity = sf.severity || "all";
            effectiveAging = sf.aging || "all";
            console.log(`[InsightsAPI] ✅ Using stored filters: platform=${effectivePlatform}, vulnType=${effectiveVulnType}, hostedAt=${effectiveHostedAt}, severity=${effectiveSeverity}, aging=${effectiveAging}`);
          } else {
            console.log(`[InsightsAPI] No stored filters found, using defaults (all)`);
          }
        } catch (filterReadErr: any) {
          console.warn(`[InsightsAPI] Failed to read stored filters: ${filterReadErr.message}, using defaults`);
        }
      }

      const insightsCacheKey = cardType === "vulnerability"
        ? `${cardType}:${effectivePlatform}:${effectiveVulnType}:${effectiveHostedAt}:${effectiveSeverity}:${effectiveAging}`
        : `${cardType}:${safeProjectName}`;
      const cacheResult = await cacheClient.get("insights", insightsCacheKey);

      if (cacheResult.hit && cacheResult.data) {
        const duration = Date.now() - startTime;
        console.log(`[InsightsAPI] ✅ CACHE HIT: Insights for ${cardType}:${safeProjectName} (age: ${cacheResult.age}s)`);
        console.log(`[InsightsAPI] ========================================\n`);

        return c.json({
          status: "success",
          cardType,
          projectName: safeProjectName,
          timePeriod,
          top3Insights: cacheResult.data.top3Insights || {
            insights: [],
            generatedAt: cacheResult.data.generatedAt || new Date().toISOString(),
            model: cacheResult.data.model || "gemini-2.5-flash",
          },
          suggestedQuestions: cacheResult.data.suggestedQuestions || null,
          duration_ms: duration,
          cached: true,
          cacheAge: cacheResult.age,
          timestamp: new Date().toISOString(),
        });
      }

      console.log(`[InsightsAPI] ⚡ CACHE MISS: Generating fresh insights for ${cardType}:${safeProjectName}`);

      let top3Insights = null;
      // suggestedQuestions now supports both legacy string format and new array format per card
      let suggestedQuestions: Record<string, string | string[]> = {};
      let model: SupportedModel = "gemini-2.5-flash";

      // Generate insights and suggested questions based on card type
      switch (cardType) {
        case "functional": {
          console.log(`[InsightsAPI] Generating functional defects insights and questions...`);
          const analysisService = getFunctionalDefectsAnalysisService();

          // Fetch fresh data directly (no cache dependency)
          console.log(`[InsightsAPI] Fetching fresh functional data for ${safeProjectName}...`);
          const mcpClient = await mastraMCPClient.getClient();
          const toolsMap = await mcpClient.getTools();
          const [cmdbRaw, functionalRaw, stackedData] = await Promise.all([
            getAppInfo(safeProjectName, toolsMap),
            getProductionDefectsDirect(safeProjectName),
            getJiraDefectsClient().getDefectTrendStacked(safeProjectName, 6),
          ]);

          // Build rawData for question generation
          // Calculate QA vs Prod totals from the latest sprint in stacked data
          const latestSprintData = stackedData && stackedData.length > 0 ? stackedData[stackedData.length - 1] : null;
          const qaTotal = latestSprintData
            ? (latestSprintData.qa_blocker_critical || 0) + (latestSprintData.qa_high || 0) + (latestSprintData.qa_others || 0)
            : 0;
          const prodTotal = latestSprintData
            ? (latestSprintData.prod_blocker_critical || 0) + (latestSprintData.prod_high || 0) + (latestSprintData.prod_others || 0)
            : 0;

          // Type narrow: extract valid defects result (skip error case)
          const defectsData = (functionalRaw && !('error' in functionalRaw)) ? functionalRaw : null;
          const rawData = defectsData ? {
            cmdb: cmdbRaw,
            blockerCriticalCount: defectsData.blocker_critical_severity || 0,
            highCount: defectsData.high_severity || 0,
            othersCount: defectsData.others_severity || 0,
            totalOpenDefects: defectsData.total_open_defects || 0,
            // Environment breakdown from stacked data
            qaTotal,
            prodTotal,
            qaCritical: latestSprintData?.qa_blocker_critical || 0,
            prodCritical: latestSprintData?.prod_blocker_critical || 0,
            resolutionRate: defectsData.defect_resolution_rate,
            sprintTrends: stackedData || [],
          } : null;

          // Build extended data structures for data-driven questions
          // Use card's own production-only data (not sprint stacked data) so questions match displayed values
          const metricsExtendedData: FunctionalDefectsExtendedData | null = rawData ? {
            application_name: safeProjectName,
            total_open_defects: rawData.totalOpenDefects,
            blocker_critical_count: rawData.blockerCriticalCount,
            high_count: rawData.highCount,
            others_count: rawData.othersCount,
            prod_total: rawData.totalOpenDefects,
            prod_blocker_critical: rawData.blockerCriticalCount,
            defect_resolution_rate: rawData.resolutionRate,
          } : null;

          const chartExtendedData: FunctionalDefectsChartExtendedData | null = rawData ? {
            application_name: safeProjectName,
            sprint_data: (rawData.sprintTrends || []).map((row: any) => ({
              sprint: row.sprint_name,
              prod_blocker_critical: row.prod_blocker_critical,
              prod_high: row.prod_high,
              prod_others: row.prod_others,
              qa_blocker_critical: row.qa_blocker_critical,
              qa_high: row.qa_high,
              qa_others: row.qa_others,
            })),
          } : null;

          // Generate insights and data-driven card-specific questions in parallel
          const [analysisResult, metricsQuestionsResult, chartQuestionsResult] = await Promise.allSettled([
            analysisService.analyzeFunctionalDefects(safeProjectName, timePeriod, model),
            // Generate data-driven questions for metrics card (array of 3 questions)
            metricsExtendedData
              ? generateFunctionalMetricsCardQuestions(metricsExtendedData)
              : Promise.resolve(null),
            // Generate data-driven questions for chart card (array of 3 questions)
            chartExtendedData
              ? generateFunctionalChartCardQuestions(chartExtendedData)
              : Promise.resolve(null),
          ]);

          if (analysisResult.status === 'fulfilled') {
            top3Insights = analysisResult.value.top3Insights;
            console.log(`[InsightsAPI] ✓ Functional insights generated: ${top3Insights?.insights?.map((i: any) => i.title).join(', ')}`);
          } else {
            console.error(`[InsightsAPI] ⚠️ Functional analysis FAILED: ${analysisResult.reason?.message || analysisResult.reason}`);
          }

          // Extract data-driven card-specific questions (1 question per card)
          // NOTE: application_info card does NOT get questions per user requirement
          if (metricsQuestionsResult.status === 'fulfilled' && metricsQuestionsResult.value) {
            suggestedQuestions.functional_defect_metrics = metricsQuestionsResult.value[0] || "";
            // Also keep legacy format for backward compatibility
            suggestedQuestions.metricsQuestion = metricsQuestionsResult.value[0] || "";
          }
          if (chartQuestionsResult.status === 'fulfilled' && chartQuestionsResult.value) {
            suggestedQuestions.functional_defect_chart = chartQuestionsResult.value[0] || "";
            // Also keep legacy format for backward compatibility
            suggestedQuestions.chartQuestion = chartQuestionsResult.value[0] || "";
          }

          const questionCount = [
            suggestedQuestions.functional_defect_metrics,
            suggestedQuestions.functional_defect_chart,
          ].filter(q => typeof q === 'string' && q.length > 0).length;
          console.log(`[InsightsAPI] ✓ Generated 1 question per card for 2 functional cards: ${questionCount} questions (fresh data: ${!!rawData})`);
          break;
        }

        case "quality": {
          console.log(`[InsightsAPI] Generating code quality insights and questions...`);
          const analysisService = getCodeQualityAnalysisService();

          // Use same data source as card display (direct DB) for consistency
          // This ensures question generation sees the exact same data the card shows
          console.log(`[InsightsAPI] Fetching quality data via direct DB for ${safeProjectName}...`);
          const cqClientInsights = getCodeQualityMetricsClient();
          const qualityDataInsights = await cqClientInsights.getAllQualityDataOptimized(safeProjectName, 6);
          const dbMetrics = qualityDataInsights.metrics;
          const codeQualitySprintMetrics = qualityDataInsights.sprintMetrics;

          // Helper: treat "NA" strings as null for numeric fields
          const toNum = (v: any): number | null => (v === 'NA' || v === null || v === undefined) ? null : Number(v);
          const toStr = (v: any): string | null => (v === 'NA' || v === null || v === undefined) ? null : String(v);

          // Map DB data to the structure expected by question generation
          // Same field names as getCodeQuality() return — drop-in replacement
          const mcpMetrics = dbMetrics && !dbMetrics.error ? {
            reliabilityRating: toStr(dbMetrics.reliability_rating) || toStr(dbMetrics.w_reliability_rating) || null,
            maintainabilityRating: toStr(dbMetrics.maintainability_rating) || toStr(dbMetrics.w_maintainability_rating) || null,
            coverage: dbMetrics.code_coverage ? parseFloat(String(dbMetrics.code_coverage).replace('%', '')) : null,
            codeSmells: toNum(dbMetrics.code_smells),
            duplicatedLinesDensity: dbMetrics.duplicated_lines_density ? parseFloat(String(dbMetrics.duplicated_lines_density).replace('%', '')) : null,
            ncloc: toNum(dbMetrics.ncloc),
            bugs: toNum(dbMetrics.bugs),
            technicalDebt: toStr(dbMetrics.technical_debt),
            duplicatedLines: toNum(dbMetrics.duplicated_lines),
            duplicatedBlocks: toNum(dbMetrics.duplicated_blocks),
          } : null;

          console.log(`[InsightsAPI] Direct DB quality data:`, JSON.stringify(mcpMetrics));

          // Get latest sprint data for question generation
          const latestSprint = codeQualitySprintMetrics?.sprintMetrics?.[0];

          // Build rawData for question generation using direct DB data
          const rawData = codeQualitySprintMetrics && mcpMetrics ? {
            cmdb: null, // CMDB not needed for question generation
            qualityRating: mcpMetrics.reliabilityRating || 'Unknown',
            criticalDefects: latestSprint?.critical_vulnerabilities || 0,
            highDefects: latestSprint?.high_vulnerabilities || 0,
            blockerDefects: latestSprint?.blocker_vulnerabilities || 0,
            coverage: String(mcpMetrics.coverage ?? '0') + '%',
            reliabilityRating: mcpMetrics.reliabilityRating || undefined,
            maintainabilityRating: mcpMetrics.maintainabilityRating || undefined,
            technicalDebt: mcpMetrics.technicalDebt || undefined,
            codeSmells: mcpMetrics.codeSmells ?? undefined,
            duplicatedLinesPercent: mcpMetrics.duplicatedLinesDensity ? `${mcpMetrics.duplicatedLinesDensity}%` : undefined,
            sprintMetrics: codeQualitySprintMetrics.sprintMetrics || [],
          } : null;

          // Build extended data structures for data-driven questions (all 6 cards)
          const metricsExtendedData: CodeQualityMetricsExtendedData | null = rawData ? {
            application_name: safeProjectName,
            overall_quality_rating: rawData.qualityRating || 'Unknown',
            critical_vulnerabilities: rawData.criticalDefects || 0,
            high_vulnerabilities: rawData.highDefects || 0,
            blocker_defects: rawData.blockerDefects || 0,
            code_coverage: rawData.coverage || '0%',
            reliability_rating: rawData.reliabilityRating,
            maintainability_rating: rawData.maintainabilityRating,
            technical_debt: rawData.technicalDebt,
            code_smells: rawData.codeSmells,
            duplicated_lines_percent: rawData.duplicatedLinesPercent,
          } : null;

          const trendsExtendedData: CodeQualityTrendsExtendedData | null = rawData ? {
            application_name: safeProjectName,
            sprint_data: (rawData.sprintMetrics || []).map((row: any) => ({
              sprint_end_date: row.sprint_end_date || row.sprint_name || '',
              blocker: row.blocker_vulnerabilities || 0,
              critical: row.critical_vulnerabilities || 0,
              high: row.high_vulnerabilities || 0,
              others: row.others_vulnerabilities || 0,
            })),
          } : null;

          // Build data for additional cards (coverage, reliability, maintainability, duplication)
          // Using mcpMetrics (from direct DB — same source as card display)
          const coverageData: CodeCoverageData | undefined = rawData && mcpMetrics ? {
            application_name: safeProjectName,
            coverage_percent: String(mcpMetrics.coverage ?? '0'),
            target_percent: '80', // Default target
            lines_of_code: mcpMetrics.ncloc || 0,
            badge_status: (mcpMetrics.coverage ?? 0) >= 80 ? 'good' : (mcpMetrics.coverage ?? 0) >= 60 ? 'warning' : 'poor',
          } : undefined;

          // Compute reliability badge_status more intelligently:
          // - If reliabilityRating is 'A' OR bugs_count is 0 -> 'good'
          // - If reliabilityRating is 'B' -> 'warning'
          // - Otherwise -> 'poor'
          // This prevents showing 'poor' when there are actually 0 bugs
          const reliabilityBadgeStatus = (() => {
            if (!mcpMetrics) return 'poor';
            const rating = mcpMetrics.reliabilityRating;
            const bugs = mcpMetrics.bugs || 0;
            if (rating === 'A' || bugs === 0) return 'good';
            if (rating === 'B') return 'warning';
            return 'poor';
          })();

          const reliabilityData: CodeReliabilityData | undefined = rawData && mcpMetrics ? {
            application_name: safeProjectName,
            reliability_rating: mcpMetrics.reliabilityRating || 'Unknown',
            bugs_count: mcpMetrics.bugs || 0,
            badge_status: reliabilityBadgeStatus,
          } : undefined;

          const maintainabilityData: CodeMaintainabilityData | undefined = rawData && mcpMetrics ? {
            application_name: safeProjectName,
            maintainability_rating: mcpMetrics.maintainabilityRating || 'Unknown',
            technical_debt: mcpMetrics.technicalDebt || '0d',
            code_smells: mcpMetrics.codeSmells || 0,
            badge_status: mcpMetrics.maintainabilityRating === 'A' ? 'good' : mcpMetrics.maintainabilityRating === 'B' ? 'warning' : 'poor',
          } : undefined;

          const duplicationData: DuplicatedLinesData | undefined = rawData && mcpMetrics ? {
            application_name: safeProjectName,
            duplication_percent: String(mcpMetrics.duplicatedLinesDensity ?? 0),
            duplicated_lines: mcpMetrics.duplicatedLines || 0,
            duplicated_blocks: mcpMetrics.duplicatedBlocks || 0,
            badge_status: (Number(mcpMetrics.duplicatedLinesDensity) || 0) <= 3 ? 'good' : (Number(mcpMetrics.duplicatedLinesDensity) || 0) <= 10 ? 'warning' : 'poor',
          } : undefined;

          // Generate insights and data-driven card-specific questions for ALL 6 cards in parallel
          const [analysisResult, allQuestionsResult] = await Promise.allSettled([
            analysisService.analyzeCodeQuality(safeProjectName, timePeriod, model),
            // Generate data-driven questions for all 6 code quality cards
            metricsExtendedData
              ? generateAllCodeQualityCardQuestions(
                  metricsExtendedData,
                  trendsExtendedData || undefined,
                  coverageData,
                  reliabilityData,
                  maintainabilityData,
                  duplicationData
                )
              : Promise.resolve(null),
          ]);

          if (analysisResult.status === 'fulfilled') {
            top3Insights = analysisResult.value.top3Insights;
            console.log(`[InsightsAPI] ✓ Code quality insights generated: ${top3Insights?.insights?.map((i: any) => i.title).join(', ')}`);
          } else {
            console.error(`[InsightsAPI] ⚠️ Code quality analysis FAILED: ${analysisResult.reason?.message || analysisResult.reason}`);
          }

          // Extract data-driven card-specific questions for all 6 cards (1 question per card)
          if (allQuestionsResult.status === 'fulfilled' && allQuestionsResult.value) {
            const allQuestions = allQuestionsResult.value;
            // Card 1: Code Quality Metrics
            suggestedQuestions.code_quality_metrics = allQuestions?.code_quality_metrics?.[0] || "";
            suggestedQuestions.metricsQuestion = allQuestions?.code_quality_metrics?.[0] || "";
            // Card 2: Code Quality Chart/Trends
            suggestedQuestions.code_quality_chart = allQuestions?.code_quality_chart?.[0] || "";
            suggestedQuestions.chartQuestion = allQuestions?.code_quality_chart?.[0] || "";
            // Card 3: Code Coverage
            suggestedQuestions.code_coverage = allQuestions?.code_coverage?.[0] || "";
            // Card 4: Code Reliability
            suggestedQuestions.code_reliability = allQuestions?.code_reliability?.[0] || "";
            // Card 5: Code Maintainability
            suggestedQuestions.code_maintainability = allQuestions?.code_maintainability?.[0] || "";
            // Card 6: Duplicated Lines
            suggestedQuestions.code_duplication = allQuestions?.code_duplication?.[0] || "";
          }

          const questionCount = [
            suggestedQuestions.code_quality_metrics,
            suggestedQuestions.code_quality_chart,
            suggestedQuestions.code_coverage,
            suggestedQuestions.code_reliability,
            suggestedQuestions.code_maintainability,
            suggestedQuestions.code_duplication,
          ].filter(q => typeof q === 'string' && q.length > 0).length;
          console.log(`[InsightsAPI] ✓ Generated 1 question per card for 6 code quality cards: ${questionCount} questions (fresh data: ${!!rawData})`);
          break;
        }

        case "operational": {
          console.log(`[InsightsAPI] Generating operational insights and questions...`);
          const operationalService = getOperationalAnalysisService();

          // Fetch fresh data directly (no cache dependency)
          console.log(`[InsightsAPI] Fetching fresh operational data for ${safeProjectName}...`);
          const mcpClientO = await mastraMCPClient.getClient();
          const toolsMapO = await mcpClientO.getTools();
          const operationalRawData = await getOperationalMetrics(safeProjectName, toolsMapO);

          if (operationalRawData && !operationalRawData.error) {
            const dataFrame = operationalService.convertToDataFrame(operationalRawData, safeProjectName);

            // Build extended data structures for data-driven questions (all 6 cards)
            const operationalMetricsExtendedData: OperationalMetricsExtendedData = {
              application_name: safeProjectName,
              uptime_percent: operationalRawData.uptime_raw || 0,
              total_incidents: operationalRawData.total_incidents_30d || 0,
              p1_critical: operationalRawData.p1_critical || 0,
              p2_high: operationalRawData.p2_high || 0,
              mttr_minutes: operationalRawData.mttr_raw || 0,
              mtta_minutes: operationalRawData.mtta_raw || 0,
              system_status: operationalRawData.system_status || 'UNKNOWN',
              sla_target: 99.9, // Default SLA target
            };

            const operationalTrendsExtendedData: OperationalTrendsExtendedData = {
              application_name: safeProjectName,
              monthly_data: [], // Trend data not available from current MCP, uses fallback
              trend_direction: (operationalRawData.mttr_raw ?? 0) > 60 ? 'degrading' : 'stable',
              incident_trend: (operationalRawData.total_incidents_30d ?? 0) > 5 ? 'growing' : 'stable',
            };

            // Build data for additional cards (incidents, uptime, mttr/mtta, backup)
            const incidentsData: ProductionIncidentsData = {
              application_name: safeProjectName,
              total_incidents: operationalRawData.total_incidents_30d || 0,
              p1_critical: operationalRawData.p1_critical || 0,
              p2_high: operationalRawData.p2_high || 0,
              p3_medium: operationalRawData.p3_medium || 0,
              p4_low: operationalRawData.p4_low || 0,
              badge_status: (operationalRawData.p1_critical || 0) > 0 ? 'critical' : (operationalRawData.total_incidents_30d || 0) > 5 ? 'warning' : 'good',
            };

            const uptimeData: UptimeData = {
              application_name: safeProjectName,
              uptime_percent: operationalRawData.uptime_raw || 0,
              target_sla: 99.9,
              total_downtime_hours: operationalRawData.total_downtime_hours || 0,
              system_status: operationalRawData.system_status || 'UNKNOWN',
              badge_status: (operationalRawData.uptime_raw || 0) >= 99.9 ? 'good' : (operationalRawData.uptime_raw || 0) >= 99.5 ? 'warning' : 'critical',
            };

            const mttrMttaData: MttrMttaData = {
              application_name: safeProjectName,
              mttr_minutes: operationalRawData.mttr_raw || 0,
              mtta_minutes: operationalRawData.mtta_raw || 0,
              mttr_target: 15,
              mtta_target: 5,
              badge_status: (operationalRawData.mttr_raw || 0) <= 15 ? 'good' : (operationalRawData.mttr_raw || 0) <= 30 ? 'warning' : 'critical',
            };

            // Backup data - use defaults since MCP doesn't provide backup info
            const backupData: BackupStatusData = {
              application_name: safeProjectName,
              last_backup: 'Unknown',
              backup_frequency: 'Daily',
              success_rate_percent: 100,
              badge_status: 'good',
            };

            // Generate insights and data-driven card-specific questions for ALL 6 cards in parallel
            const [insightsResult, allQuestionsResult] = await Promise.allSettled([
              operationalService.generateTop3Insights(
                dataFrame,
                { user_email: user_email, session_id: '', userQuestion: query },
                model
              ),
              // Generate data-driven questions for all 6 operational cards
              generateAllOperationalCardQuestions(
                operationalMetricsExtendedData,
                operationalTrendsExtendedData,
                incidentsData,
                uptimeData,
                mttrMttaData,
                backupData
              ),
            ]);

            if (insightsResult.status === 'fulfilled') {
              top3Insights = insightsResult.value;
              console.log(`[InsightsAPI] ✓ Operational insights generated: ${top3Insights?.insights?.map((i: any) => i.title).join(', ')}`);
            } else {
              console.error(`[InsightsAPI] ⚠️ Operational insights FAILED: ${insightsResult.reason?.message || insightsResult.reason}`);
            }

            // Extract data-driven card-specific questions for all 6 cards (1 question per card)
            if (allQuestionsResult.status === 'fulfilled' && allQuestionsResult.value) {
              const allQuestions = allQuestionsResult.value;
              // Card 1: Operational Metrics
              suggestedQuestions.operational_metrics = allQuestions?.operational_metrics?.[0] || "";
              suggestedQuestions.metricsQuestion = allQuestions?.operational_metrics?.[0] || "";
              // Card 2: Operational Chart/Trends
              suggestedQuestions.operational_chart = allQuestions?.operational_chart?.[0] || "";
              suggestedQuestions.chartQuestion = allQuestions?.operational_chart?.[0] || "";
              // Card 3: Production Incidents
              suggestedQuestions.operational_incidents = allQuestions?.operational_incidents?.[0] || "";
              // Card 4: Uptime
              suggestedQuestions.operational_uptime = allQuestions?.operational_uptime?.[0] || "";
              // Card 5: MTTR/MTTA
              suggestedQuestions.operational_mttr_mtta = allQuestions?.operational_mttr_mtta?.[0] || "";
              // Card 6: Backup Status
              suggestedQuestions.operational_backup = allQuestions?.operational_backup?.[0] || "";
            }

            const questionCount = [
              suggestedQuestions.operational_metrics,
              suggestedQuestions.operational_chart,
              suggestedQuestions.operational_incidents,
              suggestedQuestions.operational_uptime,
              suggestedQuestions.operational_mttr_mtta,
              suggestedQuestions.operational_backup,
            ].filter(q => typeof q === 'string' && q.length > 0).length;
            console.log(`[InsightsAPI] ✓ Generated 1 question per card for 6 operational cards: ${questionCount} questions (fresh data: true)`);
          } else {
            console.log(`[InsightsAPI] ⚠️ No operational data found for ${safeProjectName}`);
          }
          break;
        }

        case "performance": {
          console.log(`[InsightsAPI] Generating performance insights and questions...`);
          const performanceAnalysisService = getPerformanceAnalysisService();

          // Fetch fresh data directly (no cache dependency)
          console.log(`[InsightsAPI] Fetching fresh performance data for ${safeProjectName}...`);
          const mcpClientP = await mastraMCPClient.getClient();
          const toolsMapP = await mcpClientP.getTools();
          const requestedDays = timePeriod * 30; // Convert sprints to days
          const [cmdbRawP, perfMetrics] = await Promise.all([
            getAppInfo(safeProjectName, toolsMapP),
            getPerformanceMetrics(safeProjectName, toolsMapP, requestedDays),
          ]);

          // Determine status values from performance metrics
          const perfStatusColor = perfMetrics.status_color || 'Green';
          const perfStatusValue = perfStatusColor === 'Red' ? 'CRITICAL' : perfStatusColor === 'Yellow' ? 'DEGRADED' : 'GOOD';
          const perfTrendDirection = perfMetrics.trendDirection || 'Stable';

          // Build rawData for question generation
          const performanceRawData = perfMetrics && !perfMetrics.error ? {
            cmdb: cmdbRawP,
            p95Latency: perfMetrics.p95_latency_ms,
            avgPageLoad: perfMetrics.avg_page_load_ms,
            statusColor: perfStatusColor,
            statusValue: perfStatusValue,
            trendDirection: perfTrendDirection,
          } : null;

          // Build extended data structures for data-driven questions
          const performanceMetricsExtendedData: PerformanceMetricsExtendedData | null = performanceRawData ? {
            application_name: safeProjectName,
            p95_latency_ms: performanceRawData.p95Latency || null,
            avg_page_load_ms: performanceRawData.avgPageLoad || null,
            status_value: performanceRawData.statusValue,
            status_color: performanceRawData.statusColor,
            trend_direction: performanceRawData.trendDirection,
            is_live_data: true,
            sla_target_ms: PERF_THRESHOLDS.apm.red, // SLA target from centralized thresholds
            sla_breach: (performanceRawData.p95Latency || 0) > PERF_THRESHOLDS.apm.red,
          } : null;

          // Build trend data for chart questions
          // Note: Data uses camelCase properties (avgLatencyMs, avgPageLoadMs) from PerformanceDataPoint interface
          const trendData = perfMetrics.trend_data || [];
          const trendPoints = trendData.map((dp: any) => ({
            label: dp.label || dp.month || '',
            value: dp.avgLatencyMs || dp.avgPageLoadMs || 0,
          }));
          const latencyValues = trendData.map((dp: any) => dp.avgLatencyMs || dp.avgPageLoadMs || 0).filter((v: number) => v > 0);
          const minLatency = latencyValues.length > 0 ? Math.min(...latencyValues) : 0;
          const maxLatency = latencyValues.length > 0 ? Math.max(...latencyValues) : 0;

          const performanceTrendExtendedData: PerformanceTrendExtendedData | null = performanceRawData ? {
            applicationName: safeProjectName,
            trendPoints,
            aggregationType: perfMetrics.aggregation_type || 'daily',
            totalDays: perfMetrics.total_days || requestedDays,
            avgLatency: performanceRawData.p95Latency || 0,
            minLatency,
            maxLatency,
            trendDirection: performanceRawData.trendDirection,
            is_volatile: maxLatency > 0 && minLatency > 0 ? (maxLatency / minLatency) > 2 : false,
            trend_change_pct: maxLatency > 0 && minLatency > 0 ? ((maxLatency - minLatency) / minLatency) * 100 : undefined,
          } : null;

          // Generate insights and data-driven card-specific questions in parallel
          const daysForAnalysis = Math.max(requestedDays, 120); // Minimum 120 days (4 months) for meaningful weekly analysis
          const [perfAnalysisResult, perfMetricsQuestionsResult, perfChartQuestionsResult] = await Promise.allSettled([
            performanceAnalysisService.analyzePerformance(safeProjectName, daysForAnalysis, model, query),
            // Generate data-driven questions for metrics card (array of 3 questions)
            performanceMetricsExtendedData
              ? generatePerformanceMetricsCardQuestions(performanceMetricsExtendedData)
              : Promise.resolve(null),
            // Generate data-driven questions for chart card (array of 3 questions)
            performanceTrendExtendedData
              ? generatePerformanceChartCardQuestions(performanceTrendExtendedData)
              : Promise.resolve(null),
          ]);

          if (perfAnalysisResult.status === 'fulfilled') {
            top3Insights = perfAnalysisResult.value.top3Insights;
            console.log(`[InsightsAPI] ✓ Performance insights generated: ${top3Insights?.insights?.map((i: any) => i.title).join(', ')}`);
          } else {
            console.error(`[InsightsAPI] ⚠️ Performance analysis FAILED: ${perfAnalysisResult.reason?.message || perfAnalysisResult.reason}`);
          }

          // Extract data-driven card-specific questions (1 question per card)
          if (perfMetricsQuestionsResult.status === 'fulfilled' && perfMetricsQuestionsResult.value) {
            suggestedQuestions.performance_metrics = perfMetricsQuestionsResult.value[0] || "";
            suggestedQuestions.metricsQuestion = perfMetricsQuestionsResult.value[0] || "";
          }
          if (perfChartQuestionsResult.status === 'fulfilled' && perfChartQuestionsResult.value) {
            suggestedQuestions.performance_chart = perfChartQuestionsResult.value[0] || "";
            suggestedQuestions.chartQuestion = perfChartQuestionsResult.value[0] || "";
          }

          const questionCount = [
            suggestedQuestions.performance_metrics,
            suggestedQuestions.performance_chart,
          ].filter(q => typeof q === 'string' && q.length > 0).length;
          console.log(`[InsightsAPI] ✓ Generated 1 question per card for 2 performance cards: ${questionCount} questions (fresh data: ${!!performanceRawData})`);
          break;
        }

        case "sprintdata": {
          console.log(`[InsightsAPI] Generating sprint data insights and questions...`);
          const sprintAnalysisService = getSprintDataAnalysisService();

          // Fetch fresh data directly (no cache dependency)
          console.log(`[InsightsAPI] Fetching fresh sprint data for ${safeProjectName}...`);
          const sprintData = await getSprintDataMetrics(safeProjectName);

          // Build rawData for question generation from sprint data
          const sprintRawData = sprintData && !sprintData.error ? {
            teamInfo: sprintData.teamInfo,
            currentSprint: sprintData.currentSprint?.sprint_name || 'Unknown',
            overallRanking: sprintData.ranking ? `${sprintData.ranking.rank}/${sprintData.ranking.total_teams}` : 'Unknown',
            rank: sprintData.ranking?.rank || 0,
            totalTeams: sprintData.ranking?.total_teams || 1,
            velocity: sprintData.currentSprint?.completed_work || 0,
            commitment: sprintData.currentSprint?.final_commitment || 0,
            completedPct: sprintData.currentSprint?.completed_pct || 0,
            velocityChange: sprintData.velocityTrend?.length >= 2
              ? (sprintData.velocityTrend[sprintData.velocityTrend.length - 1]?.completed_work || 0) - (sprintData.velocityTrend[sprintData.velocityTrend.length - 2]?.completed_work || 0)
              : 0,
            previousVelocity: sprintData.velocityTrend?.length >= 2
              ? sprintData.velocityTrend[sprintData.velocityTrend.length - 2]?.completed_work || 0
              : 0,
            avgVelocity: sprintData.velocityTrend?.length > 0
              ? Math.round(sprintData.velocityTrend.reduce((sum: number, s: any) => sum + (s.completed_work || 0), 0) / sprintData.velocityTrend.length)
              : 0,
            sprints: sprintData.velocityTrend?.map((v: any) => ({ name: v.sprint_name, points: v.completed_work })) || [],
            workDistribution: sprintData.workCategories || [],
          } : null;

          // Build extended data structures for data-driven questions
          const sprintMetricsExtendedData: SprintMetricsExtendedData | null = sprintRawData ? {
            application_name: safeProjectName,
            current_sprint: sprintRawData.currentSprint,
            velocity: sprintRawData.velocity,
            commitment: sprintRawData.commitment,
            completed: sprintRawData.velocity, // completed_work = velocity
            completed_pct: sprintRawData.completedPct,
            velocity_change_points: sprintRawData.velocityChange,
            velocity_change_pct: sprintRawData.previousVelocity > 0
              ? (sprintRawData.velocityChange / sprintRawData.previousVelocity) * 100
              : undefined,
            rank: sprintRawData.rank,
            total_teams: sprintRawData.totalTeams,
            work_distribution: sprintRawData.workDistribution.map((wc: any) => ({
              label: wc.category_code || wc.label,
              code: wc.category_code || wc.code,
              points: wc.total_points || wc.points,
            })),
          } : null;

          // Calculate velocity trend stats for chart questions
          const velocityValues = sprintRawData?.sprints.map((s: any) => s.points || 0) || [];
          const avgVelocity = velocityValues.length > 0
            ? velocityValues.reduce((a: number, b: number) => a + b, 0) / velocityValues.length
            : 0;
          const velocityStdDev = velocityValues.length > 1
            ? Math.sqrt(velocityValues.reduce((sum: number, v: number) => sum + Math.pow(v - avgVelocity, 2), 0) / velocityValues.length)
            : 0;
          const coefficientOfVariation = avgVelocity > 0 ? (velocityStdDev / avgVelocity) * 100 : 0;

          const sprintVelocityTrendExtendedData: SprintVelocityTrendExtendedData | null = sprintRawData ? {
            sprints: sprintRawData.sprints,
            latestVelocity: sprintRawData.velocity,
            previousVelocity: sprintRawData.previousVelocity,
            velocityChange: sprintRawData.velocityChange,
            avgVelocity: sprintRawData.avgVelocity,
            trend_direction: sprintRawData.velocityChange > 5 ? 'growing' : sprintRawData.velocityChange < -5 ? 'declining' : 'stable',
            is_volatile: coefficientOfVariation > 30,
            coefficient_of_variation: coefficientOfVariation,
          } : null;

          // Generate insights and data-driven card-specific questions in parallel
          const [sprintAnalysisResult, sprintMetricsQuestionsResult, sprintChartQuestionsResult] = await Promise.allSettled([
            sprintAnalysisService.analyzeSprintData(safeProjectName, model),
            // Generate data-driven questions for metrics card (array of 3 questions)
            sprintMetricsExtendedData
              ? generateSprintMetricsCardQuestions(sprintMetricsExtendedData)
              : Promise.resolve(null),
            // Generate data-driven questions for velocity chart card (array of 3 questions)
            sprintVelocityTrendExtendedData
              ? generateSprintVelocityChartCardQuestions(sprintVelocityTrendExtendedData)
              : Promise.resolve(null),
          ]);

          if (sprintAnalysisResult.status === 'fulfilled') {
            top3Insights = sprintAnalysisResult.value.top3Insights;
            console.log(`[InsightsAPI] ✓ Sprint data insights generated: ${top3Insights?.insights?.map((i: any) => i.title).join(', ')}`);
          } else {
            console.error(`[InsightsAPI] ⚠️ Sprint data analysis FAILED: ${sprintAnalysisResult.reason?.message || sprintAnalysisResult.reason}`);
          }

          // Extract data-driven card-specific questions (1 question per card)
          if (sprintMetricsQuestionsResult.status === 'fulfilled' && sprintMetricsQuestionsResult.value) {
            suggestedQuestions.sprint_metrics = sprintMetricsQuestionsResult.value[0] || "";
            suggestedQuestions.metricsQuestion = sprintMetricsQuestionsResult.value[0] || "";
          }
          if (sprintChartQuestionsResult.status === 'fulfilled' && sprintChartQuestionsResult.value) {
            suggestedQuestions.sprint_velocity_chart = sprintChartQuestionsResult.value[0] || "";
            suggestedQuestions.chartQuestion = sprintChartQuestionsResult.value[0] || "";
          }

          const questionCount = [
            suggestedQuestions.sprint_metrics,
            suggestedQuestions.sprint_velocity_chart,
          ].filter(q => typeof q === 'string' && q.length > 0).length;
          console.log(`[InsightsAPI] ✓ Generated 1 question per card for 2 sprint cards: ${questionCount} questions (fresh data: ${!!sprintRawData})`);
          break;
        }

        case "vulnerability": {
          console.log(`[InsightsAPI] Generating vulnerability insights and questions...`);
          const analysisService = getVulnerabilityAnalysisService();

          // NOTE: effectivePlatform, effectiveVulnType, effectiveHostedAt, effectiveSeverity, effectiveAging
          // are already populated above (before cache check) from stored filters for this user

          // ================================================================
          // HYBRID APPROACH: Card data (numbers) + liteMode (asset/app detail)
          // 1. Read card data from cache → exact numbers matching right-side dashboard
          // 2. Fetch liteMode=true → asset names, team names, backlog velocity
          // 3. Combine both into insights prompt
          // ================================================================
          let vulnData: VulnerabilityMetricsResult | null = null;
          let cardCacheData: VulnerabilityMetricsResult | null = null;
          let globalContext: { totalOpen: number; critical: number; high: number; medium: number; low: number; totalAssets: number } | undefined;

          // Step 1: Try to read card data from vulnerability card cache
          {
            const cardCacheKey = `${effectivePlatform}_${effectiveVulnType}_${effectiveHostedAt}_${effectiveSeverity}_${effectiveAging}`;
            try {
              const cardCacheResult = await cacheClient.get("vulnerability", cardCacheKey);
              if (cardCacheResult.hit && cardCacheResult.data?.rawData) {
                cardCacheData = cardCacheResult.data.rawData as VulnerabilityMetricsResult;
                console.log(`[InsightsAPI] ✓ Card cache HIT: ${cardCacheData?.summary?.totalOpen || 0} total vulns (key: ${cardCacheKey})`);
              } else {
                console.log(`[InsightsAPI] Card cache MISS (key: ${cardCacheKey}) — will fetch full card data`);
              }
            } catch (cacheErr: any) {
              console.warn(`[InsightsAPI] Card cache read failed: ${cacheErr.message}`);
            }
          }

          // Step 2: Fetch vulnerability data
          // Always need liteMode=true for asset/app detail (queries 28-38)
          // If cache miss, ALSO fetch liteMode=false (same queries as right-side cards) in parallel
          {
            const vulnClient = getVulnerabilityMetricsClient();

            // Fetch global context (unfiltered enterprise totals) in parallel — lightweight query
            const globalContextPromise = vulnClient.getGlobalVulnerabilityContext().catch((err: any) => {
              console.warn(`[InsightsAPI] ⚠️ Global context fetch failed (non-blocking): ${err.message}`);
              return undefined;
            });

            try {
              if (cardCacheData) {
                // Cache hit: only need liteMode=true for asset/app detail + global context
                console.log(`[InsightsAPI] ⚡ Card cache available — fetching liteMode + global context in parallel...`);
                const [liteResult, globalResult] = await Promise.allSettled([
                  withTimeoutLegacy(
                    vulnClient.getVulnerabilityMetrics(effectivePlatform, effectiveVulnType, true, effectiveHostedAt, effectiveSeverity, effectiveAging),
                    180000,
                    'Vulnerability metrics fetch (lite)'
                  ),
                  globalContextPromise,
                ]);
                if (liteResult.status === 'fulfilled') {
                  vulnData = liteResult.value;
                  console.log(`[InsightsAPI] ✓ Lite data fetched: ${vulnData?.summary?.totalOpen || 0} total vulnerabilities`);
                }
                if (globalResult.status === 'fulfilled' && globalResult.value) {
                  globalContext = globalResult.value;
                  console.log(`[InsightsAPI] ✓ Global context: ${globalContext.totalOpen} enterprise-wide vulns`);
                }
              } else {
                // Cache miss: fetch full card data + lite data + global context in parallel
                console.log(`[InsightsAPI] ⚡ Card cache miss — fetching full card data + lite data + global context in parallel...`);
                const [cardResult, liteResult, globalResult] = await Promise.allSettled([
                  withTimeoutLegacy(
                    vulnClient.getVulnerabilityMetrics(effectivePlatform, effectiveVulnType, false, effectiveHostedAt, effectiveSeverity, effectiveAging),
                    180000,
                    'Vulnerability metrics fetch (full card data)'
                  ),
                  withTimeoutLegacy(
                    vulnClient.getVulnerabilityMetrics(effectivePlatform, effectiveVulnType, true, effectiveHostedAt, effectiveSeverity, effectiveAging),
                    180000,
                    'Vulnerability metrics fetch (lite)'
                  ),
                  globalContextPromise,
                ]);

                if (cardResult.status === 'fulfilled') {
                  cardCacheData = cardResult.value;
                  console.log(`[InsightsAPI] ✓ Full card data fetched: ${cardCacheData?.summary?.totalOpen || 0} total vulnerabilities`);
                } else {
                  console.warn(`[InsightsAPI] ⚠️ Full card data fetch failed: ${cardResult.reason?.message || cardResult.reason}`);
                }

                if (liteResult.status === 'fulfilled') {
                  vulnData = liteResult.value;
                  console.log(`[InsightsAPI] ✓ Lite data fetched: ${vulnData?.summary?.totalOpen || 0} total vulnerabilities`);
                } else {
                  console.warn(`[InsightsAPI] ⚠️ Lite data fetch failed: ${liteResult.reason?.message || liteResult.reason}`);
                }

                if (globalResult.status === 'fulfilled' && globalResult.value) {
                  globalContext = globalResult.value;
                  console.log(`[InsightsAPI] ✓ Global context: ${globalContext.totalOpen} enterprise-wide vulns`);
                }

                // If full card data failed, use lite data as fallback (summary/aging use same queries)
                if (!cardCacheData && vulnData) {
                  cardCacheData = vulnData;
                  console.log(`[InsightsAPI] Using lite data as card data fallback (summary/aging identical)`);
                }

                // If both failed, return partial response
                if (!cardCacheData && !vulnData) {
                  console.error(`[InsightsAPI] ⚠️ Both data fetches FAILED — returning partial response`);
                  return c.json({
                    status: "partial",
                    message: "Vulnerability data fetch failed. Try loading the vulnerability card first to populate cache.",
                    cardType,
                    projectName: safeProjectName,
                    timePeriod,
                    top3Insights: {
                      insights: [],
                      generatedAt: new Date().toISOString(),
                      model,
                      error: "Data fetch failed - please try again or load the vulnerability card first"
                    },
                    suggestedQuestions: {
                      platformOverviewQuestion: "How should we prioritize security investments for this platform?",
                      summaryQuestion: "How should we prioritize remediation to maximize risk reduction?",
                      agingChartQuestion: "What's blocking remediation of aged critical vulnerabilities?",
                      locationChartQuestion: "Why do certain hosting locations have higher vulnerability concentrations?",
                      trendsChartQuestion: "How can we improve our fix rate to outpace new discoveries?"
                    },
                    duration_ms: Date.now() - startTime,
                    cached: false,
                    timeout: true,
                    timestamp: new Date().toISOString(),
                  });
                }

                // Ensure vulnData is set for question generation below
                if (!vulnData && cardCacheData) {
                  vulnData = cardCacheData;
                  console.log(`[InsightsAPI] Using card data for question generation (lite fetch unavailable)`);
                }
              }
            } catch (fetchError: any) {
              if (fetchError instanceof TimeoutError) {
                console.error(`[InsightsAPI] ⚠️ Vulnerability data fetch TIMED OUT after 180s`);
                return c.json({
                  status: "partial",
                  message: "Vulnerability data fetch timed out. Try loading the vulnerability card first to populate cache.",
                  cardType,
                  projectName: safeProjectName,
                  timePeriod,
                  top3Insights: {
                    insights: [],
                    generatedAt: new Date().toISOString(),
                    model,
                    error: "Data fetch timeout - please try again or load the vulnerability card first"
                  },
                  suggestedQuestions: {
                    platformOverviewQuestion: "How should we prioritize security investments for this platform?",
                    summaryQuestion: "How should we prioritize remediation to maximize risk reduction?",
                    agingChartQuestion: "What's blocking remediation of aged critical vulnerabilities?",
                    locationChartQuestion: "Why do certain hosting locations have higher vulnerability concentrations?",
                    trendsChartQuestion: "How can we improve our fix rate to outpace new discoveries?"
                  },
                  duration_ms: Date.now() - startTime,
                  cached: false,
                  timeout: true,
                  timestamp: new Date().toISOString(),
                });
              }
              throw fetchError;
            }
          }

          if (vulnData) {
            // Build extended data structures for data-driven questions (all 7 cards)
            const aged0to60Bucket = vulnData.agingBreakdown?.find((a: any) => a.label === "0-60 Days");
            const aged60to90Bucket = vulnData.agingBreakdown?.find((a: any) => a.label === "60-90 Days");
            const aged90PlusBucket = vulnData.agingBreakdown?.find((a: any) => a.label === "90+ Days");

            const vulnSummaryExtendedData: VulnerabilitySummaryExtendedData = {
              platform_name: vulnData.platformOverview?.platformName || safeProjectName,
              total_open: vulnData.summary?.totalOpen || 0,
              zero_day: vulnData.summary?.zeroDay || 0,
              critical: vulnData.summary?.severityBreakdown?.critical || 0,
              high: vulnData.summary?.severityBreakdown?.high || 0,
              medium: vulnData.summary?.severityBreakdown?.medium || 0,
              low: vulnData.summary?.severityBreakdown?.low || 0,
              trend_vs_last_month: vulnData.summary?.trendVsLastMonth || 0,
              trend_direction: (vulnData.summary?.trendDirection as "up" | "down" | "stable") || "stable",
              aged_90_plus_count: aged90PlusBucket?.total || 0,
            };

            // Build trends extended data
            const trendsData = (vulnData.trends || []).map((t: any) => ({
              month: t.period || t.month || '',
              critical_0_60: t.critical_0_60 || 0,
              critical_60_90: t.critical_60_90 || 0,
              critical_90_plus: t.critical_90_plus || 0,
              high_0_60: t.high_0_60 || 0,
              high_60_90: t.high_60_90 || 0,
              high_90_plus: t.high_90_plus || 0,
              medium_0_60: t.medium_0_60 || 0,
              medium_60_90: t.medium_60_90 || 0,
              medium_90_plus: t.medium_90_plus || 0,
              open_at_start: t.openAtStart ?? t.open_at_start ?? null,
              new_discovered: t.newDiscovered || t.new_discovered || 0,
              fixed_closed: t.fixedClosed || t.fixed_closed || 0,
              net_change: t.netChange || t.net_change || 0,
            }));
            const netChangeTotal = trendsData.reduce((sum: number, t: any) => sum + (t.net_change || 0), 0);
            const vulnTrendsExtendedData: VulnerabilityTrendsExtendedData = {
              platform_name: vulnData.platformOverview?.platformName || safeProjectName,
              trends: trendsData,
              overall_trend: netChangeTotal > 10 ? 'growing' : netChangeTotal < -10 ? 'reducing' : 'stable',
              net_change_total: netChangeTotal,
            };

            // Build location data for hosting location chart
            const vulnLocationData: VulnerabilityLocationData = {
              platform_name: vulnData.platformOverview?.platformName || safeProjectName,
              locations: (vulnData.vulnerabilitiesByLocation || []).map((loc: any) => ({
                location: loc.location || loc.name || 'Unknown',
                critical: loc.critical || 0,
                high: loc.high || 0,
                medium: loc.medium || 0,
                low: loc.low || 0,
                total: (loc.critical || 0) + (loc.high || 0) + (loc.medium || 0) + (loc.low || 0),
              })),
            };

            // Build aging data for aging chart and deep dive cards
            const vulnAgingData: VulnerabilityAgingData = {
              platform_name: vulnData.platformOverview?.platformName || safeProjectName,
              aging_0_60: {
                total: aged0to60Bucket?.total || 0,
                critical: aged0to60Bucket?.critical || 0,
                high: aged0to60Bucket?.high || 0,
                medium: aged0to60Bucket?.medium || 0,
                low: aged0to60Bucket?.low || 0,
                trend: "stable" as const,
                trend_percent: 0,
              },
              aging_60_90: {
                total: aged60to90Bucket?.total || 0,
                critical: aged60to90Bucket?.critical || 0,
                high: aged60to90Bucket?.high || 0,
                medium: aged60to90Bucket?.medium || 0,
                low: aged60to90Bucket?.low || 0,
                trend: "stable" as const,
                trend_percent: 0,
              },
              aging_90_plus: {
                total: aged90PlusBucket?.total || 0,
                critical: aged90PlusBucket?.critical || 0,
                high: aged90PlusBucket?.high || 0,
                medium: aged90PlusBucket?.medium || 0,
                low: aged90PlusBucket?.low || 0,
                trend: "stable" as const,
                trend_percent: 0,
              },
            };

            // Generate insights (always from card data) and data-driven questions for ALL 7 cards in parallel
            const insightFilters = { platform: effectivePlatform, vulnType: effectiveVulnType, hostedAt: effectiveHostedAt, severity: effectiveSeverity, aging: effectiveAging };
            const [vulnInsightsResult, allQuestionsResult] = await Promise.allSettled([
              analysisService.generateTop3InsightsFromCardData(cardCacheData!, vulnData, insightFilters, model, 120000, globalContext),
              // Generate data-driven questions for all 7 vulnerability cards
              generateAllVulnerabilityCardQuestions(
                vulnSummaryExtendedData,
                vulnTrendsExtendedData,
                vulnLocationData,
                vulnAgingData
              ),
            ]);

            if (vulnInsightsResult.status === 'fulfilled') {
              top3Insights = vulnInsightsResult.value;
              console.log(`[InsightsAPI] ✓ Vulnerability insights generated: ${top3Insights?.insights?.map((i: any) => i.title).join(', ')}`);
            } else {
              console.error(`[InsightsAPI] ⚠️ Vulnerability insights FAILED: ${vulnInsightsResult.reason?.message || vulnInsightsResult.reason}`);
            }

            // Extract data-driven card-specific questions for all 7 cards (1 question per card)
            if (allQuestionsResult.status === 'fulfilled' && allQuestionsResult.value) {
              const allQuestions = allQuestionsResult.value;
              // Card 1: Vulnerability Summary
              suggestedQuestions.vulnerability_summary = allQuestions.vulnerability_summary[0] || "";
              suggestedQuestions.summaryQuestion = allQuestions.vulnerability_summary[0] || "";
              // Card 2: Vulnerabilities by Hosting Location
              suggestedQuestions.vulnerability_location = allQuestions.vulnerability_location[0] || "";
              suggestedQuestions.locationChartQuestion = allQuestions.vulnerability_location[0] || "";
              // Card 3: Vulnerabilities by Aging
              suggestedQuestions.vulnerability_aging = allQuestions.vulnerability_aging[0] || "";
              suggestedQuestions.agingChartQuestion = allQuestions.vulnerability_aging[0] || "";
              // Card 4: Vulnerability Trends
              suggestedQuestions.vulnerability_trends = allQuestions.vulnerability_trends[0] || "";
              suggestedQuestions.trendsChartQuestion = allQuestions.vulnerability_trends[0] || "";
              // Card 5: Aging Deep Dive 0-60 days
              suggestedQuestions.vulnerability_aging_0_60 = allQuestions.vulnerability_aging_0_60[0] || "";
              // Card 6: Aging Deep Dive 60-90 days
              suggestedQuestions.vulnerability_aging_60_90 = allQuestions.vulnerability_aging_60_90[0] || "";
              // Card 7: Aging Deep Dive 90+ days
              suggestedQuestions.vulnerability_aging_90_plus = allQuestions.vulnerability_aging_90_plus[0] || "";
            }

            const questionCount = [
              suggestedQuestions.vulnerability_summary,
              suggestedQuestions.vulnerability_location,
              suggestedQuestions.vulnerability_aging,
              suggestedQuestions.vulnerability_trends,
              suggestedQuestions.vulnerability_aging_0_60,
              suggestedQuestions.vulnerability_aging_60_90,
              suggestedQuestions.vulnerability_aging_90_plus,
            ].filter(q => typeof q === 'string' && q.length > 0).length;
            console.log(`[InsightsAPI] ✓ Generated 1 question per card for 7 vulnerability cards: ${questionCount} questions`);
          } else {
            console.log(`[InsightsAPI] ⚠️ No vulnerability data found for ${safeProjectName}`);
          }
          break;
        }

        case "umbrella": {
          console.log(`[InsightsAPI] Generating umbrella insights and questions...`);
          const umbrellaService = getUmbrellaAnalysisService();

          // Fetch fresh data directly from PostgreSQL (no MCP tools needed)
          console.log(`[InsightsAPI] Fetching fresh umbrella data from DB...`);
          const umbrellaRawData = await getUmbrellaMetrics();

          if (umbrellaRawData && !umbrellaRawData.error) {
            const dataFrame = umbrellaService.convertToDataFrame(umbrellaRawData);

            // Build extended data structures for data-driven questions (all 7 cards)
            const kpiData: UmbrellaKpiData = {
              coverage_percent: umbrellaRawData.coverage_percent || 0,
              version_compliance_percent: umbrellaRawData.version_compliance_percent || 0,
              latest_client_version: umbrellaRawData.latest_client_version || "Unknown",
            };

            const footprintData: UmbrellaFootprintData = {
              total_endpoints: umbrellaRawData.total_endpoints || 0,
              installed_active: umbrellaRawData.active_endpoints || 0,
              not_installed: umbrellaRawData.not_installed || 0,
              windows_count: 0,
              macos_count: 0,
              linux_count: 0,
            };
            // Extract OS counts from os_distribution
            const osDist = umbrellaRawData.os_distribution || {};
            for (const [os, count] of Object.entries(osDist)) {
              const osLower = os.toLowerCase();
              if (osLower.includes("windows")) footprintData.windows_count += (count as number);
              else if (osLower.includes("mac")) footprintData.macos_count += (count as number);
              else if (osLower.includes("linux")) footprintData.linux_count += (count as number);
            }

            const complianceData: UmbrellaComplianceData = {
              compliant: umbrellaRawData.compliant_count || 0,
              ver_outdated: umbrellaRawData.outdated_count || 0,
              not_installed: umbrellaRawData.not_installed || 0,
              inactive: umbrellaRawData.inactive_endpoints || 0,
              decommissioned: 0,
              no_cmdb_match: 0,
            };

            const trendData: UmbrellaTrendData = {
              months: generateUmbrellaTrendData(umbrellaRawData).map((m: any) => ({
                month: m.x,
                coverage_percent: m.coverage,
                compliance_percent: m.compliance,
                endpoint_count: umbrellaRawData.total_endpoints || 0,
              })),
            };

            // Build non-compliant data
            const nonCompliantDevices = (umbrellaRawData.device_rows || []).filter(
              (d: any) => d.status !== "Encrypted"
            );
            const deptCounts: Record<string, number> = {};
            const osCounts: Record<string, number> = {};
            nonCompliantDevices.forEach((d: any) => {
              const os = d.os || "Unknown";
              osCounts[os] = (osCounts[os] || 0) + 1;
            });

            const noncompliantData: UmbrellaNoncompliantData = {
              total_non_compliant: nonCompliantDevices.length,
              top_departments: Object.entries(deptCounts).sort((a: any, b: any) => b[1] - a[1]).slice(0, 5).map(([dept, count]) => ({ dept, count: count as number })),
              top_os: Object.entries(osCounts).sort((a: any, b: any) => b[1] - a[1]).slice(0, 5).map(([os, count]) => ({ os, count: count as number })),
            };

            const securityData: UmbrellaSecurityData = {
              swg_coverage_percent: umbrellaRawData.swg_coverage_percent || 0,
              swg_endpoints: umbrellaRawData.swg_protected_endpoints || 0,
              protected_networks: umbrellaRawData.protected_networks || 0,
              active_block_lists: umbrellaRawData.dns_block_lists || 0,
              blocked_domains_7d: umbrellaRawData.blocked_domains_total || 0,
              security_categories: umbrellaRawData.security_categories_count || 0,
            };

            const threatData: UmbrellaThreatData = {
              total_blocked: umbrellaRawData.blocked_domains_total || 0,
              malicious_count: umbrellaRawData.malicious_count || 0,
              uncategorized_count: umbrellaRawData.uncategorized_count || 0,
              high_dga_count: umbrellaRawData.high_dga_domains || 0,
              top_categories: (umbrellaRawData.critical_categories_list || []).map((cat: string) => ({ category: cat, count: 0 })),
            };

            // Generate insights and questions in parallel
            const [insightsResult, allQuestionsResult] = await Promise.allSettled([
              umbrellaService.generateTop3Insights(
                dataFrame,
                { user_email: user_email, session_id: '', userQuestion: query },
                model
              ),
              generateAllUmbrellaCardQuestions(
                kpiData,
                footprintData,
                complianceData,
                trendData,
                noncompliantData,
                securityData,
                threatData
              ),
            ]);

            if (insightsResult.status === 'fulfilled') {
              top3Insights = insightsResult.value;
              console.log(`[InsightsAPI] ✓ Umbrella insights generated: ${top3Insights?.insights?.map((i: any) => i.title).join(', ')}`);
            } else {
              console.error(`[InsightsAPI] ⚠️ Umbrella insights FAILED: ${insightsResult.reason?.message || insightsResult.reason}`);
            }

            // Extract suggested questions for all 7 cards
            if (allQuestionsResult.status === 'fulfilled' && allQuestionsResult.value) {
              const allQuestions = allQuestionsResult.value;
              suggestedQuestions.umbrella_kpi_strip = allQuestions?.umbrella_kpi_strip?.[0] || "";
              suggestedQuestions.umbrella_endpoint_footprint = allQuestions?.umbrella_endpoint_footprint?.[0] || "";
              suggestedQuestions.umbrella_compliance_summary = allQuestions?.umbrella_compliance_summary?.[0] || "";
              suggestedQuestions.umbrella_trend_chart = allQuestions?.umbrella_trend_chart?.[0] || "";
              suggestedQuestions.umbrella_noncompliant_table = allQuestions?.umbrella_noncompliant_table?.[0] || "";
              suggestedQuestions.umbrella_security_posture = allQuestions?.umbrella_security_posture?.[0] || "";
              suggestedQuestions.umbrella_threat_intelligence = allQuestions?.umbrella_threat_intelligence?.[0] || "";
            }

            const questionCount = [
              suggestedQuestions.umbrella_kpi_strip,
              suggestedQuestions.umbrella_endpoint_footprint,
              suggestedQuestions.umbrella_compliance_summary,
              suggestedQuestions.umbrella_trend_chart,
              suggestedQuestions.umbrella_noncompliant_table,
              suggestedQuestions.umbrella_security_posture,
              suggestedQuestions.umbrella_threat_intelligence,
            ].filter(q => typeof q === 'string' && q.length > 0).length;
            console.log(`[InsightsAPI] ✓ Generated 1 question per card for 7 umbrella cards: ${questionCount} questions`);
          } else {
            console.log(`[InsightsAPI] ⚠️ No umbrella data available`);
          }
          break;
        }

        case "sentinelone": {
          console.log(`[InsightsAPI] Generating sentinelone insights and questions...`);
          // SentinelOne is org-wide — fetch metrics from PostgreSQL directly
          const s1RawData = await getSentinelOneMetrics();
          if (!(s1RawData as any).error) {
            const s1Data = s1RawData as SentinelOneMetricsResult;
            const { generateSentinelOneCardQuestions } = await import("../utils/sentineloneQuestionGeneration");
            const s1Questions = generateSentinelOneCardQuestions(s1Data);
            Object.assign(suggestedQuestions, s1Questions);

            top3Insights = {
              insights: [
                `SentinelOne endpoint coverage is at ${s1Data.compliance_summary.coverage_pct.toFixed(1)}% across ${s1Data.compliance_summary.total_cmdb_workstations} CMDB workstations.`,
                `Version compliance is ${s1Data.compliance_summary.version_compliance_pct.toFixed(1)}% — ${s1Data.compliance_summary.count_version_outdated} endpoints have outdated agents.`,
                s1Data.threat_summary.infected_agents > 0
                  ? `${s1Data.threat_summary.infected_agents} infected endpoint(s) detected — immediate attention required.`
                  : `No infected endpoints detected. ${s1Data.compliance_summary.count_not_installed} workstations still need SentinelOne installed.`,
              ],
              generatedAt: new Date().toISOString(),
              model,
            };
          }
          break;
        }

        case "silverfort": {
          console.log(`[InsightsAPI] Generating silverfort insights...`);
          const sfRawData = await getSilverfortMetrics();
          if (!(sfRawData as any).error) {
            top3Insights = {
              insights: [
                `Silverfort protection coverage is at ${sfRawData.protection_pct.toFixed(1)}% — ${sfRawData.protected_count} of ${sfRawData.total_service_accounts} service accounts have MFA/Block policy.`,
                `${sfRawData.unprotected_count} service accounts are unprotected. ${sfRawData.highly_privileged_count} are highly privileged and need immediate MFA enrollment.`,
                sfRawData.total_open_incidents > 0
                  ? `${sfRawData.total_open_incidents} open security incidents (${sfRawData.incidents_critical} critical, ${sfRawData.incidents_high} high) — Kerberoasting and Brute Force are the top attack types.`
                  : `No active security incidents. ${sfRawData.category_dormant} dormant accounts should be reviewed for decommission.`,
              ],
              generatedAt: new Date().toISOString(),
              model,
            };
          }
          break;
        }

        default:
          return c.json({
            status: "error",
            message: `Unsupported card type: ${cardType}`,
            supported_types: ["functional", "quality", "operational", "performance", "sprintdata", "vulnerability", "umbrella", "sentinelone", "silverfort"],
            timestamp: new Date().toISOString(),
          }, 400);
      }

      const duration = Date.now() - startTime;
      console.log(`[InsightsAPI] ✓ Insights and questions generation completed in ${duration}ms`);

      // ================================================================
      // CACHE STORE: Store generated insights and questions in cache
      // ================================================================
      const cacheData = {
        top3Insights: top3Insights || {
          insights: [],
          generatedAt: new Date().toISOString(),
          model,
        },
        suggestedQuestions: Object.keys(suggestedQuestions).length > 0 ? suggestedQuestions : null,
        generatedAt: new Date().toISOString(),
        model,
      };

      // Fire-and-forget cache store
      cacheClient.set("insights", insightsCacheKey, cacheData).then(() => {
        console.log(`[InsightsAPI] ✅ CACHE STORED: Insights for ${cardType}:${safeProjectName}`);
      }).catch((err: any) => {
        console.error(`[InsightsAPI] ⚠️ Failed to cache insights: ${err.message}`);
      });

      console.log(`[InsightsAPI] ========================================\n`);

      return c.json({
        status: "success",
        cardType,
        projectName: safeProjectName,
        timePeriod,
        top3Insights: cacheData.top3Insights,
        suggestedQuestions: cacheData.suggestedQuestions,
        duration_ms: duration,
        cached: false,
        timestamp: new Date().toISOString(),
      });

    } catch (err: any) {
      const duration = Date.now() - startTime;
      console.error(`\n[InsightsAPI] ========================================`);
      console.error(`[InsightsAPI] ❌ ERROR in /v1/insights`);
      console.error(`[InsightsAPI] Project: ${projectName}, CardType: ${cardType}`);
      console.error(`[InsightsAPI] Error: ${err?.message || String(err)}`);
      console.error(`[InsightsAPI] Stack: ${err?.stack || 'No stack trace'}`);
      console.error(`[InsightsAPI] ========================================\n`);

      return c.json({
        status: "error",
        message: err?.message || String(err),
        cardType,
        projectName,
        duration_ms: duration,
        timestamp: new Date().toISOString(),
      }, 500);
    }
  }
);

// ====================================================================
// DEBUG: Cache Status Endpoint
// ====================================================================
cardsAPI.get(
  "/cache/status",
  describeRoute({
    tags: ["Debug"],
    summary: "Get cache status and statistics",
    description: `
**Debugging endpoint for monitoring card cache health and statistics.**

## Features
- No authentication required (debug/monitoring endpoint)
- Returns cache statistics (hit rate, total entries, etc.)
- Check specific cache entries via query parameters
- Monitor cache performance and TTL compliance

## Query Parameters (Optional)
- \`cardType\`: Card type to check (e.g., "performance", "functional")
- \`projectName\`: Project name to check (e.g., "CMDM", "CPTK")

## Response
- **stats**: Overall cache statistics (total entries, hit rate, etc.)
- **specificEntry**: Details for requested cardType + projectName (if provided)
  - \`hit\`: Boolean (cache hit or miss)
  - \`age\`: Age in seconds since cache entry was created
  - \`hasData\`: Boolean (entry contains data)
  - \`dataSize\`: Size of cached data in bytes
  - \`cacheKey\`: Full cache key used

## Use Cases
- Monitor cache hit rate over time
- Verify cache TTL compliance (24 hours)
- Debug cache invalidation issues
- Performance analysis

## Example
\`\`\`bash
# Get overall cache stats
GET /cards/cache/status

# Check specific cache entry
GET /cards/cache/status?cardType=performance&projectName=CMDM
\`\`\`
    `,
  }),
  async (c) => {
    try {
      const cacheClient = getCardCacheClient();
      const stats = await cacheClient.getStats();

      // Get query params for specific cache lookup
      const cardType = c.req.query("cardType");
      const projectName = c.req.query("projectName");

      let specificEntry = null;
      if (cardType && projectName) {
        const cacheResult = await cacheClient.get(cardType, projectName);
        specificEntry = {
          cardType,
          projectName,
          hit: cacheResult.hit,
          cacheKey: cacheResult.cacheKey,
          age: cacheResult.age,
          hasData: !!cacheResult.data,
          dataSize: cacheResult.data ? JSON.stringify(cacheResult.data).length : 0,
        };
      }

      return c.json({
        status: "success",
        stats,
        specificEntry,
        timestamp: new Date().toISOString(),
      });
    } catch (err: any) {
      return c.json({
        status: "error",
        message: err.message,
        timestamp: new Date().toISOString(),
      }, 500);
    }
  }
);

// ====================================================================
// CACHE MANAGEMENT ENDPOINTS
// ====================================================================

/**
 * POST /cache/invalidate - Invalidate cache for a specific card/project
 * Used to force refresh of cached data (e.g., after updating cache format)
 * BUG-10 FIX: Admin-only permission check to prevent restricted users from
 * invalidating cache entries they shouldn't access.
 */
// H2 FIX: Zod validation schema for cache invalidation
const CacheInvalidateSchema = z.object({
  cardType: z.string().min(1, "cardType is required"),
  projectName: z.string().min(1, "projectName is required"),
  user_role: z.string().optional().default("SSO_AnnotetPulse_Admin"),
});

cardsAPI.post("/cache/invalidate", extractJWTUser(), zValidator("json", CacheInvalidateSchema), async (c) => {
  try {
    const body = await c.req.valid("json");
    const { cardType, projectName, user_role } = body as { cardType: string; projectName: string; user_role: string };

    // BUG-10 FIX: Check that the user has admin role before allowing cache invalidation
    const jwtUser = c.get("jwtUser");
    const cachePermissions = await resolvePermissions(
      jwtUser?.groups, jwtUser?.email, user_role
    );
    // Only allow if user has all MCP servers (admin) or gate is disabled
    if (cachePermissions.gateActive && cachePermissions.allowedMcpServers.length < 8) {
      console.log(`[PermissionGate] DENIED cache/invalidate: role=${cachePermissions.resolvedRole}, allowed=[${cachePermissions.allowedMcpServers.join(",")}]`);
      return c.json({
        status: "error",
        error: "permission_denied",
        message: "Cache invalidation requires admin role.",
        timestamp: new Date().toISOString(),
      }, 403);
    }

    const cacheClient = getCardCacheClient();
    const result = await cacheClient.invalidate(cardType, projectName);

    console.log(`[CardsAPI] Cache invalidated: ${cardType}:${projectName} - success=${result}`);

    if (!result) {
      return c.json({
        status: "error",
        message: `Cache invalidation failed for ${cardType}:${projectName} (DELETE may have been denied)`,
        cardType,
        projectName,
        timestamp: new Date().toISOString(),
      }, 500);
    }

    return c.json({
      status: "success",
      message: `Cache invalidated for ${cardType}:${projectName}`,
      cardType,
      projectName,
      timestamp: new Date().toISOString(),
    });
  } catch (err: any) {
    console.error(`[CardsAPI] Cache invalidation error: ${err.message}`);
    return c.json({
      status: "error",
      message: err.message,
    }, 500);
  }
});

/**
 * GET /cache/status - Get cache statistics
 * H3 FIX: Added extractJWTUser() middleware and admin-only permission check
 */
cardsAPI.get("/cache/status", extractJWTUser(), async (c) => {
  try {
    // H3 FIX: Add admin-only check for cache status
    const jwtUser = c.get("jwtUser");
    const statusPermissions = await resolvePermissions(
      jwtUser?.groups, jwtUser?.email, undefined
    );
    if (statusPermissions.gateActive && statusPermissions.allowedMcpServers.length < 8) {
      return c.json({
        status: "error",
        error: "permission_denied",
        message: "Cache status requires admin role.",
        timestamp: new Date().toISOString(),
      }, 403);
    }

    const cacheClient = getCardCacheClient();
    const stats = await cacheClient.getStats();

    return c.json({
      status: "success",
      cache: stats,
      timestamp: new Date().toISOString(),
    });
  } catch (err: any) {
    return c.json({
      status: "error",
      message: err.message,
    }, 500);
  }
});

// ====================================================================
// DYNATRACE ENDPOINTS
// ====================================================================

/**
 * POST /dynatrace/logs - Query Dynatrace logs
 */
cardsAPI.post("/dynatrace/logs", async (c) => {
  try {
    const body = await c.req.json();
    const { service_name, log_level, limit = 100 } = body;

    console.log(`[CardsAPI] Dynatrace logs query: service=${service_name}, level=${log_level}, limit=${limit}`);

    const client = await mastraMCPClient.getClient();
    const toolsMap = await client.getTools();
    const tool = toolsMap["demo_dynatrace_query_dynatrace_logs"];

    if (!tool) {
      return c.json({
        status: "error",
        errorMsg: "Dynatrace logs tool not available"
      }, 503);
    }

    const result = await executeMCPToolWithTimeout(
      "demo_dynatrace_query_dynatrace_logs",
      tool.execute({
        context: { input_data: { service_name, log_level, limit } }
      })
    );

    return c.json(result);
  } catch (err: any) {
    console.error(`[CardsAPI] Dynatrace logs error: ${err.message}`);
    return c.json({
      status: "error",
      errorMsg: err.message
    }, 500);
  }
});

/**
 * POST /dynatrace/metrics - Query Dynatrace metrics
 */
cardsAPI.post("/dynatrace/metrics", async (c) => {
  try {
    const body = await c.req.json();
    const { service_name, metric_name, limit = 100 } = body;

    console.log(`[CardsAPI] Dynatrace metrics query: service=${service_name}, metric=${metric_name}, limit=${limit}`);

    const client = await mastraMCPClient.getClient();
    const toolsMap = await client.getTools();
    const tool = toolsMap["demo_dynatrace_query_dynatrace_metrics"];

    if (!tool) {
      return c.json({
        status: "error",
        errorMsg: "Dynatrace metrics tool not available"
      }, 503);
    }

    const result = await executeMCPToolWithTimeout(
      "demo_dynatrace_query_dynatrace_metrics",
      tool.execute({
        context: { input_data: { service_name, metric_name, limit } }
      })
    );

    return c.json(result);
  } catch (err: any) {
    console.error(`[CardsAPI] Dynatrace metrics error: ${err.message}`);
    return c.json({
      status: "error",
      errorMsg: err.message
    }, 500);
  }
});

// ====================================================================
// EXPORT
// ====================================================================
export default cardsAPI;
