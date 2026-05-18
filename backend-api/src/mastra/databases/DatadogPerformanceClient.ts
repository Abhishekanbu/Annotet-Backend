/**
 * DatadogPerformanceClient - Direct DB queries for Datadog performance metrics
 *
 * Replaces MCP/LLM SQL generation with optimized, deterministic queries.
 * Performance: 10-25x faster than MCP+LLM approach.
 *
 * Table: public.application_performance_metrics
 * - source = 'DATADOG'
 * - metric_type: 'service_latency' (APM), 'page_load_time' (RUM primary), 'page_latency_time' (RUM FCP, stored but not used in aggregations)
 * - app_identifier: 'service:name' (APM) or UUID (RUM)
 */

import { PostgresBaseClient } from "./PostgresBaseClient";
import { getSharedPoolManager, type SharedPoolManager } from "./SharedPoolManager";
import {
  type ProjectMappingConfig,
  type ProjectMappingEntry,
  parseProjectMapping,
} from "../types/projectMapping";
import { PERF_THRESHOLDS } from "../constants/thresholds";

interface DailyLatencyRow {
  date: string;
  avg_latency_ms: string;
  p95_latency_ms: string;
  average_load_ms: string;
  avg_rps: string;  // Combined requests per second (backward compat)
  avg_page_rps: string;  // RPS from RUM pages only
  avg_service_rps: string;  // RPS from APM services only
}

// RUM + APM combined row with clear type indicator
interface RumApmDailyRow {
  app_identifier: string;
  data_type: "APM" | "RUM";
  metric_type: string;
  date: string;
  avg_latency_ms: string;
  p95_latency_ms: string;
  max_latency_ms: string;
  data_points: string;
}

interface ComprehensiveDailyRow {
  date: string;
  service_count: string;
  avg_latency_ms: string;
  median_latency_ms: string;
  p95_latency_ms: string;
  max_latency_ms: string;
  min_latency_ms: string;
  average_load_ms: string;
  avg_rps: string;
  avg_page_rps: string;
  avg_service_rps: string;
  avg_error_rate: string;
}

interface WeeklyTrendRow {
  week_start: string;
  days_with_data: string;
  service_count: string;
  avg_latency_ms: string;
  stddev_latency_ms: string;
  avg_page_load_ms: string;  // RUM page load time (for apps without APM)
  avg_rps: string;
  avg_page_rps: string;  // RPS from RUM pages only
  avg_service_rps: string;  // RPS from APM services only
  total_requests: string;
  avg_error_rate: string;
}

interface PerServiceRow {
  app_identifier: string;
  data_points: string;
  avg_latency_ms: string;
  max_latency_ms: string;
  avg_rps: string;
}

interface LatencyTrendResult {
  format: "table";
  headers: string[];
  rows: DailyLatencyRow[];
  metadata: {
    projectName: string;
    apmServices: string[];
    rumIds: string[];  // Changed from rumId: string | null to rumIds: string[] for multi-UUID support
    queryDays: number;
    rowCount: number;
  };
}

// RUM + APM combined result (like server's UNION ALL pattern)
interface RumApmTrendResult {
  format: "table";
  headers: string[];
  apmRows: RumApmDailyRow[];
  rumRows: RumApmDailyRow[];
  combinedRows: RumApmDailyRow[]; // All rows sorted by date
  metadata: {
    projectName: string;
    apmServices: string[];
    rumIds: string[];  // Changed from rumId: string | null to rumIds: string[] for multi-UUID support
    queryDays: number;
    apmRowCount: number;
    rumRowCount: number;
  };
}

interface ComprehensiveTrendResult {
  format: "table";
  headers: string[];
  rows: ComprehensiveDailyRow[];
  weeklyTrend: WeeklyTrendRow[];
  perServiceBreakdown: PerServiceRow[];
  metadata: {
    projectName: string;
    apmServices: string[];
    rumIds: string[];  // Changed from rumId: string | null to rumIds: string[] for multi-UUID support
    queryDays: number;
    rowCount: number;
  };
}

export class DatadogPerformanceClient extends PostgresBaseClient {
  // FIX H1: Use SharedPoolManager for thread-safe projectMapping initialization
  private sharedManager: SharedPoolManager;

