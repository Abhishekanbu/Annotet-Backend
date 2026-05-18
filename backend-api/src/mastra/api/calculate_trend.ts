/**
 * Linear Regression Trend Detection Module
 *
 * Analyzes time-series data using linear regression to detect trends.
 * Uses slope (m) to determine direction and R² for confidence measure.
 * Supports both latency metrics (Datadog) and CVSS-based metrics (Snyk).
 *
 * Metric Types:
 * - 'latency': Performance latency (lower is better) - default
 * - 'cvss': Vulnerability CVSS scores (lower is better)
 *
 * Algorithm:
 * - Linear regression: y = mx + b
 * - Slope (m) > threshold → Increasing (getting worse)
 * - Slope (m) < -threshold → Decreasing (getting better)
 * - |m| ≤ threshold → Flat (stable)
 * - R² ≥ 0.7 → High confidence
 * - R² 0.4-0.7 → Medium confidence
 * - R² < 0.4 → Low confidence
 *
 * Thresholds:
 * - Latency: 5 ms/day (~150ms/month)
 * - CVSS: 0.1/week (~0.4/month)
 *
 * @module calculate_trend
 */

/**
 * Generic table row with unknown column names
 * Allows flexible column detection for date and latency fields
 */
export interface TableRow {
  [key: string]: string | number | null | undefined;
}

/**
 * Daily performance metric with normalized date and latency
 */
export interface DailyMetric {
  date: string;          // YYYY-MM-DD format
  latency_ms: number;    // Normalized latency value in milliseconds
}

/**
 * Table data structure from MCP tools
 * Supports both array format (rows/data) and flexible column schemas
 */
export interface TableData {
  rows?: TableRow[];     // Array format (e.g., from datadog_query_datadog_natural_language)
  data?: TableRow[];     // Alternative array format
  headers?: string[];    // Optional column headers
}

/**
 * Options for trend calculation
 * Allows customization of metric type and column detection
 */
export interface TrendOptions {
  /** Metric type: 'latency' for Datadog, 'cvss' for Snyk */
  metricType?: 'latency' | 'cvss';

  /** Override auto-detection with specific metric column name */
  metricColumnName?: string;

  /** Override auto-detection with specific date column name */
  dateColumnName?: string;
}

/**
 * Result of trend calculation
 */
export interface TrendResult {
  /** Latest sprint/week average value (ms for latency, score for CVSS) */
  currentAverage: number;

  /** Trend direction: "Increasing", "Decreasing", "Flat", or "Insufficient Data" */
  trendDirection: string;

  /** Detailed analysis string (e.g., "Week-over-week: ↑ 📈 Increasing (+25.21ms)") */
  trendAnalysis: string;

  /** Sprint period used (14 for bi-weekly, 7 for weekly) */
  sprintDays: number;

  /** Total number of sprints/weeks calculated */
  sprintCount: number;

  /** All calculated sprints (for detailed analysis) */
  sprints: Sprint[];

  /** Detected metric column name (latency_ms, avg_cvss, etc.) */
  detectedMetricColumn?: string;

  /** Average load time in milliseconds (if load column exists) */
  average_load_ms?: number;

  /** Metric type used for calculation */
  metricType?: 'latency' | 'cvss';

  /** Linear regression data for trend analysis */
  regression?: RegressionData;
}

/**
 * Sprint data structure
 */
export interface Sprint {
  sprint_num: number;
  start_date: string;
  end_date: string;
  average_latency_ms: number;
  data_points: number;
  sprint_label: string; // "Sprint" or "Week"
}

/**
 * Linear regression result
 */
export interface RegressionResult {
  slope: number;           // m in y = mx + b (ms/day or CVSS/week)
  intercept: number;       // b in y = mx + b
  r2: number;              // R² coefficient of determination (0-1)
  n: number;               // Number of data points
}

/**
 * Regression data included in trend result
 */
export interface RegressionData {
  slope: number;           // Raw slope (ms/day or CVSS/week)
  intercept: number;       // Y-intercept
  r2: number;              // R² (0-1)
  confidence: "High" | "Medium" | "Low";
  dataPoints: number;      // Number of data points used
}

// ============================================================================
// TREND THRESHOLDS (M8: Extract magic numbers to named constants)
// ============================================================================

/**
 * Trend detection thresholds and confidence levels
 */
const TREND_THRESHOLDS = {
  /** Latency change threshold: 2ms/day = ~100ms/52days */
  LATENCY_MS_PER_DAY: 2,
  /** CVSS change threshold: 0.1/week = ~0.4/month */
  CVSS_PER_WEEK: 0.1,
  /** R² >= 0.7 indicates strong linear relationship */
  R2_HIGH_CONFIDENCE: 0.7,
  /** R² >= 0.4 indicates moderate linear relationship */
  R2_MEDIUM_CONFIDENCE: 0.4,
  /** Float precision tolerance for comparisons (1e-9 is more practical for real-world data) */
  EPSILON: 1e-9,
} as const;

// ============================================================================
// LINEAR REGRESSION
// ============================================================================

/**
 * Calculate linear regression for trend detection
 *
 * Uses least squares method to fit y = mx + b
 * Also calculates R² (coefficient of determination) for confidence measure
 *
 * @param points - Array of {x, y} data points where x is time index, y is metric value
 * @returns RegressionResult with slope, intercept, r2, and point count
 */
