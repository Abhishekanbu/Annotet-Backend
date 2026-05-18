/**
 * Card Context Types
 * ==================
 * Types for storing and retrieving card context for follow-up questions.
 *
 * The card context is stored in the `metadata` JSON field of the `user_sessions` table.
 * This allows follow-up questions to access the data from previously generated cards.
 */

import { z } from "zod/v4";

// Card types supported by the system
export type CardType =
  | 'performance'
  | 'functional'
  | 'quality'        // Includes SonarQube + Snyk (code quality + code security)
  | 'operational'
  | 'sprintdata'
  | 'vulnerability'
  | 'umbrella'       // Cisco Umbrella DNS Security (org-wide, no project name)
  | 'sentinelone'    // SentinelOne EDR (org-wide, no project name)
  | 'silverfort'     // Silverfort Identity Security (org-wide, no project name)
  | 'jira_data'      // Raw Jira tables (direct Postgres)
  | 'servicenow_data' // Raw ServiceNow tables (direct Postgres)
  | 'application_info'
  | 'all'
  | 'dashboard';

// Zod schema for runtime validation of CardType
export const CardTypeSchema = z.enum([
  'performance',
  'functional',
  'quality',       // Includes SonarQube + Snyk (code quality + code security)
  'operational',
  'sprintdata',
  'vulnerability',
  'umbrella',      // Cisco Umbrella DNS Security (org-wide, no project name)
  'sentinelone',   // SentinelOne EDR (org-wide, no project name)
  'silverfort',    // Silverfort Identity Security (org-wide, no project name)
  'jira_data',     // Raw Jira tables (direct Postgres)
  'servicenow_data', // Raw ServiceNow tables (direct Postgres)
  'application_info',
  'all',
  'dashboard',
]);

// Tool result from MCP tool call
export interface ToolResult {
  toolName: string;
  result: any;
  executionTimeMs?: number;
}

// Raw data extracted from card for LLM consumption
export interface CardRawData {
  /** FULL raw JSON response from card API (for complete context) */
  rawResponse?: any;
  /** Array of rows (like pandas dataframe) - for LLM analysis */
  dataframe?: any[];
  /** Chart configuration and data points */
  chartData?: {
    type: string;
    data: any[];
    config?: Record<string, any>;
  };
  /** Table rows and headers */
  tableData?: {
    headers: string[];
    rows: any[];
  };
  /** Key-value metrics */
  metrics?: Record<string, any>;
}

// UI rendering hints for the card
export interface CardUIHints {
  title?: string; // Optional - not all cards have title at uiCard level
  contentType?: 'chart' | 'table' | 'metric-list' | 'multi-field-two-column' | string; // Optional
  primaryMetric?: {
    label: string;
    value: string;
    valueColor?: string;
  };
  [key: string]: any; // Allow additional properties
}

/**
 * CardContext - Complete context for a generated card
 *
 * This is stored in session metadata and used for follow-up questions.
 */
export interface CardContext {
  /** UUID for this card (generated on creation) */
  cardId: string;
  /** Type of card (performance, functional, quality, etc.) */
  cardType: CardType;
  /** Project name (e.g., "cmdm", "sfdc") */
  projectName: string;
  /** Time period in days (e.g., 30) or string (e.g., "NA") */
  timePeriod: number | string;
  /** ISO timestamp when card was generated */
  generatedAt: string;

  /** Raw data from database queries (for LLM consumption) */
  rawData: CardRawData;

  /** Tools used to generate this card */
  toolsUsed: string[];
  /** Results from tool calls (optional - may be truncated for size) */
  toolResults?: ToolResult[];

  /** UI rendering hints */
  uiCard: CardUIHints;

  // ========================================================================
  // OPTIMIZATION: Access tracking for intelligent card eviction
  // ========================================================================
  // OPTIONAL fields (backward compatible - undefined if not set)
  // Used for smart eviction when session metadata exceeds size limits

  /** ISO timestamp of last access (updated on follow-up questions) */
  lastAccessedAt?: string;
  /** Number of times this card was used in follow-up questions */
  accessCount?: number;
  /** Cached size in bytes for quick eviction decisions */
  sizeBytes?: number;
}