  constructor() {
    // Use DATA_DB_* credentials for public schema (datadog data)
    // Falls back to DB_* for backwards compatibility
    super({
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT),
      user: process.env.DATA_DB_USER || process.env.DB_USER,
      password: process.env.DATA_DB_PASSWORD || process.env.DB_PASSWORD,
      database: process.env.DB_NAME,
    });
    this.sharedManager = getSharedPoolManager();
  }

  /**
   * FIX H1: Thread-safe project name resolution using SharedPoolManager
   */
  private async resolveProjectNameAsync(projectName: string): Promise<string | null> {
    return this.sharedManager.resolveProjectName(projectName);
  }

  /**
   * Get Datadog identifiers (APM services and RUM IDs) for a project
   * RUM IDs can be comma-separated (e.g., ASO has 3 UUIDs, RCO CA has 2 UUIDs)
   * FIX H1: Now async to use thread-safe SharedPoolManager
   *
   * FALLBACK: If no explicit identifiers found, tries pattern matching in DB
   */
  private async getDatadogIdentifiersAsync(
    projectName: string
  ): Promise<{ apmServices: string[]; rumIds: string[]; usedFallback?: boolean }> {
    const { projectMapping } = await this.sharedManager.getProjectMapping();

    const canonicalName = await this.resolveProjectNameAsync(projectName);
    if (!canonicalName || !projectMapping) {
      console.warn(`Project not found in mapping: ${projectName}`);
      // Try pattern matching fallback
      return this.tryPatternMatchFallback(projectName);
    }

    const mapping = projectMapping[canonicalName];
    if (!mapping) {
      // Try pattern matching fallback
      return this.tryPatternMatchFallback(projectName);
    }

    // Parse APM services (comma-separated, prefix with "service:")
    const apmServices: string[] = [];
    if (mapping.datadog_apm) {
      const services = mapping.datadog_apm.split(",").map((s) => s.trim());
      for (const svc of services) {
        if (svc) {
          // Add both with and without 'service:' prefix for matching
          apmServices.push(`service:${svc}`.toLowerCase());
        }
      }
    }

    // Parse RUM IDs (comma-separated UUIDs, same pattern as APM)
    // This fixes the multi-UUID bug for ASO (3 UUIDs), RCO CA (2 UUIDs), etc.
    const rumIds: string[] = [];
    if (mapping.datadog_rum) {
      const ids = mapping.datadog_rum.split(",").map((s) => s.trim());
      for (const id of ids) {
        if (id) {
          rumIds.push(id.toLowerCase());
        }
      }
    }

    // Many ingestion pipelines store `app_identifier` as the canonical project
    // slug (e.g. "helios-checkout") for BOTH service_latency and page_load_time
    // rows — not as `service:...` or RUM UUIDs. Include the slug in BOTH
    // parameter arrays so the SQL ANY() clauses match real DB rows.
    const slug = canonicalName.toLowerCase().trim();
    if (slug) {
      if (!apmServices.includes(slug)) {
        apmServices.push(slug);
      }
      if (!rumIds.includes(slug)) {
        rumIds.push(slug);
      }
    }

    // If no explicit identifiers found, try pattern matching fallback
    if (apmServices.length === 0 && rumIds.length === 0) {
      console.log(`[DatadogPerformanceClient] No explicit identifiers for ${projectName}, trying pattern match fallback...`);
      return this.tryPatternMatchFallback(canonicalName);
    }

    return { apmServices, rumIds };
  }

  /**
   * FALLBACK: Try to find matching services/apps using pattern matching
   *
   * Pattern strategy:
   * - Uses project name AND all synonyms from projectMapping
   * - "aem-corp" → searches for %aem%corp%, %aem-corp%, %demo%aem%corp%
   * - "bookfairs ca" → searches for %bookfairs%ca%, %bookfairsca%, %canada%toolkit%, etc.
   *
   * SECURITY: SQL Injection Prevention
   * ===================================
   * This method is SAFE from SQL injection attacks because:
   * 1. All patterns are passed via parameterized queries ($1, $2, $3, etc.)
   * 2. PostgreSQL parameterization prevents SQL execution from user input
   * 3. LIKE wildcards are escaped by escapeSqlLike() for pattern safety
   * 4. Result set limited to 50 rows (DoS protection)
   *
   * Example query execution:
   *   const query = "SELECT * FROM table WHERE col ILIKE $1 OR col ILIKE $2";
   *   await client.query(query, [pattern1, pattern2]);  // ✅ Safe
   *
   * Even if user input contains SQL: "'; DROP TABLE users--"
   * - It becomes a literal string in the LIKE pattern
   * - Cannot execute as SQL due to parameterization
   * - PostgreSQL treats it as data, not code
   *
   * @param projectName - User-provided project name (untrusted input)
   * @returns APM services and RUM IDs matching the pattern
   */
  private async tryPatternMatchFallback(
    projectName: string
  ): Promise<{ apmServices: string[]; rumIds: string[]; usedFallback: boolean }> {
    await this.ensureConnection();

    // Get synonyms from projectMapping for this project
    const { projectMapping } = await this.sharedManager.getProjectMapping();
    const mapping = projectMapping?.[projectName];
    const synonyms = mapping?.synonyms || [];

    // Generate patterns from project name AND all synonyms
    let patterns: string[] = [];
    patterns.push(...this.generateSearchPatterns(projectName));
    for (const synonym of synonyms) {
      patterns.push(...this.generateSearchPatterns(synonym));
    }

    // Remove duplicates
    patterns = [...new Set(patterns)];

    console.log(`[DatadogPerformanceClient] Pattern fallback for "${projectName}" using ${patterns.length} patterns from synonyms: ${synonyms.slice(0, 3).join(", ")}${synonyms.length > 3 ? "..." : ""}`);

    if (patterns.length === 0) {
      return { apmServices: [], rumIds: [], usedFallback: true };
    }

    const client = await this.pool.connect();
    try {
      // Build ILIKE conditions for each pattern
      const conditions = patterns.map((_, i) => `app_identifier ILIKE $${i + 1}`).join(" OR ");

      const query = `
        SELECT DISTINCT app_identifier
        FROM public.application_performance_metrics
        WHERE source = 'DATADOG'
          AND (${conditions})
        ORDER BY app_identifier
        LIMIT 50
      `;

      const result = await client.query(query, patterns);

      const apmServices: string[] = [];
      const rumIds: string[] = [];

      for (const row of result.rows) {
        const appId = String(row.app_identifier).toLowerCase();
        // Check if it's a UUID (RUM) or service name (APM)
        if (appId.match(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)) {
          rumIds.push(appId);
        } else if (appId.startsWith("service:")) {
          apmServices.push(appId);
        }
      }

      if (apmServices.length > 0 || rumIds.length > 0) {
        console.log(`[DatadogPerformanceClient] Pattern fallback found: APM=${apmServices.length}, RUM=${rumIds.length} for "${projectName}"`);
      } else {
        console.log(`[DatadogPerformanceClient] Pattern fallback found no matches for "${projectName}" with patterns: ${patterns.join(", ")}`);
      }

      return { apmServices, rumIds, usedFallback: true };
    } finally {
      client.release();
    }
  }

  /**
   * Escape SQL LIKE special characters to prevent pattern injection
   *
   * SECURITY NOTE: SQL Injection Protection
   * ========================================
   * This method escapes LIKE wildcards (%, _, \) to prevent pattern injection attacks.
   *
   * However, SQL injection is ALREADY PREVENTED by parameterized queries:
   * - All patterns are passed via PostgreSQL parameterized queries ($1, $2, etc.)
   * - Example: client.query(query, [patterns]) - NOT string concatenation
   * - Even malicious input like "'; DROP TABLE--" cannot execute as SQL
   *
   * This escaping is defense-in-depth for LIKE pattern safety, not SQL injection prevention.
   *
   * Characters escaped: % (any sequence), _ (single char), \ (escape)
   *
   * @param input - User-provided project name
   * @returns Escaped string safe for LIKE patterns
   *
   * @example
   * escapeSqlLike("test_project%")  // Returns: "test\_project\%"
   * escapeSqlLike("admin'; DROP--") // Returns: "admin'; DROP--" (safe via parameterization)
   */
  private escapeSqlLike(input: string): string {
    return input.replace(/[%_\\]/g, '\\$&');
  }

  /**
   * Generate SQL ILIKE patterns from project name
   *
   * Dynamic pattern generation (no hardcoding):
   * - "aem-corp" → ["%aem-corp%", "%aem%corp%"]
   * - "bookfairs ca" → ["%bookfairs%ca%", "%book%fairs%ca%"]
   * - "nwri" → ["%nwri%"]
   */
  // BUG FIX #11: Optimized pattern generation - limit to 3 most effective patterns
  private generateSearchPatterns(projectName: string): string[] {
    const patterns: string[] = [];

    // FIX: Validate input length to prevent DoS and memory issues
    const MAX_PATTERN_INPUT_LENGTH = 100;
    let inputName = projectName;
    if (inputName.length > MAX_PATTERN_INPUT_LENGTH) {
      console.warn(`[DatadogPerformanceClient] Pattern input too long (${inputName.length}), truncating to ${MAX_PATTERN_INPUT_LENGTH}`);
      inputName = inputName.substring(0, MAX_PATTERN_INPUT_LENGTH);
    }

    // Escape SQL LIKE special characters before pattern generation
    const escaped = this.escapeSqlLike(inputName.toLowerCase().trim());

    // Pattern 1: Exact name with spaces/hyphens replaced by wildcards (most effective)
    // "aem-corp" → "%aem%corp%", "bookfairs ca" → "%bookfairs%ca%"
    patterns.push(`%${escaped.replace(/[\s-]+/g, "%")}%`);

    // Pattern 2: Keep original with wildcards (for exact substring match)
    // "aem-corp" → "%aem-corp%"
    if (escaped.includes("-") || escaped.includes(" ")) {
      patterns.push(`%${escaped}%`);
    }

    // Pattern 3: Only split very long single words (8+ chars)
    // This reduces pattern explosion while still handling edge cases
    const words = escaped.split(/[\s-]+/);
    if (words.length === 1 && words[0] && words[0].length >= 8) {
      const word = words[0];
      const mid = Math.floor(word.length / 2);
      patterns.push(`%${word.substring(0, mid)}%${word.substring(mid)}%`);
    }

    // Remove duplicates and limit to 3 patterns max
    return [...new Set(patterns)].slice(0, 3);
  }

  /**
   * Get daily latency trend for a project over N days
   *
   * Returns data in format compatible with calculate_trend.ts:
   * { rows: [{ date, avg_latency_ms, average_load_ms }], headers, format }
   */
  async getDailyLatencyTrend(
    projectName: string,
    days: number = 60
  ): Promise<LatencyTrendResult> {
    await this.ensureConnection();

    // FIX H1: Use async version for thread-safe project mapping access
    const { apmServices, rumIds } = await this.getDatadogIdentifiersAsync(projectName);

    if (apmServices.length === 0 && rumIds.length === 0) {
      console.warn(`No Datadog identifiers found for project: ${projectName}`);
      return {
        format: "table",
        headers: ["date", "avg_latency_ms", "average_load_ms"],
        rows: [],
        metadata: {
          projectName,
          apmServices: [],
          rumIds: [],
          queryDays: days,
          rowCount: 0,
        },
      };
    }

    // Build optimized query
    // Q20: Best performing query from variations tested
    // FIX: Use ANY() for RUM IDs to support multi-UUID projects (ASO, RCO CA)
    // FIX: Use parameterized query to prevent SQL injection
    // ENHANCED: Added avg_rps (requests_per_second) for performance card display
    const query = `
      WITH dbase AS (
        SELECT *
        FROM public.application_performance_metrics
        WHERE source = 'DATADOG'
          AND recorded_at >= NOW() - make_interval(days => $3)
          AND (
            (metric_type = 'service_latency' AND LOWER(app_identifier) = ANY($1::text[]))
            OR (metric_type IN ('page_load_time', 'page_latency_time') AND LOWER(app_identifier) = ANY($2::text[]))
            OR (metric_type = 'requests_per_second' AND (LOWER(app_identifier) = ANY($1::text[]) OR LOWER(app_identifier) = ANY($2::text[])))
          )
      )
      SELECT
        TO_CHAR(DATE(b.recorded_at), 'YYYY-MM-DD') AS date,
        ROUND(CAST(AVG(CASE WHEN b.metric_type = 'service_latency' THEN b.value_ms END) AS NUMERIC), 2)::TEXT AS avg_latency_ms,
        -- APM P95: Use pre-aggregated P95 (percentile=95 column), fallback to AVG
        COALESCE(
          ROUND(CAST(AVG(CASE WHEN b.metric_type = 'service_latency' AND b.percentile = 95 THEN b.value_ms END) AS NUMERIC), 2),
          ROUND(CAST(AVG(CASE WHEN b.metric_type = 'service_latency' THEN b.value_ms END) AS NUMERIC), 2)
        )::TEXT AS p95_latency_ms,
        -- RUM P95: Simple daily AVG of page_load_time (matching server OVERALL_AVERAGE)
        COALESCE(
          ROUND(CAST(AVG(CASE WHEN b.metric_type = 'page_load_time' AND b.percentile = 95 THEN b.value_ms END) AS NUMERIC), 2),
          ROUND(CAST(AVG(CASE WHEN b.metric_type = 'page_load_time' THEN b.value_ms END) AS NUMERIC), 2)
        )::TEXT AS average_load_ms,
        ROUND(CAST(AVG(CASE WHEN b.metric_type = 'requests_per_second' THEN b.value_reqs END) AS NUMERIC), 2)::TEXT AS avg_rps,
        ROUND(CAST(AVG(CASE WHEN b.metric_type = 'requests_per_second' AND LOWER(b.app_identifier) = ANY($2::text[]) THEN b.value_reqs END) AS NUMERIC), 2)::TEXT AS avg_page_rps,
        ROUND(CAST(AVG(CASE WHEN b.metric_type = 'requests_per_second' AND LOWER(b.app_identifier) = ANY($1::text[]) THEN b.value_reqs END) AS NUMERIC), 2)::TEXT AS avg_service_rps
      FROM dbase b
      GROUP BY DATE(b.recorded_at)
      ORDER BY date DESC
      LIMIT 5000
    `;

    const client = await this.pool.connect();
    try {
      console.log(
        `[DatadogPerformanceClient] Querying for ${projectName}: APM=${apmServices.join(",")}, RUM=${rumIds.join(",")}`
      );

      const result = await client.query(query, [apmServices, rumIds, days]);

      const rows: DailyLatencyRow[] = result.rows.map((row) => ({
        date: row.date,
        avg_latency_ms: row.avg_latency_ms || "",
        p95_latency_ms: row.p95_latency_ms || "",
        average_load_ms: row.average_load_ms || "",
        avg_rps: row.avg_rps || "",
        avg_page_rps: row.avg_page_rps || "",
        avg_service_rps: row.avg_service_rps || "",
      }));

      console.log(
        `[DatadogPerformanceClient] Query returned ${rows.length} rows for ${projectName}`
      );

      return {
        format: "table",
        headers: ["date", "avg_latency_ms", "p95_latency_ms", "average_load_ms", "avg_rps", "avg_page_rps", "avg_service_rps"],
        rows,
        metadata: {
          projectName,
          apmServices,
          rumIds,
          queryDays: days,
          rowCount: rows.length,
        },
      };
    } finally {
      client.release();
    }
  }

  /**
   * Get RUM + APM daily trend separately (like server's UNION ALL pattern)
   * Returns both data types with clear identifiers for each service/app
   */
  async getRumApmDailyTrend(
    projectName: string,
    days: number = 60
  ): Promise<RumApmTrendResult> {
    await this.ensureConnection();

    // FIX H1: Use async version for thread-safe project mapping access
    const { apmServices, rumIds } = await this.getDatadogIdentifiersAsync(projectName);

    if (apmServices.length === 0 && rumIds.length === 0) {
      console.warn(`No Datadog identifiers found for project: ${projectName}`);
      return {
        format: "table",
        headers: ["app_identifier", "data_type", "metric_type", "date", "avg_latency_ms", "p95_latency_ms", "max_latency_ms", "data_points"],
        apmRows: [],
        rumRows: [],
        combinedRows: [],
        metadata: {
          projectName,
          apmServices: [],
          rumIds: [],
          queryDays: days,
          apmRowCount: 0,
          rumRowCount: 0,
        },
      };
    }

    const client = await this.pool.connect();
    try {
      console.log(
        `[DatadogPerformanceClient] RUM+APM query for ${projectName}: APM=${apmServices.length} services, RUM=${rumIds.length} UUIDs`
      );

      // APM Query (Backend services)
      // FIX: Use pre-aggregated P95 (percentile=95 column) instead of PERCENTILE_CONT (P95-of-P95s)
      const apmQuery = `
        SELECT
          app_identifier,
          'APM' as data_type,
          metric_type,
          TO_CHAR(DATE(recorded_at), 'YYYY-MM-DD') as date,
          ROUND(AVG(value_ms)::numeric, 2)::TEXT as avg_latency_ms,
          COALESCE(
            ROUND(AVG(CASE WHEN percentile = 95 THEN value_ms END)::numeric, 2),
            ROUND(AVG(value_ms)::numeric, 2)
          )::TEXT as p95_latency_ms,
          ROUND(MAX(value_ms)::numeric, 2)::TEXT as max_latency_ms,
          COUNT(*)::TEXT as data_points
        FROM public.application_performance_metrics
        WHERE source = 'DATADOG'
          AND metric_type = 'service_latency'
          AND LOWER(app_identifier) = ANY($1::text[])
          AND recorded_at >= NOW() - make_interval(days => $2)
        GROUP BY app_identifier, metric_type, DATE(recorded_at)
        ORDER BY date DESC, app_identifier
      `;

      // RUM Query (Frontend metrics)
      // FIX: Use pre-aggregated P95 (percentile=95 column) instead of PERCENTILE_CONT (P95-of-P95s)
      const rumQuery = `
        SELECT
          app_identifier,
          'RUM' as data_type,
          metric_type,
          TO_CHAR(DATE(recorded_at), 'YYYY-MM-DD') as date,
          ROUND(AVG(value_ms)::numeric, 2)::TEXT as avg_latency_ms,
          COALESCE(
            ROUND(AVG(CASE WHEN percentile = 95 THEN value_ms END)::numeric, 2),
            ROUND(AVG(value_ms)::numeric, 2)
          )::TEXT as p95_latency_ms,
          ROUND(MAX(value_ms)::numeric, 2)::TEXT as max_latency_ms,
          COUNT(*)::TEXT as data_points
        FROM public.application_performance_metrics
        WHERE source = 'DATADOG'
          AND metric_type IN ('page_load_time', 'page_latency_time')
          AND LOWER(app_identifier) = ANY($1::text[])
          AND recorded_at >= NOW() - make_interval(days => $2)
        GROUP BY app_identifier, metric_type, DATE(recorded_at)
        ORDER BY date DESC, metric_type
      `;

      // Execute queries in parallel
      const [apmResult, rumResult] = await Promise.all([
        apmServices.length > 0 ? client.query(apmQuery, [apmServices, days]) : Promise.resolve({ rows: [] }),
        rumIds.length > 0 ? client.query(rumQuery, [rumIds, days]) : Promise.resolve({ rows: [] }),
      ]);

      const mapRow = (row: Record<string, unknown>): RumApmDailyRow => ({
        app_identifier: String(row.app_identifier || ""),
        data_type: row.data_type as "APM" | "RUM",
        metric_type: String(row.metric_type || ""),
        date: String(row.date || ""),
        avg_latency_ms: String(row.avg_latency_ms || ""),
        p95_latency_ms: String(row.p95_latency_ms || ""),
        max_latency_ms: String(row.max_latency_ms || ""),
        data_points: String(row.data_points || "0"),
      });

      const apmRows = apmResult.rows.map(mapRow);
      const rumRows = rumResult.rows.map(mapRow);

      // Combined and sorted by date
      const combinedRows = [...apmRows, ...rumRows].sort((a, b) =>
        b.date.localeCompare(a.date) || a.data_type.localeCompare(b.data_type)
      );

      console.log(
        `[DatadogPerformanceClient] RUM+APM query returned: APM=${apmRows.length}, RUM=${rumRows.length}`
      );

      return {
        format: "table",
        headers: ["app_identifier", "data_type", "metric_type", "date", "avg_latency_ms", "p95_latency_ms", "max_latency_ms", "data_points"],
        apmRows,
        rumRows,
        combinedRows,
        metadata: {
          projectName,
          apmServices,
          rumIds,
          queryDays: days,
          apmRowCount: apmRows.length,
          rumRowCount: rumRows.length,
        },
      };
    } finally {
      client.release();
    }
  }

  /**
   * Get COMPREHENSIVE daily trend with ALL metrics for full trend analysis
   * Includes: avg, median, p95, max, min latency, RPS, error rate
   */
  async getComprehensiveDailyTrend(
    projectName: string,
    days: number = 60
  ): Promise<ComprehensiveTrendResult> {
    await this.ensureConnection();

    // FIX H1: Use async version for thread-safe project mapping access
    const { apmServices, rumIds } = await this.getDatadogIdentifiersAsync(projectName);

    if (apmServices.length === 0 && rumIds.length === 0) {
      console.warn(`No Datadog identifiers found for project: ${projectName}`);
      return this.emptyComprehensiveResult(projectName, days);
    }

    const client = await this.pool.connect();
    try {
      console.log(
        `[DatadogPerformanceClient] Comprehensive query for ${projectName}: APM=${apmServices.join(",")}, RUM=${rumIds.join(",")}`
      );

      // Q10: Comprehensive daily query with all metrics
      // FIX: Use ANY() for RUM IDs to support multi-UUID projects (ASO, RCO CA)
      // FIX: Use parameterized query to prevent SQL injection
      const dailyQuery = `
        WITH base AS (
          SELECT *
          FROM public.application_performance_metrics
          WHERE source = 'DATADOG'
            AND (
              (metric_type IN ('service_latency', 'error_rate') AND LOWER(app_identifier) = ANY($1::text[]))
              OR (metric_type IN ('page_load_time', 'page_latency_time') AND LOWER(app_identifier) = ANY($2::text[]))
              OR (metric_type = 'requests_per_second' AND (LOWER(app_identifier) = ANY($1::text[]) OR LOWER(app_identifier) = ANY($2::text[])))
            )
            AND recorded_at >= NOW() - make_interval(days => $3)
        ),
        -- Per-page P95 load time (deduplicated: latest per day+page)
        page_p95 AS (
          SELECT DISTINCT ON (DATE(recorded_at), page_path)
            DATE(recorded_at) AS day, page_path, value_ms AS p95_ms
          FROM base
          WHERE metric_type = 'page_load_time' AND percentile = 95
          ORDER BY DATE(recorded_at), page_path, recorded_at DESC
        ),
        -- Per-page RPS (deduplicated: latest per day+page)
        page_rps AS (
          SELECT DISTINCT ON (DATE(recorded_at), page_path)
            DATE(recorded_at) AS day, page_path, value_reqs AS rps
          FROM base
          WHERE metric_type = 'requests_per_second' AND LOWER(app_identifier) = ANY($2::text[])
          ORDER BY DATE(recorded_at), page_path, recorded_at DESC
        ),
        -- Traffic-weighted P95 per day: sum(p95 * rps) / sum(rps)
        weighted_daily AS (
          SELECT
            p.day,
            CASE WHEN SUM(COALESCE(r.rps, 0)) > 0
              THEN ROUND((SUM(p.p95_ms * COALESCE(r.rps, 0)) / SUM(COALESCE(r.rps, 0)))::numeric, 2)
              ELSE ROUND(AVG(p.p95_ms)::numeric, 2)
            END AS weighted_p95_load_ms
          FROM page_p95 p
          LEFT JOIN page_rps r ON r.day = p.day AND r.page_path = p.page_path
          GROUP BY p.day
        )
        SELECT
          TO_CHAR(DATE(b.recorded_at), 'YYYY-MM-DD') as date,
          COUNT(DISTINCT b.app_identifier)::TEXT as service_count,
          ROUND(AVG(CASE WHEN b.metric_type = 'service_latency' THEN b.value_ms END)::numeric, 2)::TEXT as avg_latency_ms,
          ROUND(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY CASE WHEN b.metric_type = 'service_latency' THEN b.value_ms END)::numeric, 2)::TEXT as median_latency_ms,
          -- FIX: Use pre-aggregated P95 (percentile=95 column) instead of PERCENTILE_CONT (P95-of-P95s)
          COALESCE(
            ROUND(AVG(CASE WHEN b.metric_type = 'service_latency' AND b.percentile = 95 THEN b.value_ms END)::numeric, 2),
            ROUND(AVG(CASE WHEN b.metric_type = 'service_latency' THEN b.value_ms END)::numeric, 2)
          )::TEXT as p95_latency_ms,
          ROUND(MAX(CASE WHEN b.metric_type = 'service_latency' THEN b.value_ms END)::numeric, 2)::TEXT as max_latency_ms,
          ROUND(MIN(CASE WHEN b.metric_type = 'service_latency' THEN b.value_ms END)::numeric, 2)::TEXT as min_latency_ms,
          COALESCE(w.weighted_p95_load_ms::TEXT, '') as average_load_ms,
          ROUND(AVG(CASE WHEN b.metric_type = 'requests_per_second' THEN b.value_reqs END)::numeric, 2)::TEXT as avg_rps,
          ROUND(AVG(CASE WHEN b.metric_type = 'requests_per_second' AND LOWER(b.app_identifier) = ANY($2::text[]) THEN b.value_reqs END)::numeric, 2)::TEXT as avg_page_rps,
          ROUND(AVG(CASE WHEN b.metric_type = 'requests_per_second' AND LOWER(b.app_identifier) = ANY($1::text[]) THEN b.value_reqs END)::numeric, 2)::TEXT as avg_service_rps,
          ROUND(AVG(CASE WHEN b.metric_type = 'error_rate' THEN b.value_rate END)::numeric, 4)::TEXT as avg_error_rate
        FROM base b
        LEFT JOIN weighted_daily w ON w.day = DATE(b.recorded_at)
        GROUP BY DATE(b.recorded_at), w.weighted_p95_load_ms
        ORDER BY date DESC
      `;

      // Q11: Weekly aggregation
      // FIX: Use parameterized query to prevent SQL injection
      // FIX: Include RUM page_load_time data for apps without APM (e.g., NWRI)
      // FIX: Explicit metric_type→identifier mapping (matches daily query pattern) for correct RPS/error_rate
      const weeklyQuery = `
        WITH wbase AS (
          SELECT *
          FROM public.application_performance_metrics
          WHERE source = 'DATADOG'
            AND (
              (metric_type IN ('service_latency', 'error_rate') AND LOWER(app_identifier) = ANY($1::text[]))
              OR (metric_type IN ('page_load_time', 'page_latency_time') AND LOWER(app_identifier) = ANY($2::text[]))
              OR (metric_type = 'requests_per_second' AND (LOWER(app_identifier) = ANY($1::text[]) OR LOWER(app_identifier) = ANY($2::text[])))
            )
            AND recorded_at >= NOW() - make_interval(days => $3)
        ),
        -- Per-page P95 load time per week (deduplicated: latest per week+page)
        wk_page_p95 AS (
          SELECT DISTINCT ON (DATE_TRUNC('week', recorded_at), page_path)
            DATE_TRUNC('week', recorded_at) AS week, page_path, value_ms AS p95_ms
          FROM wbase
          WHERE metric_type = 'page_load_time' AND percentile = 95
          ORDER BY DATE_TRUNC('week', recorded_at), page_path, recorded_at DESC
        ),
        -- Per-page RPS per week (deduplicated: latest per week+page)
        wk_page_rps AS (
          SELECT DISTINCT ON (DATE_TRUNC('week', recorded_at), page_path)
            DATE_TRUNC('week', recorded_at) AS week, page_path, value_reqs AS rps
          FROM wbase
          WHERE metric_type = 'requests_per_second' AND LOWER(app_identifier) = ANY($2::text[])
          ORDER BY DATE_TRUNC('week', recorded_at), page_path, recorded_at DESC
        ),
        -- Traffic-weighted P95 per week
        wk_weighted AS (
          SELECT
            p.week,
            CASE WHEN SUM(COALESCE(r.rps, 0)) > 0
              THEN ROUND((SUM(p.p95_ms * COALESCE(r.rps, 0)) / SUM(COALESCE(r.rps, 0)))::numeric, 2)
              ELSE ROUND(AVG(p.p95_ms)::numeric, 2)
            END AS weighted_p95_load_ms
          FROM wk_page_p95 p
          LEFT JOIN wk_page_rps r ON r.week = p.week AND r.page_path = p.page_path
          GROUP BY p.week
        )
        SELECT
          TO_CHAR(DATE_TRUNC('week', b.recorded_at), 'YYYY-MM-DD') as week_start,
          COUNT(DISTINCT DATE(b.recorded_at))::TEXT as days_with_data,
          COUNT(DISTINCT CASE WHEN b.metric_type = 'service_latency' THEN b.app_identifier END)::TEXT as service_count,
          ROUND(AVG(CASE WHEN b.metric_type = 'service_latency' THEN b.value_ms END)::numeric, 2)::TEXT as avg_latency_ms,
          ROUND(STDDEV(CASE WHEN b.metric_type = 'service_latency' THEN b.value_ms END)::numeric, 2)::TEXT as stddev_latency_ms,
          COALESCE(w.weighted_p95_load_ms::TEXT, '') as avg_page_load_ms,
          ROUND(AVG(CASE WHEN b.metric_type = 'requests_per_second' THEN b.value_reqs END)::numeric, 2)::TEXT as avg_rps,
          ROUND(AVG(CASE WHEN b.metric_type = 'requests_per_second' AND LOWER(b.app_identifier) = ANY($2::text[]) THEN b.value_reqs END)::numeric, 2)::TEXT as avg_page_rps,
          ROUND(AVG(CASE WHEN b.metric_type = 'requests_per_second' AND LOWER(b.app_identifier) = ANY($1::text[]) THEN b.value_reqs END)::numeric, 2)::TEXT as avg_service_rps,
          ROUND(SUM(CASE WHEN b.metric_type = 'requests_per_second' THEN b.value_reqs END)::numeric, 2)::TEXT as total_requests,
          ROUND(AVG(CASE WHEN b.metric_type = 'error_rate' THEN b.value_rate END)::numeric, 4)::TEXT as avg_error_rate
        FROM wbase b
        LEFT JOIN wk_weighted w ON w.week = DATE_TRUNC('week', b.recorded_at)
        GROUP BY DATE_TRUNC('week', b.recorded_at), w.weighted_p95_load_ms
        ORDER BY week_start DESC
      `;

      // Q5: Per-service breakdown
      // FIX: Use parameterized query to prevent SQL injection
      const perServiceQuery = `
        SELECT
          app_identifier,
          COUNT(*)::TEXT as data_points,
          ROUND(AVG(CASE WHEN metric_type = 'service_latency' THEN value_ms END)::numeric, 2)::TEXT as avg_latency_ms,
          ROUND(MAX(CASE WHEN metric_type = 'service_latency' THEN value_ms END)::numeric, 2)::TEXT as max_latency_ms,
          ROUND(AVG(CASE WHEN metric_type = 'requests_per_second' THEN value_reqs END)::numeric, 2)::TEXT as avg_rps
        FROM public.application_performance_metrics
        WHERE source = 'DATADOG'
          AND (
            (metric_type = 'service_latency' AND LOWER(app_identifier) = ANY($1::text[]))
            OR (metric_type = 'requests_per_second' AND (LOWER(app_identifier) = ANY($1::text[]) OR LOWER(app_identifier) = ANY($2::text[])))
          )
          AND recorded_at >= NOW() - make_interval(days => $3)
        GROUP BY app_identifier
        ORDER BY avg_latency_ms DESC NULLS LAST
        LIMIT 1000
      `;

      const [dailyResult, weeklyResult, perServiceResult] = await Promise.all([
        client.query(dailyQuery, [apmServices, rumIds, days]),
        client.query(weeklyQuery, [apmServices, rumIds, days]),
        client.query(perServiceQuery, [apmServices, rumIds, days]),
      ]);

      const dailyRows: ComprehensiveDailyRow[] = dailyResult.rows.map((row) => ({
        date: row.date || "",
        service_count: row.service_count || "0",
        avg_latency_ms: row.avg_latency_ms || "",
        median_latency_ms: row.median_latency_ms || "",
        p95_latency_ms: row.p95_latency_ms || "",
        max_latency_ms: row.max_latency_ms || "",
        min_latency_ms: row.min_latency_ms || "",
        average_load_ms: row.average_load_ms || "",
        avg_rps: row.avg_rps || "",
        avg_page_rps: row.avg_page_rps || "",
        avg_service_rps: row.avg_service_rps || "",
        avg_error_rate: row.avg_error_rate || "",
      }));

      const weeklyRows: WeeklyTrendRow[] = weeklyResult.rows.map((row) => ({
        week_start: row.week_start || "",
        days_with_data: row.days_with_data || "0",
        service_count: row.service_count || "0",
        avg_latency_ms: row.avg_latency_ms || "",
        stddev_latency_ms: row.stddev_latency_ms || "",
        avg_page_load_ms: row.avg_page_load_ms || "",
        avg_rps: row.avg_rps || "",
        avg_page_rps: row.avg_page_rps || "",
        avg_service_rps: row.avg_service_rps || "",
        total_requests: row.total_requests || "",
        avg_error_rate: row.avg_error_rate || "",
      }));

      const perServiceRows: PerServiceRow[] = perServiceResult.rows.map((row) => ({
        app_identifier: row.app_identifier || "",
        data_points: row.data_points || "0",
        avg_latency_ms: row.avg_latency_ms || "",
        max_latency_ms: row.max_latency_ms || "",
        avg_rps: row.avg_rps || "",
      }));

      console.log(
        `[DatadogPerformanceClient] Comprehensive query returned: daily=${dailyRows.length}, weekly=${weeklyRows.length}, services=${perServiceRows.length}`
      );

      return {
        format: "table",
        headers: [
          "date", "service_count", "avg_latency_ms", "median_latency_ms",
          "p95_latency_ms", "max_latency_ms", "min_latency_ms",
          "average_load_ms", "avg_rps", "avg_error_rate"
        ],
        rows: dailyRows,
        weeklyTrend: weeklyRows,
        perServiceBreakdown: perServiceRows,
        metadata: {
          projectName,
          apmServices,
          rumIds,
          queryDays: days,
          rowCount: dailyRows.length,
        },
      };
    } finally {
      client.release();
    }
  }

  /**
   * Helper: Empty result for projects without Datadog config
   */
  private emptyComprehensiveResult(projectName: string, days: number): ComprehensiveTrendResult {
    return {
      format: "table",
      headers: [
        "date", "service_count", "avg_latency_ms", "median_latency_ms",
        "p95_latency_ms", "max_latency_ms", "min_latency_ms",
        "average_load_ms", "avg_rps", "avg_error_rate"
      ],
      rows: [],
      weeklyTrend: [],
      perServiceBreakdown: [],
      metadata: {
        projectName,
        apmServices: [],
        rumIds: [],
        queryDays: days,
        rowCount: 0,
      },
    };
  }

  /**
   * Get performance status based on dual APM/RUM thresholds
   *
   * Thresholds:
   * APM (avg_latency_ms / service_latency): Red >500ms, Yellow >300ms, Green ≤300ms
   * RUM (average_load_ms = avg P95 page load across pages, DB stores only P95 rows): Red >4000ms, Yellow >2500ms, Green ≤2500ms
   * Returns: worst of APM + RUM status
   */
  getPerformanceStatus(rows: DailyLatencyRow[]): {
    status: "Red" | "Yellow" | "Green" | "Unknown";
    explanation: string;
    medianLatency: number | null;
  } {
    if (rows.length === 0) {
      return { status: "Unknown", explanation: "No performance data available", medianLatency: null };
    }

    // Calculate median APM latency (service_latency)
    const apmLatencies = rows
      .map((r) => parseFloat(r.avg_latency_ms))
      .filter((v) => !isNaN(v) && v > 0)
      .sort((a, b) => a - b);

    // Calculate median RUM load time (page_load_time only)
    const rumLatencies = rows
      .map((r) => parseFloat(r.average_load_ms))
      .filter((v) => !isNaN(v) && v > 0)
      .sort((a, b) => a - b);

    const getMedian = (arr: number[]) => {
      if (arr.length === 0) return null;
      const mid = Math.floor(arr.length / 2);
      return arr.length % 2 === 0 ? (arr[mid - 1]! + arr[mid]!) / 2 : arr[mid]!;
    };

    const medianApm = getMedian(apmLatencies);
    const medianRum = getMedian(rumLatencies);

    // Determine APM status (centralized thresholds)
    let apmStatus: "Red" | "Yellow" | "Green" | null = null;
    let apmExplanation = "";
    if (medianApm !== null) {
      if (medianApm > PERF_THRESHOLDS.apm.red) {
        apmStatus = "Red";
        apmExplanation = `APM: ${medianApm.toFixed(0)}ms (Red >${PERF_THRESHOLDS.apm.red}ms)`;
      } else if (medianApm > PERF_THRESHOLDS.apm.yellow) {
        apmStatus = "Yellow";
        apmExplanation = `APM: ${medianApm.toFixed(0)}ms (Yellow >${PERF_THRESHOLDS.apm.yellow}ms)`;
      } else {
        apmStatus = "Green";
        apmExplanation = `APM: ${medianApm.toFixed(0)}ms (Green ≤${PERF_THRESHOLDS.apm.green}ms)`;
      }
    }

    // Determine RUM status (centralized thresholds)
    let rumStatus: "Red" | "Yellow" | "Green" | null = null;
    let rumExplanation = "";
    if (medianRum !== null) {
      if (medianRum > PERF_THRESHOLDS.rum.red) {
        rumStatus = "Red";
        rumExplanation = `RUM: ${medianRum.toFixed(0)}ms (Red >${PERF_THRESHOLDS.rum.red}ms)`;
      } else if (medianRum > PERF_THRESHOLDS.rum.yellow) {
        rumStatus = "Yellow";
        rumExplanation = `RUM: ${medianRum.toFixed(0)}ms (Yellow >${PERF_THRESHOLDS.rum.yellow}ms)`;
      } else {
        rumStatus = "Green";
        rumExplanation = `RUM: ${medianRum.toFixed(0)}ms (Green ≤${PERF_THRESHOLDS.rum.green}ms)`;
      }
    }

    // Return worst of APM + RUM (backward compatible)
    const statusPriority = { Red: 3, Yellow: 2, Green: 1 };
    const apmPri = apmStatus ? statusPriority[apmStatus] : 0;
    const rumPri = rumStatus ? statusPriority[rumStatus] : 0;

    if (apmPri === 0 && rumPri === 0) {
      return { status: "Unknown", explanation: "No valid latency measurements", medianLatency: null };
    }

    const worstStatusResult = apmPri >= rumPri ? apmStatus! : rumStatus!;
    const explanation = [apmExplanation, rumExplanation].filter(Boolean).join(' · ');
    // Use APM median as primary (backward compatible), fall back to RUM
    const medianLatency = medianApm ?? medianRum;

    return { status: worstStatusResult, explanation, medianLatency };
  }

  /**
   * Get comprehensive performance status using all metrics
   */
  getComprehensivePerformanceStatus(rows: ComprehensiveDailyRow[]): {
    status: "Red" | "Yellow" | "Green" | "Unknown";
    explanation: string;
    metrics: {
      medianLatency: number | null;
      p95Latency: number | null;
      avgErrorRate: number | null;
      avgRps: number | null;
    };
  } {
    // FIX H2: Return "Unknown" instead of "Green" for missing data
    if (rows.length === 0) {
      return {
        status: "Unknown",
        explanation: "No performance data available",
        metrics: { medianLatency: null, p95Latency: null, avgErrorRate: null, avgRps: null },
      };
    }

    // Calculate averages across all days
    const validRows = rows.filter((r) => r.avg_latency_ms && parseFloat(r.avg_latency_ms) > 0);

    const avgLatencies = validRows.map((r) => parseFloat(r.avg_latency_ms)).filter((v) => !isNaN(v));
    const p95Latencies = validRows.map((r) => parseFloat(r.p95_latency_ms)).filter((v) => !isNaN(v));
    const errorRates = validRows.map((r) => parseFloat(r.avg_error_rate)).filter((v) => !isNaN(v));
    const rpsList = validRows.map((r) => parseFloat(r.avg_rps)).filter((v) => !isNaN(v));

    const medianLatency = avgLatencies.length > 0
      ? avgLatencies.reduce((a, b) => a + b, 0) / avgLatencies.length
      : null;
    const p95Latency = p95Latencies.length > 0
      ? p95Latencies.reduce((a, b) => a + b, 0) / p95Latencies.length
      : null;
    const avgErrorRate = errorRates.length > 0
      ? errorRates.reduce((a, b) => a + b, 0) / errorRates.length
      : null;
    const avgRps = rpsList.length > 0
      ? rpsList.reduce((a, b) => a + b, 0) / rpsList.length
      : null;

    // Status determination — dual APM/RUM thresholds
    let status: "Red" | "Yellow" | "Green" = "Green";
    let explanation = "";

    // APM status (centralized thresholds for avg latency)
    let apmStatus: "Red" | "Yellow" | "Green" = "Green";
    if (medianLatency !== null) {
      if (medianLatency > PERF_THRESHOLDS.apm.red) apmStatus = "Red";
      else if (medianLatency > PERF_THRESHOLDS.apm.yellow) apmStatus = "Yellow";
    }

    // RUM status (centralized thresholds for average_load_ms)
    let rumStatus: "Red" | "Yellow" | "Green" = "Green";
    const rumLoadTimes = rows
      .map(r => parseFloat(r.average_load_ms))
      .filter(v => !isNaN(v) && v > 0);
    const avgRumLoad = rumLoadTimes.length > 0
      ? rumLoadTimes.reduce((a, b) => a + b, 0) / rumLoadTimes.length
      : null;
    if (avgRumLoad !== null) {
      if (avgRumLoad > PERF_THRESHOLDS.rum.red) rumStatus = "Red";
      else if (avgRumLoad > PERF_THRESHOLDS.rum.yellow) rumStatus = "Yellow";
    }

    // Use worst of APM + RUM
    const statusPriority = { Red: 3, Yellow: 2, Green: 1 };
    status = statusPriority[apmStatus] >= statusPriority[rumStatus] ? apmStatus : rumStatus;
    explanation = `APM: ${medianLatency?.toFixed(0) ?? 'N/A'}ms${avgRumLoad ? ` · RUM: ${avgRumLoad.toFixed(0)}ms` : ''}`;

    if (medianLatency === null && avgRumLoad === null) {
      explanation = "No valid latency data available";
    }

    // Check error rate (centralized thresholds)
    if (avgErrorRate !== null && avgErrorRate > PERF_THRESHOLDS.errorRate.red) {
      if (status !== "Red") status = "Yellow";
      explanation += `. Error rate ${(avgErrorRate * 100).toFixed(2)}% detected`;
    }

    return {
      status,
      explanation,
      metrics: { medianLatency, p95Latency, avgErrorRate, avgRps },
    };
  }

  /**
   * Get actual P95 latency from stored percentile data
   * The database stores pre-calculated P95 values from Datadog with percentile=95
   * We use AVG to get the average P95 across all services for a project
   * Also returns whether the app has actual RUM (page latency) data
   */
  async getActualPercentiles(
    projectName: string,
    days: number = 90
  ): Promise<{
    p50: number;
    p95: number;
    p99: number;
    avgLatency: number;
    avgRps: number;
    errorRate: number;
    dataPoints: number;
    hasRumData: boolean;
    avgPageLoadMs: number;
    pageP95: number;
    serviceMinMs: number;
    serviceMaxMs: number;
    pageMinMs: number;
    pageMaxMs: number;
  }> {
    await this.ensureConnection();

    const { apmServices, rumIds } = await this.getDatadogIdentifiersAsync(projectName);

    if (apmServices.length === 0 && rumIds.length === 0) {
      console.warn(`[DatadogPerformanceClient] No identifiers found for ${projectName}`);
      return { p50: 0, p95: 0, p99: 0, avgLatency: 0, avgRps: 0, errorRate: 0, dataPoints: 0, hasRumData: false, avgPageLoadMs: 0, pageP95: 0, serviceMinMs: 0, serviceMaxMs: 0, pageMinMs: 0, pageMaxMs: 0 };
    }

    const client = await this.pool.connect();
    try {
      console.log(`[DatadogPerformanceClient] Getting actual percentiles for ${projectName}`);

      // NOTE: The database stores pre-calculated P95 values from Datadog with percentile=95
      // We only consider rows where percentile=95 (exclude NULL percentile rows)
      // NOT PERCENTILE_CONT(0.95) which would calculate "P95 of P95s" (incorrect)
      //
      // MIN/MAX FIX: Use subquery to first AVG P95 per service, then get MIN/MAX across service averages
      // This prevents outlier individual records from skewing the min/max values
      const query = `
        WITH service_avgs AS (
          -- First: Calculate AVG per service (app_identifier)
          -- Support both percentile=95 (237 DB) and percentile IS NULL (RDS)
          SELECT
            app_identifier,
            AVG(CASE WHEN metric_type = 'service_latency' AND percentile = 95 THEN value_ms END) as avg_service_p95,
            AVG(CASE WHEN metric_type = 'service_latency' THEN value_ms END) as avg_service_fallback
          FROM public.application_performance_metrics
          WHERE source = 'DATADOG'
            AND LOWER(app_identifier) = ANY($1::text[])
            AND metric_type = 'service_latency'
            AND (percentile = 95 OR percentile IS NULL)
            AND recorded_at >= NOW() - make_interval(days => $3)
          GROUP BY app_identifier
        ),
        page_avgs AS (
          -- First: Calculate AVG P95 per page/RUM app (app_identifier)
          -- Support both percentile=95 and percentile IS NULL
          SELECT
            app_identifier,
            AVG(CASE WHEN metric_type = 'page_load_time' AND percentile = 95 THEN value_ms END) as avg_page_p95,
            AVG(CASE WHEN metric_type = 'page_load_time' THEN value_ms END) as avg_page_fallback
          FROM public.application_performance_metrics
          WHERE source = 'DATADOG'
            AND LOWER(app_identifier) = ANY($2::text[])
            AND metric_type = 'page_load_time'
            AND (percentile = 95 OR percentile IS NULL)
            AND recorded_at >= NOW() - make_interval(days => $3)
          GROUP BY app_identifier
        ),
        service_minmax AS (
          -- Then: Get MIN/MAX across service-level averages (prefer p95, fallback to all)
          SELECT
            ROUND(CAST(MIN(COALESCE(avg_service_p95, avg_service_fallback)) AS numeric), 0) as service_min_ms,
            ROUND(CAST(MAX(COALESCE(avg_service_p95, avg_service_fallback)) AS numeric), 0) as service_max_ms
          FROM service_avgs
        ),
        page_minmax AS (
          -- Then: Get MIN/MAX across page-level averages (prefer p95, fallback to all)
          SELECT
            ROUND(CAST(MIN(COALESCE(avg_page_p95, avg_page_fallback)) AS numeric), 0) as page_min_ms,
            ROUND(CAST(MAX(COALESCE(avg_page_p95, avg_page_fallback)) AS numeric), 0) as page_max_ms
          FROM page_avgs
        ),
        main_metrics AS (
          SELECT
            -- P95 latency: prefer percentile=95, fallback to AVG of all service_latency rows
            ROUND(CAST(AVG(CASE WHEN metric_type = 'service_latency' AND percentile = 95 THEN value_ms END) AS numeric), 2) as p95_ms,
            ROUND(CAST(AVG(CASE WHEN metric_type = 'service_latency' THEN value_ms END) AS numeric), 2) as fallback_p95_ms,
            ROUND(CAST(AVG(CASE WHEN metric_type = 'requests_per_second' THEN value_reqs END) AS numeric), 2) as avg_rps,
            ROUND(CAST(AVG(CASE WHEN metric_type = 'error_rate' THEN value_rate END) * 100 AS numeric), 4) as error_pct,
            -- Count with percentile=95 OR NULL (covers both 237 and RDS)
            COUNT(CASE WHEN metric_type = 'service_latency' AND (percentile = 95 OR percentile IS NULL) THEN 1 END) as data_points,
            -- RUM page latency data: prefer percentile=95, fallback to all
            ROUND(CAST(AVG(CASE WHEN metric_type = 'page_load_time' AND percentile = 95 THEN value_ms END) AS numeric), 2) as page_p95_ms,
            ROUND(CAST(AVG(CASE WHEN metric_type = 'page_load_time' THEN value_ms END) AS numeric), 2) as fallback_page_p95_ms,
            COUNT(CASE WHEN metric_type = 'page_load_time' AND (percentile = 95 OR percentile IS NULL) THEN 1 END) as rum_data_points
          FROM public.application_performance_metrics
          WHERE source = 'DATADOG'
            AND (
              LOWER(app_identifier) = ANY($1::text[])
              OR LOWER(app_identifier) = ANY($2::text[])
            )
            AND recorded_at >= NOW() - make_interval(days => $3)
        )
        SELECT
          m.p95_ms,
          m.fallback_p95_ms,
          m.avg_rps,
          m.error_pct,
          m.data_points,
          m.page_p95_ms,
          m.fallback_page_p95_ms,
          m.rum_data_points,
          COALESCE(s.service_min_ms, 0) as service_min_ms,
          COALESCE(s.service_max_ms, 0) as service_max_ms,
          COALESCE(p.page_min_ms, 0) as page_min_ms,
          COALESCE(p.page_max_ms, 0) as page_max_ms
        FROM main_metrics m
        CROSS JOIN service_minmax s
        CROSS JOIN page_minmax p
      `;

      const result = await client.query(query, [apmServices, rumIds, days]);
      const row = result.rows[0];

      if (!row) {
        return { p50: 0, p95: 0, p99: 0, avgLatency: 0, avgRps: 0, errorRate: 0, dataPoints: 0, hasRumData: false, avgPageLoadMs: 0, pageP95: 0, serviceMinMs: 0, serviceMaxMs: 0, pageMinMs: 0, pageMaxMs: 0 };
      }

      const rumDataPoints = parseInt(row.rum_data_points) || 0;
      // Prefer percentile=95 value, fallback to AVG of all rows (for RDS where percentile is NULL)
      const p95Value = parseFloat(row.p95_ms) || parseFloat(row.fallback_p95_ms) || 0;
      const pageP95Value = parseFloat(row.page_p95_ms) || parseFloat(row.fallback_page_p95_ms) || 0;
      const usedFallback = !parseFloat(row.p95_ms) && parseFloat(row.fallback_p95_ms) > 0;

      const percentiles = {
        p50: 0, // Not stored in DB
        p95: p95Value,
        p99: 0, // Not stored in DB
        avgLatency: p95Value, // Use P95 as current (fallback to AVG if percentile=95 not available)
        avgRps: parseFloat(row.avg_rps) || 0,
        errorRate: parseFloat(row.error_pct) || 0,
        dataPoints: parseInt(row.data_points) || 0,
        hasRumData: rumDataPoints > 0,
        avgPageLoadMs: pageP95Value, // Use P95 as current (fallback to AVG if percentile=95 not available)
        pageP95: pageP95Value,
        serviceMinMs: parseInt(row.service_min_ms) || 0,
        serviceMaxMs: parseInt(row.service_max_ms) || 0,
        pageMinMs: parseInt(row.page_min_ms) || 0,
        pageMaxMs: parseInt(row.page_max_ms) || 0,
      };

      console.log(`[DatadogPerformanceClient] Percentiles for ${projectName}: P95=${percentiles.p95}ms${usedFallback ? ' (fallback: percentile=NULL)' : ' (from stored percentile=95)'}, hasRUM=${percentiles.hasRumData} (${rumDataPoints} points)`);

      return percentiles;
    } finally {
      client.release();
    }
  }

  /**
   * Close the database connection pool
   * ✅ FIX CRITICAL-2: Add cleanup method for graceful shutdown
   */
  async close(): Promise<void> {
    console.log("[DatadogPerformanceClient] Closing connection pool...");
    await this.pool.end();
    console.log("[DatadogPerformanceClient] Connection pool closed");
  }
}