function linearRegression(points: Array<{x: number; y: number}>): RegressionResult {
  const n = points.length;
  if (n < 2) {
    return { slope: 0, intercept: 0, r2: 0, n };
  }

  // Calculate sums for least squares
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumX2 = 0;
  let validN = 0;  // BUG FIX #5: Track valid points separately

  for (const p of points) {
    // BUG FIX #5: Skip invalid data points (NaN, Infinity, undefined)
    if (isNaN(p.x) || isNaN(p.y) || !isFinite(p.x) || !isFinite(p.y)) {
      continue;
    }
    sumX += p.x;
    sumY += p.y;
    sumXY += p.x * p.y;
    sumX2 += p.x * p.x;
    validN++;
  }

  // BUG FIX #5: Use validN instead of n for calculations
  if (validN < 2) {
    return { slope: 0, intercept: 0, r2: 0, n: validN };
  }

  // Calculate slope (m) and intercept (b) using least squares formula
  // BUG FIX #5: Use validN for all calculations
  const denominator = validN * sumX2 - sumX * sumX;
  // BUG FIX #4: Use epsilon tolerance for floating point comparison
  // Prevents division by near-zero values (floating point precision issues)
  // Also check isFinite to handle overflow cases where sumX2 is very large
  if (!isFinite(denominator) || Math.abs(denominator) < TREND_THRESHOLDS.EPSILON) {
    // All x values are effectively the same - return flat trend
    console.warn(`Linear regression: denominator ~0 (${denominator}), returning flat trend`);
    return { slope: 0, intercept: validN > 0 ? sumY / validN : 0, r2: 0, n: validN };
  }

  const slope = (validN * sumXY - sumX * sumY) / denominator;
  const intercept = (sumY - slope * sumX) / validN;

  // Calculate R² (coefficient of determination)
  const yMean = validN > 0 ? sumY / validN : 0;
  let ssTotal = 0;    // Total sum of squares
  let ssResidual = 0; // Residual sum of squares

  for (const p of points) {
    // BUG FIX #5: Skip invalid points in R² calculation too
    if (isNaN(p.x) || isNaN(p.y) || !isFinite(p.x) || !isFinite(p.y)) {
      continue;
    }
    const predicted = slope * p.x + intercept;
    ssTotal += (p.y - yMean) ** 2;
    ssResidual += (p.y - predicted) ** 2;
  }

  // R² = 1 - (SS_res / SS_tot)
  // Handle edge case where all y values are the same (ssTotal ≈ 0)
  // C3 FIX: Use epsilon tolerance for near-zero ssTotal to avoid division issues
  const r2 = ssTotal < TREND_THRESHOLDS.EPSILON ? 1 : Math.max(0, 1 - ssResidual / ssTotal);

  return { slope, intercept, r2, n: validN };
}

/**
 * Determine trend direction from regression slope
 *
 * @param slope - Regression slope (ms/day or CVSS/week)
 * @param metricType - 'latency' or 'cvss'
 * @returns Tuple: [direction string, emoji]
 */
function getTrendFromSlope(slope: number, metricType: 'latency' | 'cvss'): [string, string] {
  // M8 FIX: Use named constants instead of magic numbers
  const threshold = metricType === 'cvss'
    ? TREND_THRESHOLDS.CVSS_PER_WEEK
    : TREND_THRESHOLDS.LATENCY_MS_PER_DAY;
  const epsilon = TREND_THRESHOLDS.EPSILON;

  // FIX: Proper epsilon comparison for floating-point robustness
  // A slope is "Increasing" if it exceeds threshold by more than epsilon
  // A slope is "Decreasing" if it falls below -threshold by more than epsilon
  // This prevents boundary values from being incorrectly classified
  if (slope > threshold + epsilon) {
    return ["Increasing", "↗"];
  } else if (slope < -threshold - epsilon) {
    return ["Decreasing", "↘"];
  } else {
    return ["Flat", "→"];
  }
}

/**
 * Determine confidence level from R² value
 *
 * @param r2 - Coefficient of determination (0-1)
 * @returns Confidence level: "High", "Medium", or "Low"
 */
function getConfidenceFromR2(r2: number): "High" | "Medium" | "Low" {
  // M8 FIX: Use named constants instead of magic numbers
  if (r2 >= TREND_THRESHOLDS.R2_HIGH_CONFIDENCE) {
    return "High";
  } else if (r2 >= TREND_THRESHOLDS.R2_MEDIUM_CONFIDENCE) {
    return "Medium";
  } else {
    return "Low";
  }
}

// ============================================================================
// COLUMN DETECTION HELPERS
// ============================================================================

/**
 * Smart date column extraction - handles ALL variations from datadog_adapter.py
 *
 * Priority 1: Standard columns (exact match)
 *   - date, recorded_at, timestamp, latest_recorded_at
 *
 * Priority 2: Pattern matching
 *   - Prefix: date_*, time_*, recorded_*, last_*, latest_*
 *   - Suffix: *_date, *_time, *_at, *_timestamp
 *
 * @param row - Sample row from table data
 * @returns Column name containing date data
 * @throws Error if no date column found
 */
function extractDateColumn(row: TableRow): string {
  // Priority 1: Standard columns
  const standardColumns = ['date', 'recorded_at', 'timestamp', 'latest_recorded_at'];
  for (const col of standardColumns) {
    if (col in row) {
      return col;
    }
  }

  // Priority 2: Pattern matching
  const keys = Object.keys(row);
  for (const key of keys) {
    const keyLower = key.toLowerCase();

    // Prefix patterns
    if (keyLower.startsWith('date_') ||
        keyLower.startsWith('time_') ||
        keyLower.startsWith('recorded_') ||
        keyLower.startsWith('last_') ||
        keyLower.startsWith('latest_')) {
      return key;
    }

    // Suffix patterns
    if (keyLower.endsWith('_date') ||
        keyLower.endsWith('_time') ||
        keyLower.endsWith('_at') ||
        keyLower.endsWith('_timestamp')) {
      return key;
    }
  }

  throw new Error(`No date column found. Available columns: ${Object.keys(row).join(', ')}`);
}