/**
 * SessionMetadata - Extended metadata structure for user_sessions table
 *
 * The `metadata` field in `annotetreporting.user_sessions` stores this structure.
 */
export interface SessionMetadata {
  /** Tool results from workflow execution (existing field) */
  tools?: Array<{
    toolName: string;
    toolData: any;
  }>;
  /** Card contexts for follow-up questions (new field) */
  cards?: CardContext[];
}

/**
 * Dataframe representation for LLM consumption
 * Similar to pandas DataFrame structure
 */
export interface Dataframe {
  /** Array of row objects */
  data: any[];
  /** Column names */
  columns: string[];
  /** Metadata about the dataframe */
  metadata: {
    projectName: string;
    timePeriod: number;
    cardType: CardType;
    rowCount?: number;
    truncated?: boolean; // Flag indicating if data was truncated
  };
}

// Constants for size limits
export const MAX_CARD_SIZE_BYTES = 100 * 1024; // 100KB per card
export const MAX_DATAFRAME_ROWS = 500; // Max rows to store
export const MAX_CARDS_PER_SESSION = 10; // Max cards stored per session (eviction kicks in)
export const MAX_PROMPT_SIZE_CHARS = 50000; // 50KB prompt size limit

// ============================================================================
// CONTEXT LIMITS (Decoupled: card context vs conversation history)
// ============================================================================
/** Max card contexts injected into follow-up question prompts */
export const MAX_CARDS_FOR_FOLLOWUP = 2;
/** Max conversation turns fetched from session history for LLM context */
export const MAX_CHAT_HISTORY_TURNS = 4;

// Alias kept for any callsites that reference MAX_CONTEXT_ITEMS directly (card limit)
export const MAX_CONTEXT_ITEMS = MAX_CARDS_FOR_FOLLOWUP;

/**
 * Follow-up question metrics for monitoring
 */
export interface FollowupMetrics {
  totalFollowups: number;
  cacheHits: number;
  errors: number;
  avgResponseTimeMs: number;
  byCardType: Record<string, number>;
  byProjectName: Record<string, number>;
  promptSizeExceeded: number;
}

// =============================================================================
// ZOD SCHEMAS FOR RUNTIME VALIDATION
// =============================================================================

/**
 * Runtime validation schemas for SessionMetadata and CardContext.
 * Used to validate data retrieved from database before use.
 */

export const CardRawDataSchema = z.object({
  rawResponse: z.any().optional(),
  dataframe: z.array(z.any()).optional(),
  chartData: z
    .object({
      type: z.string(),
      data: z.array(z.any()),
      config: z.record(z.string(), z.any()).optional(),
    })
    .optional(),
  tableData: z
    .object({
      headers: z.array(z.string()),
      rows: z.array(z.any()),
    })
    .optional(),
  metrics: z.record(z.string(), z.any()).optional(),
});

export const CardUIHintsSchema = z.object({
  title: z.string().optional(), // Optional - not all cards have title at uiCard level
  contentType: z.string().optional(), // Optional - cards may have contentType at block level
  primaryMetric: z
    .object({
      label: z.string(),
      value: z.string(),
      valueColor: z.string().optional(),
    })
    .optional(),
}).passthrough(); // Allow additional properties

export const ToolResultSchema = z.object({
  toolName: z.string(),
  result: z.any(),
  executionTimeMs: z.number().optional(),
});

export const CardContextSchema = z.object({
  cardId: z.string(),
  cardType: CardTypeSchema,
  projectName: z.string(),
  timePeriod: z.union([z.number(), z.string()]), // Can be number OR string (e.g., "NA", "30d")
  generatedAt: z.string(),
  rawData: CardRawDataSchema,
  toolsUsed: z.array(z.string()),
  toolResults: z.array(ToolResultSchema).optional(),
  uiCard: CardUIHintsSchema,
  // OPTIMIZATION: Access tracking fields (optional, backward compatible)
  lastAccessedAt: z.string().optional(),
  accessCount: z.number().optional(),
  sizeBytes: z.number().optional(),
});

export const SessionMetadataSchema = z.object({
  tools: z
    .array(
      z.object({
        toolName: z.string(),
        toolData: z.any(),
      })
    )
    .optional(),
  cards: z.array(CardContextSchema).optional(),
});