/**
 * Smart latency column extraction - handles ALL variations from datadog_adapter.py
 *
 * Priority 1: Direct columns (exact match)
 *   - avg_latency_ms, value_ms, metric_value, value
 *
 * Priority 2: Aggregated columns (PREFIX match)
 *   - avg_*, max_*, min_*
 *
 * Priority 3: Statistical columns (PREFIX match)
 *   - stddev_*, variance_*, median_*
 *
 * Priority 4: Percentile columns
 *   - Exact: p50, p75, p90, p95, p99
 *   - Prefix: p50_*, p75_*, p90_*, p95_*, p99_*, latest_p95_*
 *
 * Priority 5: Suffix patterns
 *   - *_latency_ms, *_time_ms, *_runtime_ms, *_ms
 *   - *_latency (without _ms)
 *
 * Priority 6: Comparative columns (exact match)
 *   - today_avg, yesterday_avg, current_avg, previous_avg, daily_avg, moving_avg_7d
 *
 * @param row - Sample row from table data
 * @returns Column name containing latency data
 * @throws Error if no latency column found
 */
function extractLatencyColumn(row: TableRow): string {
  // Priority 1: Direct columns
  const directColumns = ['avg_latency_ms', 'value_ms', 'metric_value', 'value'];
  for (const col of directColumns) {
    if (col in row) {
      return col;
    }
  }

  const keys = Object.keys(row);

  // Priority 2: Aggregated columns (PREFIX match)
  const aggPrefixes = ['avg_', 'max_', 'min_'];
  for (const prefix of aggPrefixes) {
    for (const key of keys) {
      if (key.startsWith(prefix)) {
        return key;
      }
    }
  }

  // Priority 3: Statistical columns (PREFIX match)
  const statPrefixes = ['stddev_', 'variance_', 'median_'];
  for (const prefix of statPrefixes) {
    for (const key of keys) {
      if (key.startsWith(prefix)) {
        return key;
      }
    }
  }

  // Priority 4: Percentile columns (exact match)
  const percentileColumns = ['p50', 'p75', 'p90', 'p95', 'p99'];
  for (const col of percentileColumns) {
    if (col in row) {
      return col;
    }
  }

  // Priority 4b: Percentile PREFIX match
  const percentilePrefixes = ['p50_', 'p75_', 'p90_', 'p95_', 'p99_', 'latest_p95_'];
  for (const prefix of percentilePrefixes) {
    for (const key of keys) {
      if (key.startsWith(prefix)) {
        return key;
      }
    }
  }

  // Priority 5: Suffix patterns
  const suffixes = ['_latency_ms', '_time_ms', '_runtime_ms', '_ms'];
  for (const suffix of suffixes) {
    for (const key of keys) {
      if (key.endsWith(suffix)) {
        return key;
      }
    }
  }

  // Priority 5b: _latency without _ms
  for (const key of keys) {
    if (key.endsWith('_latency') && !key.endsWith('_latency_ms')) {
      return key;
    }
  }

  // Priority 6: Comparative columns (exact match)
  const comparativeColumns = ['today_avg', 'yesterday_avg', 'current_avg', 'previous_avg', 'daily_avg', 'moving_avg_7d'];
  for (const col of comparativeColumns) {
    if (col in row) {
      return col;
    }
  }

  throw new Error(`No latency column found. Available columns: ${Object.keys(row).join(', ')}`);
}

/**
 * Smart load time column extraction - detects load-specific columns
 *
 * Priority 1: Standard load columns
 *   - average_load_ms, avg_load_ms, load_time_ms, page_load_ms
 *
 * Priority 2: Pattern matching
 *   - Prefix: avg_load_, load_
 *   - Suffix: _load_ms, _load_time_ms
 *
 * @param row - Sample row from table data
 * @returns Column name containing load time data, or null if not found
 */
function extractLoadColumn(row: TableRow): string | null {
  // Priority 1: Standard load columns
  const loadColumns = ['average_load_ms', 'avg_load_ms', 'load_time_ms', 'page_load_ms', 'load_ms'];
  for (const col of loadColumns) {
    if (col in row) {
      return col;
    }
  }

  const keys = Object.keys(row);

  // Priority 2: Load-specific prefix patterns
  const loadPrefixes = ['avg_load_', 'load_', 'page_load_'];
  for (const prefix of loadPrefixes) {
    for (const key of keys) {
      if (key.toLowerCase().startsWith(prefix)) {
        return key;
      }
    }
  }

  // Priority 3: Load-specific suffix patterns
  const loadSuffixes = ['_load_ms', '_load_time_ms', '_page_load_ms'];
  for (const suffix of loadSuffixes) {
    for (const key of keys) {
      if (key.toLowerCase().endsWith(suffix)) {
        return key;
      }
    }
  }

  // Not found - this is OK, not all datasets have load time
  return null;
}

/**
 * Smart CVSS column extraction - detects CVSS score columns for vulnerability data
 *
 * Priority 1: Standard CVSS columns
 *   - avg_cvss, cvss_score, max_cvss, cvss
 *
 * Priority 2: Pattern matching
 *   - Suffix: *_cvss, *_cvss_score
 *   - Contains: cvss
 *
 * @param row - Sample row from table data
 * @returns Column name containing CVSS data
 * @throws Error if no CVSS column found
 */
function extractCvssColumn(row: TableRow): string {
  // Priority 1: Standard CVSS columns
  const cvssColumns = ['avg_cvss', 'cvss_score', 'max_cvss', 'cvss'];
  for (const col of cvssColumns) {
    if (col in row) {
      return col;
    }
  }

  const keys = Object.keys(row);

  // Priority 2: Pattern matching - suffix
  for (const key of keys) {
    const keyLower = key.toLowerCase();
    if (keyLower.endsWith('_cvss') || keyLower.endsWith('_cvss_score')) {
      return key;
    }
  }

  // Priority 3: Contains 'cvss' anywhere
  for (const key of keys) {
    if (key.toLowerCase().includes('cvss')) {
      return key;
    }
  }

  throw new Error(`No CVSS column found. Available columns: ${Object.keys(row).join(', ')}`);
}

/**
 * Smart metric column extraction - detects column based on metric type
 *
 * @param row - Sample row from table data
 * @param metricType - Type of metric to detect ('latency' or 'cvss')
 * @param metricColumnOverride - Optional column name override
 * @returns Column name containing metric data
 * @throws Error if no appropriate column found
 */
function extractMetricColumn(row: TableRow, metricType: 'latency' | 'cvss', metricColumnOverride?: string): string {
  // If override specified, use it directly
  if (metricColumnOverride && metricColumnOverride in row) {
    return metricColumnOverride;
  }

  // Otherwise, detect based on metric type
  if (metricType === 'cvss') {
    return extractCvssColumn(row);
  } else {
    return extractLatencyColumn(row);
  }
}

// ============================================================================
// SPRINT CALCULATION
// ============================================================================

/**
 * Calculate sprint averages from daily metrics
 *
 * @param dailyMetrics - Array of raw table rows (with auto-detected date and metric columns)
 * @param sprintDays - Sprint period (14 for bi-weekly, 7 for weekly)
 * @param options - Optional TrendOptions for metric type and column overrides
 * @returns Array of sprint objects with averages
 */
export function calculateSprintAverages(dailyMetrics: TableRow[], sprintDays: number, options?: TrendOptions): Sprint[] {
  if (!dailyMetrics || dailyMetrics.length === 0) {
    console.warn(`⚠️ calculateSprintAverages: No metrics data provided`);
    return [];
  }

  // Auto-detect column names from first row
  const sampleRow = dailyMetrics[0];
  if (!sampleRow) {
    console.error(`❌ No sample row available for column detection`);
    return [];
  }

  const metricType = options?.metricType || 'latency';
  let dateColumnName: string;
  let metricColumnName: string;

  try {
    // Use override if provided, otherwise auto-detect
    dateColumnName = options?.dateColumnName && options.dateColumnName in sampleRow
      ? options.dateColumnName
      : extractDateColumn(sampleRow);

    metricColumnName = extractMetricColumn(sampleRow, metricType, options?.metricColumnName);

    const metricLabel = metricType === 'cvss' ? 'cvss' : 'latency';
    console.log(`🔍 Auto-detected columns: date='${dateColumnName}', ${metricLabel}='${metricColumnName}'`);
  } catch (error: unknown) {
    // Graceful degradation: return empty sprints (caller handles this)
    const errMsg = error instanceof Error ? error.message : String(error);
    console.error(`❌ Column detection failed in calculateSprintAverages: ${errMsg}`);
    console.error(`   Available columns: ${Object.keys(sampleRow).join(', ')}`);
    return [];
  }

  // Group by date and calculate daily averages
  const dateGroups: Record<string, number[]> = {};
  let skippedRows = 0;
  let invalidDates = 0;
  let invalidMetrics = 0;
  let negativeMetrics = 0;
  let zeroMetrics = 0;

  // For CVSS, 0 is valid (no vulnerability); for latency, 0 is invalid
  const allowZero = metricType === 'cvss';
  const metricLabel = metricType === 'cvss' ? 'CVSS' : 'latency';

  for (const row of dailyMetrics) {
    const date = row[dateColumnName];
    const metricStr = row[metricColumnName];
    const metricValue = typeof metricStr === 'string' ? parseFloat(metricStr) : Number(metricStr);

    // Validate date
    if (!date) {
      invalidDates++;
      skippedRows++;
      continue;
    }

    const parsedDate = new Date(date);
    if (isNaN(parsedDate.getTime())) {
      invalidDates++;
      skippedRows++;
      continue;
    }

    // Validate metric value - explicit handling for negative, zero, and invalid values
    if (isNaN(metricValue)) {
      invalidMetrics++;
      skippedRows++;
      continue;
    }

    // FIX: Validate CVSS upper bound (valid range: 0-10)
    if (metricValue < 0 || (metricType === 'cvss' && metricValue > 10)) {
      negativeMetrics++;
      skippedRows++;
      if (metricType === 'cvss') {
        if (metricValue < 0) {
          console.error(`🚨 Invalid CVSS score ${metricValue} on ${date} - valid range is 0-10 (negative)`);
        } else {
          console.error(`🚨 Invalid CVSS score ${metricValue} on ${date} - valid range is 0-10 (exceeds maximum)`);
        }
      } else {
        console.warn(`⚠️  Skipping negative ${metricLabel}: ${metricValue} on ${date}`);
      }
      continue;
    }

    // For latency, skip 0 values; for CVSS, 0 is valid
    if (metricValue === 0 && !allowZero) {
      zeroMetrics++;
      skippedRows++;
      continue;
    }

    // Valid data point
    if (!dateGroups[date]) {
      dateGroups[date] = [];
    }
    dateGroups[date].push(metricValue);
  }

  // Log data quality summary
  if (skippedRows > 0) {
    console.warn(`⚠️  Data Quality Issues:`);
    console.warn(`   Total rows skipped: ${skippedRows}/${dailyMetrics.length}`);
    if (invalidDates > 0) console.warn(`   - Invalid dates: ${invalidDates}`);
    if (invalidMetrics > 0) console.warn(`   - Invalid ${metricLabel} (NaN): ${invalidMetrics}`);
    if (negativeMetrics > 0) console.warn(`   - Negative ${metricLabel}: ${negativeMetrics}`);
    if (zeroMetrics > 0) console.warn(`   - Zero ${metricLabel}: ${zeroMetrics}`);
  }

  // Calculate daily averages and sort by date (newest first)
  const dailyAverages = Object.entries(dateGroups)
    .map(([date, values]) => ({
      date,
      avg_value: values.reduce((sum, val) => sum + val, 0) / values.length
    }))
    .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

  const unit = metricType === 'cvss' ? '' : 'ms';
  console.log(`📊 Daily Data Summary (${metricLabel}):`);
  console.log(`   Date range: ${dailyAverages[dailyAverages.length - 1]?.date} to ${dailyAverages[0]?.date}`);
  console.log(`   Total days: ${dailyAverages.length}`);
  console.log(`   Latest daily avg: ${dailyAverages[0]?.avg_value.toFixed(2)}${unit}`);

  // Calculate sprints counting backwards from most recent date
  const sprints: Sprint[] = [];
  const sprintLabel = sprintDays === 7 ? "Week" : "Sprint";

  for (let i = 0; i < dailyAverages.length; i += sprintDays) {
    const sprintData = dailyAverages.slice(i, Math.min(i + sprintDays, dailyAverages.length));

    if (sprintData.length > 0) {
      const startDate = sprintData[sprintData.length - 1]?.date;
      const endDate = sprintData[0]?.date;

      // M4 FIX: Skip sprints with missing dates
      if (!startDate || !endDate) {
        console.warn(`⚠️ Skipping sprint ${Math.floor(i / sprintDays) + 1} with missing dates`);
        continue;
      }

      const avgValue = sprintData.reduce((sum, d) => sum + d.avg_value, 0) / sprintData.length;

      const sprint: Sprint = {
        sprint_num: Math.floor(i / sprintDays) + 1,
        start_date: startDate,
        end_date: endDate,
        average_latency_ms: avgValue,  // Reusing field name for backward compatibility
        data_points: sprintData.length,
        sprint_label: sprintLabel
      };

      sprints.push(sprint);

      console.log(`🏃 ${sprintLabel} ${sprint.sprint_num} (${sprint.start_date} to ${sprint.end_date}):`);
      console.log(`   Data points: ${sprint.data_points} days`);
      console.log(`   Average ${metricLabel}: ${avgValue.toFixed(2)}${unit}`);
    }
  }

  // Reverse to get chronological order (oldest to newest)
  return sprints.reverse();
}

/**
 * Calculate weekly averages (7-day periods)
 *
 * Uses 7-day weekly periods for trend analysis.
 * Requires minimum 4 weeks (28 days) for meaningful trend detection.
 *
 * @param dailyMetrics - Array of raw table rows (with auto-detected date and metric columns)
 * @param options - Optional TrendOptions for metric type and column overrides
 * @returns Tuple: [sprints array, actual sprint_days used (always 7)]
 */
export function calculateSprintAveragesWithFallback(dailyMetrics: TableRow[], options?: TrendOptions): [Sprint[], number] {
  // Use 7-day weekly periods (as per user requirement)
  console.log(`🔍 Calculating weekly (7-day) trend analysis...`);
  const sprints = calculateSprintAverages(dailyMetrics, 7, options);
  const sprintDays = 7;

  console.log(`📊 Weekly Summary:`);
  console.log(`   Total weeks: ${sprints.length}`);
  if (sprints.length > 0) {
    console.log(`   Oldest week: ${sprints[0]?.start_date} to ${sprints[0]?.end_date}`);
    console.log(`   Latest week: ${sprints[sprints.length - 1]?.start_date} to ${sprints[sprints.length - 1]?.end_date}`);
  }

  if (sprints.length < 4) {
    console.warn(`⚠️  Only ${sprints.length} week(s) of data available (need 4 weeks for full trend analysis)`);
  }

  return [sprints, sprintDays];
}

// ============================================================================
// TREND DETECTION
// ============================================================================

/**
 * Detect trend direction based on sprint averages
 *
 * For 14-day sprints:
 *   - Need at least 4 sprints (56 days)
 *   - All 4 consecutive increases = "Increasing"
 *   - All 4 consecutive decreases = "Decreasing"
 *   - Mixed pattern = "Flat"
 *
 * For 7-day sprints (weekly):
 *   - Need at least 2 weeks (14 days)
 *   - Week 2 > Week 1 = "Increasing"
 *   - Week 2 < Week 1 = "Decreasing"
 *   - Week 2 = Week 1 = "Flat"
 *
 * @param sprints - Array of sprint objects
 * @param sprintDays - Sprint period (14 or 7)
 * @returns Tuple: [trend direction, detailed analysis string]
 */
export function detectTrendDirection(sprints: Sprint[], sprintDays: number): [string, string] {
  if (sprintDays === 14) {
    // 14-day sprint logic: Need 4 sprints minimum
    if (sprints.length < 4) {
      return ["Insufficient Data", `Only ${sprints.length} sprint(s) available, need at least 4 for bi-weekly analysis`];
    }

    // Take the last 4 sprints for trend analysis
    const recentSprints = sprints.slice(-4);

    console.log(`\n📈 Trend Analysis (last 4 bi-weekly sprints):`);
    recentSprints.forEach((sprint, i) => {
      console.log(`   Sprint ${i + 1}: ${sprint.average_latency_ms.toFixed(2)}ms (${sprint.start_date} to ${sprint.end_date})`);
    });

    // Calculate deltas between consecutive sprints
    const deltas: number[] = [];
    for (let i = 1; i < recentSprints.length; i++) {
      const currentLatency = recentSprints[i]?.average_latency_ms ?? 0;
      const previousLatency = recentSprints[i - 1]?.average_latency_ms ?? 0;
      const delta = currentLatency - previousLatency;
      deltas.push(delta);
      const direction = delta > 0 ? "↑" : delta < 0 ? "↓" : "→";
      console.log(`   ${direction} Sprint ${i} → ${i + 1}: ${delta > 0 ? '+' : ''}${delta.toFixed(2)}ms`);
    }

    // Determine trend based on all deltas
    const increasingCount = deltas.filter(d => d > 0).length;
    const decreasingCount = deltas.filter(d => d < 0).length;

    console.log(`\n🔍 Direction Changes:`);
    console.log(`   Increases: ${increasingCount}`);
    console.log(`   Decreases: ${decreasingCount}`);

    let trend: string;
    let emoji: string;

    if (increasingCount === 3) {
      // All increases (↑↑↑)
      trend = "Increasing";
      emoji = "📈";
    } else if (decreasingCount === 3) {
      // All decreases (↓↓↓)
      trend = "Decreasing";
      emoji = "📉";
    } else {
      // Mixed pattern (e.g., ↑↓↑, ↑↑↓, etc.)
      trend = "Flat";
      emoji = "➡️";
    }

    // Calculate total change from first to last sprint
    const lastSprintLatency = recentSprints[recentSprints.length - 1]?.average_latency_ms ?? 0;
    const firstSprintLatency = recentSprints[0]?.average_latency_ms ?? 0;
    const totalDelta = lastSprintLatency - firstSprintLatency;
    const direction = totalDelta > 0 ? "↑" : totalDelta < 0 ? "↓" : "→";

    // Format: "↑ (+0.16s)" or "↓ (-0.05s)" or "→ (0.00s)"
    return [trend, `${direction} (${totalDelta > 0 ? '+' : ''}${(totalDelta / 1000).toFixed(2)}s)`];

  } else {
    // 7-day sprint (weekly) logic: Need at least 2 weeks (last week vs previous week)
    if (sprints.length < 2) {
      return ["Insufficient Data", `Only ${sprints.length} week(s) available, need at least 2 for weekly analysis`];
    }

    // Take the last 2 weeks for week-over-week trend
    const recentSprints = sprints.slice(-2);
    const prevWeek = recentSprints[0];
    const lastWeek = recentSprints[1];

    console.log(`\n📈 Trend Analysis (week-over-week):`);
    console.log(`   Previous: ${prevWeek.average_latency_ms.toFixed(2)}ms (${prevWeek.start_date} to ${prevWeek.end_date})`);
    console.log(`   Current:  ${lastWeek.average_latency_ms.toFixed(2)}ms (${lastWeek.start_date} to ${lastWeek.end_date})`);

    const delta = lastWeek.average_latency_ms - prevWeek.average_latency_ms;
    const direction = delta > 0 ? "↑" : delta < 0 ? "↓" : "→";
    console.log(`   ${direction} Delta: ${delta > 0 ? '+' : ''}${delta.toFixed(2)}ms`);

    let trend: string;
    if (delta > 0) {
      trend = "Increasing";
    } else if (delta < 0) {
      trend = "Decreasing";
    } else {
      trend = "Flat";
    }

    return [trend, `${direction} (${delta > 0 ? '+' : ''}${(delta / 1000).toFixed(2)}s)`];
  }
}

// ============================================================================
// MAIN EXPORT FUNCTION
// ============================================================================

/**
 * Calculate trend from table data
 *
 * This is the main entry point called by handler_reports.ts or other modules.
 * Supports both latency metrics (Datadog) and CVSS-based metrics (Snyk).
 *
 * @param tableData - Table data with rows[] array
 *                    Expected format: { rows: [{date/recorded_at: ..., avg_latency_ms/avg_cvss: ..., ...}] }
 * @param options - Optional TrendOptions for metric type ('latency' or 'cvss') and column overrides
 * @returns TrendResult with current average, trend direction, and detailed analysis
 *
 * @example
 * ```typescript
 * // Datadog latency trend (default)
 * const result = calculateTrend({ rows: datadogTableRows });
 * console.log(`Current: ${result.currentAverage}ms`);
 *
 * // Snyk CVSS trend
 * const snykResult = calculateTrend({ rows: snykWeeklyRows }, { metricType: 'cvss' });
 * console.log(`Current CVSS: ${snykResult.currentAverage}`);
 * ```
 */
export function calculateTrend(tableData: TableData | TableRow[], options?: TrendOptions): TrendResult {
  const metricType = options?.metricType || 'latency';
  const metricLabel = metricType === 'cvss' ? 'CVSS' : 'LATENCY';

  console.log(`\n${'='.repeat(80)}`);
  console.log(`📈 LINEAR REGRESSION TREND DETECTION (${metricLabel})`);
  console.log(`${'='.repeat(80)}`);

  // FIX: Better error logging - log actual input type and structure for debugging
  if (!tableData) {
    console.error(`❌ calculateTrend received null/undefined input`);
    console.error(`   Input value: ${tableData}`);
    return {
      currentAverage: 0,
      trendDirection: "Error",
      trendAnalysis: "Input is null or undefined",
      sprintDays: 0,
      sprintCount: 0,
      sprints: []
    };
  }

  if (typeof tableData !== 'object') {
    console.error(`❌ calculateTrend received non-object input`);
    console.error(`   Input type: ${typeof tableData}`);
    console.error(`   Input value: ${String(tableData).substring(0, 100)}`);
    return {
      currentAverage: 0,
      trendDirection: "Error",
      trendAnalysis: `Expected object or array, got ${typeof tableData}`,
      sprintDays: 0,
      sprintCount: 0,
      sprints: []
    };
  }

  // Extract rows from table data
  let dailyMetrics: TableRow[] = [];

  if (Array.isArray(tableData)) {
    // Direct array input
    dailyMetrics = tableData;
  } else if (tableData && typeof tableData === 'object') {
    // Table object with rows or data property
    if ('rows' in tableData && Array.isArray(tableData.rows)) {
      dailyMetrics = tableData.rows;
    } else if ('data' in tableData && Array.isArray(tableData.data)) {
      dailyMetrics = tableData.data;
    } else {
      // FIX: Log actual keys available for debugging
      const availableKeys = Object.keys(tableData).join(', ');
      console.error(`❌ Invalid table data format. Expected {rows: [...]} or {data: [...]} or array.`);
      console.error(`   Available keys: ${availableKeys || '(none)'}`);
      console.error(`   Input sample: ${JSON.stringify(tableData).substring(0, 200)}`);
      return {
        currentAverage: 0,
        trendDirection: "Error",
        trendAnalysis: `Invalid table data format - no rows or data property found. Available keys: ${availableKeys}`,
        sprintDays: 0,
        sprintCount: 0,
        sprints: []
      };
    }
  }

  if (dailyMetrics.length === 0) {
    console.warn(`⚠️ No data rows found in table`);
    return {
      currentAverage: 0,
      trendDirection: "Insufficient Data",
      trendAnalysis: "No data available",
      sprintDays: 0,
      sprintCount: 0,
      sprints: []
    };
  }

  console.log(`📋 Raw Data: ${dailyMetrics.length} rows`);

  // SECURITY: Limit maximum rows to prevent DoS attacks and memory exhaustion
  const MAX_ROWS = 10000;
  if (dailyMetrics.length > MAX_ROWS) {
    console.warn(`⚠️  SECURITY: Truncating ${dailyMetrics.length} rows to ${MAX_ROWS} to prevent DoS`);
    console.warn(`   Original row count: ${dailyMetrics.length}`);
    console.warn(`   Processing first ${MAX_ROWS} rows only`);
    dailyMetrics = dailyMetrics.slice(0, MAX_ROWS);
  }

  // Detect columns from sample row
  const sampleRow = dailyMetrics[0];
  if (!sampleRow) {
    return {
      currentAverage: 0,
      trendDirection: "Error",
      trendAnalysis: "No sample row available for column detection",
      sprintDays: 0,
      sprintCount: 0,
      sprints: []
    };
  }

  let dateColumnName: string;
  let metricColumnName: string;

  try {
    dateColumnName = options?.dateColumnName && options.dateColumnName in sampleRow
      ? options.dateColumnName
      : extractDateColumn(sampleRow);
    metricColumnName = extractMetricColumn(sampleRow, metricType, options?.metricColumnName);
    console.log(`🔍 Auto-detected columns: date='${dateColumnName}', metric='${metricColumnName}'`);
  } catch (error: unknown) {
    const errMsg = error instanceof Error ? error.message : String(error);
    console.error(`❌ Column detection failed: ${errMsg}`);
    return {
      currentAverage: 0,
      trendDirection: "Error",
      trendAnalysis: `Column detection failed: ${errMsg}`,
      sprintDays: 0,
      sprintCount: 0,
      sprints: []
    };
  }

  // Sort data by date ascending (oldest first) for regression
  // FIX #7: Handle invalid dates (NaN values) gracefully
  const sortedData = [...dailyMetrics].sort((a, b) => {
    const dateA = new Date(String(a[dateColumnName] ?? '')).getTime();
    const dateB = new Date(String(b[dateColumnName] ?? '')).getTime();

    // Handle invalid dates (NaN values)
    if (isNaN(dateA) && isNaN(dateB)) return 0;   // Both invalid, maintain order
    if (isNaN(dateA)) return 1;                   // A invalid, sort to end
    if (isNaN(dateB)) return -1;                  // B invalid, sort to end

    return dateA - dateB;
  });

  // Build regression points: x = time index, y = metric value
  let points: Array<{x: number; y: number}> = [];
  const allowZero = metricType === 'cvss'; // For CVSS, 0 is valid
  let usedFallback = false;
  let actualMetricColumn = metricColumnName;

  // Helper function to extract points from a column
  const extractPoints = (data: TableRow[], columnName: string): Array<{x: number; y: number}> => {
    const result: Array<{x: number; y: number}> = [];
    for (let i = 0; i < data.length; i++) {
      const row = data[i];
      if (!row) continue;

      const metricValue = typeof row[columnName] === 'string'
        ? parseFloat(row[columnName] as string)
        : Number(row[columnName]);

      // Skip invalid values
      if (isNaN(metricValue) || metricValue < 0) continue;
      if (metricValue === 0 && !allowZero) continue;

      result.push({ x: i, y: metricValue });
    }
    return result;
  };

  // Try primary column first
  points = extractPoints(sortedData, metricColumnName);

  // FALLBACK: If latency column has no valid values, try load column (for RUM-only projects)
  if (points.length === 0 && metricType === 'latency') {
    console.log(`⚠️ No valid data in '${metricColumnName}', trying fallback to load column...`);
    const loadColumn = extractLoadColumn(sortedData[0] as TableRow);
    if (loadColumn) {
      points = extractPoints(sortedData, loadColumn);
      if (points.length > 0) {
        actualMetricColumn = loadColumn;
        usedFallback = true;
        console.log(`✅ Fallback successful: Using '${loadColumn}' with ${points.length} data points`);
      }
    }
  }

  console.log(`📊 Valid data points for regression: ${points.length}${usedFallback ? ` (fallback to ${actualMetricColumn})` : ''}`);

  if (points.length < 2) {
    console.warn(`⚠️ Insufficient data points for regression (need >= 2)`);
    return {
      currentAverage: points.length > 0 ? points[0]?.y ?? 0 : 0,
      trendDirection: "Insufficient Data",
      trendAnalysis: `Only ${points.length} valid data point(s), need at least 2 for trend analysis`,
      sprintDays: 0,
      sprintCount: points.length,
      sprints: []
    };
  }

  // Run linear regression
  const regression = linearRegression(points);

  console.log(`📈 Regression Results:`);
  console.log(`   Slope (m): ${regression.slope.toFixed(4)} ${metricType === 'cvss' ? 'CVSS/period' : 'ms/day'}`);
  console.log(`   Intercept (b): ${regression.intercept.toFixed(2)}`);
  console.log(`   R² (fit quality): ${regression.r2.toFixed(4)}`);
  console.log(`   Data points: ${regression.n}`);

  // Determine trend direction from slope
  const [trendDirection, trendEmoji] = getTrendFromSlope(regression.slope, metricType);
  const confidence = getConfidenceFromR2(regression.r2);

  // Calculate total change over the period
  // FIX: Use (points.length - 1) because slope is change per day/period,
  // and N data points span N-1 time intervals
  const timeSpan = Math.max(1, points.length - 1);
  const changeOverPeriod = regression.slope * timeSpan;
  const unit = metricType === 'cvss' ? '' : 'ms';

  // Format analysis string
  let trendAnalysis: string;
  if (metricType === 'cvss') {
    trendAnalysis = `${trendEmoji} ${trendDirection} (${changeOverPeriod > 0 ? '+' : ''}${changeOverPeriod.toFixed(2)} CVSS over ${timeSpan} periods, R²=${regression.r2.toFixed(2)})`;
  } else {
    // For latency, show in seconds if > 1000ms
    const changeDisplay = Math.abs(changeOverPeriod) >= 1000
      ? `${changeOverPeriod > 0 ? '+' : ''}${(changeOverPeriod / 1000).toFixed(2)}s`
      : `${changeOverPeriod > 0 ? '+' : ''}${changeOverPeriod.toFixed(0)}ms`;
    trendAnalysis = `${trendEmoji} ${trendDirection} (${changeDisplay} over ${timeSpan} days, R²=${regression.r2.toFixed(2)})`;
  }

  // Current value = latest data point
  const latestPoint = points[points.length - 1];
  const currentAverage = latestPoint?.y ?? 0;

  // Try to detect and calculate load time (optional - not all datasets have this)
  let average_load_ms: number | undefined = undefined;

  try {
    const loadColumnName = extractLoadColumn(sampleRow);

    if (loadColumnName) {
      console.log(`🔍 Detected load time column: '${loadColumnName}'`);

      // Calculate average load time from all rows
      let totalLoad = 0;
      let loadCount = 0;

      for (const row of dailyMetrics) {
        const loadValue = row[loadColumnName];
        const load = typeof loadValue === 'string' ? parseFloat(loadValue) : Number(loadValue);

        if (!isNaN(load) && load > 0) {
          totalLoad += load;
          loadCount++;
        }
      }

      if (loadCount > 0) {
        average_load_ms = totalLoad / loadCount;
        console.log(`📊 Average Load Time: ${average_load_ms.toFixed(2)}ms (from ${loadCount} data points)`);
      }
    }
  } catch (error: unknown) {
    // Load time is optional, just log warning
    console.log(`ℹ️  No load time column detected (this is OK)`);
  }

  console.log(`\n${'='.repeat(80)}`);
  console.log(`🎯 FINAL RESULT:`);
  console.log(`   Trend Direction: ${trendDirection}`);
  console.log(`   Confidence: ${confidence} (R²=${regression.r2.toFixed(2)})`);
  console.log(`   Analysis: ${trendAnalysis}`);
  console.log(`   Current Value: ${currentAverage.toFixed(2)}${unit}`);
  if (average_load_ms !== undefined) {
    console.log(`   Average Load Time: ${average_load_ms.toFixed(2)}ms`);
  }
  console.log(`${'='.repeat(80)}\n`);

  return {
    currentAverage,
    trendDirection,
    trendAnalysis,
    sprintDays: 0, // Not applicable for regression (kept for backward compatibility)
    sprintCount: points.length,
    sprints: [], // Deprecated, use regression data instead
    detectedMetricColumn: metricColumnName,
    average_load_ms,
    metricType,
    regression: {
      slope: regression.slope,
      intercept: regression.intercept,
      r2: regression.r2,
      confidence,
      dataPoints: points.length
    }
  };
}