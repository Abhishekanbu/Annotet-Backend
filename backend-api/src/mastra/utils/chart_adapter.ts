/**
 * Chart Adapter Module
 *
 * Transforms table-based chart data from MCP tools into schema-compliant ChartVisualization format.
 * This module implements the service agreement defined in chart-api-schema.md.
 *
 * Supports 11 query patterns with 6 chart types:
 * - bar-horizontal: Simple horizontal bar chart
 * - line: Simple time series
 * - line-multi: Multi-series time series (multiple metrics or apps)
 * - bar-clustered: Grouped bar chart
 * - bar-stacked: Stacked bar chart (severity breakdown)
 * - pie: Pie chart (proportions)
 */

import { v4 as uuidv4 } from 'uuid';

// ============================================================================
// SCHEMA TYPES (per chart-api-schema.md)
// ============================================================================

export interface ChartVisualization {
  id: string;
  type: 'chart';
  chartType: ChartType;
  title: string;
  subtitle?: string;
  config: ChartConfig;
  data: ChartData;
  metadata?: ChartMetadata;
}

export type ChartType =
  | 'bar' | 'bar-horizontal' | 'bar-clustered' | 'bar-clustered-horizontal'
  | 'bar-stacked' | 'bar-stacked-horizontal'
  | 'line' | 'line-multi' | 'line-dual-axis'
  | 'pie' | 'donut';

export interface ChartConfig {
  xAxis: AxisConfig;
  yAxis: AxisConfig;
  yAxisSecondary?: AxisConfig;
  orientation?: 'horizontal' | 'vertical';
  stacked?: boolean;
  showLegend?: boolean;
  showGrid?: boolean;
  showTooltip?: boolean;
  colorScheme?: 'default' | 'categorical' | 'sequential' | 'diverging';
  colors?: string[];
}

export interface AxisConfig {
  field: string;
  label?: string;
  type: 'category' | 'numeric' | 'datetime';
  format?: string;
  domain?: [number, number];
}

export interface ChartData {
  categories: CategoryValue[];
  series: DataSeries[];
  rawData?: RawDataRow[];
}

export interface CategoryValue {
  value: string | number | Date;
  label?: string;
}

export interface DataSeries {
  key: string;
  name: string;
  color?: string;
  yAxisId?: 'primary' | 'secondary';
  values: DataPoint[];
}

export interface DataPoint {
  value: number;
  label?: string;
  color?: string;
  metadata?: Record<string, any>;
}

export interface ChartMetadata {
  dataSource?: string;
  lastUpdated?: string;
  queryId?: string;
  totalRecords?: number;
  aggregationType?: string;
}

export interface RawDataRow {
  [key: string]: string | number | boolean | null;
}

// ============================================================================
// INPUT TYPES (current format from MCP)
// ============================================================================

export interface TableData {
  headers: string[];
  rows: Record<string, any>[];
  format?: string;
}

export interface ChartContext {
  userQuery?: string;
  projectName?: string;
  toolName?: string;
}

// ============================================================================
// CONSTANTS
// ============================================================================

/**
 * Default color palette (8 colors)
 */
const DEFAULT_COLORS = [
  '#8b5cf6', // Primary purple
  '#f59e0b', // Warning orange
  '#10b981', // Success green
  '#ef4444', // Error red
  '#3b82f6', // Info blue
  '#ec4899', // Secondary pink
  '#14b8a6', // Teal
  '#f97316'  // Dark orange
];

/**
 * Severity color mapping (CRITICAL - Do not change)
 */
const SEVERITY_COLORS: Record<string, string> = {
  critical: '#ef4444',
  high: '#f59e0b',
  medium: '#eab308',
  low: '#10b981'
};

/**
 * Maximum number of categories before aggregation is forced
 * This prevents unreadable charts with too many bars
 */
const MAX_CHART_CATEGORIES = 25;

// ============================================================================
// DATA AGGREGATION HELPERS
// ============================================================================

/**
 * Check if aggregation is needed based on data shape
 *
 * Returns true if:
 * - There are duplicate category values (uniqueCategories < totalRows)
 * - There are too many rows for a readable chart (totalRows > MAX_CHART_CATEGORIES)
 *
 * @param rows - Input rows
 * @param categoryColumn - Column to check for duplicates
 * @param maxCategories - Maximum allowed categories (default: 25)
 * @returns true if aggregation is needed
 */
function needsAggregation(
  rows: Record<string, any>[],
  categoryColumn: string,
  maxCategories: number = MAX_CHART_CATEGORIES
): boolean {
  const uniqueCategories = new Set(rows.map(r => r[categoryColumn]));
  return uniqueCategories.size < rows.length || rows.length > maxCategories;
}

/**
 * Aggregate rows by category column, summing numeric columns
 *
 * Use case: 130 vulnerability rows with 15 unique application names
 * Result: 15 aggregated rows, one per application
 *
 * @param rows - Input rows
 * @param categoryColumn - Column to group by (e.g., application_name)
 * @param numericColumns - Columns to sum (e.g., critical_count, high_count)
 * @returns Aggregated rows (one per unique category)
 */
function aggregateByCategory(
  rows: Record<string, any>[],
  categoryColumn: string,
  numericColumns: string[]
): Record<string, any>[] {
  // Check if aggregation needed
  const uniqueCategories = new Set(rows.map(r => r[categoryColumn]));
  if (uniqueCategories.size === rows.length) {
    // No duplicates, return as-is
    return rows;
  }

  // Group rows by category
  const grouped = new Map<string, Record<string, any>[]>();
  for (const row of rows) {
    const key = String(row[categoryColumn] ?? 'Unknown');
    if (!grouped.has(key)) {
      grouped.set(key, []);
    }
    grouped.get(key)!.push(row);
  }

  // Aggregate each group
  const aggregated: Record<string, any>[] = [];
  for (const [category, groupRows] of grouped) {
    // Start with first row as template (preserves non-numeric fields)
    const aggregatedRow: Record<string, any> = { ...groupRows[0] };

    // Sum numeric columns
    for (const col of numericColumns) {
      aggregatedRow[col] = groupRows.reduce(
        (sum, row) => sum + (parseInt(row[col]) || 0),
        0
      );
    }

    aggregated.push(aggregatedRow);
  }

  // Sort by total (descending) for better visualization
  // Priority: total_vulnerabilities > any column with 'total' > first numeric column
  const totalColumn = numericColumns.find(c => c === 'total_vulnerabilities') ||
                      numericColumns.find(c => c.includes('total')) ||
                      numericColumns[0];

  if (totalColumn) {
    aggregated.sort((a, b) => (b[totalColumn] || 0) - (a[totalColumn] || 0));
  }

  console.log(`[ChartAdapter] Aggregated ${rows.length} rows → ${aggregated.length} unique categories`);
  return aggregated;
}

// ============================================================================
// MAIN TRANSFORMATION FUNCTION
// ============================================================================

/**
 * Main transformation function - routes to specific chart type transformer
 *
 * @param tableData - Current format from MCP (headers + rows)
 * @param context - Optional context (query, project name, tool name)
 * @returns ChartVisualization (schema-compliant) or null if transformation fails
 */
export function transformToChartSchema(
  tableData: TableData,
  context?: ChartContext
): ChartVisualization | null {
  try {
    if (!tableData || !tableData.rows || tableData.rows.length === 0) {
      console.warn('transformToChartSchema: No data to transform');
      return null;
    }

    // 1. Detect chart type based on headers and data structure
    const chartType = detectChartType(tableData);
    console.log(`=> Detected chart type: ${chartType}`);

    // 2. Generate title from context
    const title = generateTitle(tableData, context);

    // 3. Route to specific transformer
    switch (chartType) {
      case 'bar-horizontal':
      case 'bar':
        return transformToBarChart(tableData, chartType, title, context);

      case 'line':
        return transformToLineChart(tableData, title, context);

      case 'line-multi':
        return transformToMultiLineChart(tableData, title, context);

      case 'bar-clustered':
      case 'bar-clustered-horizontal':
        return transformToClusteredBar(tableData, chartType, title, context);

      case 'bar-stacked':
      case 'bar-stacked-horizontal':
        return transformToStackedBar(tableData, chartType, title, context);

      case 'pie':
      case 'donut':
        return transformToPieChart(tableData, chartType, title, context);

      default:
        // Fallback to horizontal bar
        console.warn(`Unknown chart type: ${chartType}, falling back to bar-horizontal`);
        return transformToBarChart(tableData, 'bar-horizontal', title, context);
    }
  } catch (error) {
    console.error('transformToChartSchema error:', error);
    return null;
  }
}

// ============================================================================
// CHART TYPE DETECTION
// ============================================================================

/**
 * Detect appropriate chart type based on data structure
 *
 * PATTERN DETECTION RULES:
 * 1. Time series (has date field) → line or line-multi
 * 2. Multiple count columns (critical_count, high_count, etc.) → bar-stacked
 * 3. Category field (Frontend vs Backend) → bar-clustered
 * 4. Single metric, single dimension → bar-horizontal
 */
function detectChartType(tableData: TableData): ChartType {
  const headers = tableData.headers.map(h => h.toLowerCase());
  const rows = tableData.rows;

  // PATTERN 1: Vulnerability/severity breakdown (CHECK FIRST)
  // This MUST run before time series detection to prevent Snyk data from being misclassified.
  // Snyk data has latest_last_seen as metadata, NOT as a time dimension for trending.
  // Example: Snyk headers ["critical_count", "high_count", "medium_count", "low_count", "latest_last_seen"]
  const countColumns = headers.filter(h =>
    h.includes('count') && !h.includes('total') && !h.includes('measurement')
  );
  const severityColumns = headers.filter(h =>
    h.includes('critical') || h.includes('high') ||
    h.includes('medium') || h.includes('low')
  );

  if (countColumns.length >= 3 || severityColumns.length >= 2) {
    return 'bar-stacked'; // Snyk vulnerability breakdown, Qualys severity
  }

  // PATTERN 2: Time series detection
  // Expanded to include week/month/day patterns for time-aggregated data
  // Covers columns from Datadog (recorded_at, timestamp, last_recorded, week_start, etc.)
  const dateColumn = headers.find(h =>
    h.includes('date') ||
    h.includes('time') ||
    h.includes('recorded_at') ||
    h.includes('recorded') ||    // Match "last_recorded", "first_recorded", etc. (Datadog)
    h.includes('week') ||        // Match "week_start", "week_of", etc.
    h.includes('month') ||       // Match "month_start", "monthly", etc.
    h.includes('period') ||      // Match "period", "time_period", etc.
    h.includes('discovery') ||   // Match "discovery_date", "discovery_week", etc.
    h.endsWith('_at') ||         // Match "created_at", "updated_at", etc.
    h.endsWith('_on')            // Match "created_on", etc.
  );

  if (dateColumn && rows.length >= 2) {
    // Check if multi-metric, multi-app, or multi-severity (must have MULTIPLE unique values)
    const uniqueMetrics = headers.includes('metric_type') ?
      new Set(rows.map(r => r.metric_type)).size : 0;
    const uniqueApps = headers.includes('application_name') ?
      new Set(rows.map(r => r.application_name)).size : 0;
    // Also check for severity as a grouping column (Snyk trends by severity over time)
    const uniqueSeverities = headers.includes('severity') ?
      new Set(rows.map(r => r.severity)).size : 0;

    // Only multi-line if there are ACTUALLY multiple metrics OR multiple apps OR multiple severities
    if (uniqueMetrics > 1 || uniqueApps > 1 || uniqueSeverities > 1) {
      return 'line-multi'; // Datadog weekly/daily trends with multiple metrics, or Snyk severity trends
    }
    return 'line'; // Single metric trend
  }

  // Pattern 3: Clustered comparison
  // Clustered bar is for comparing multiple series OR multiple apps with category groupings
  const hasCategoryField = headers.includes('category');
  const hasMetricType = headers.includes('metric_type');
  const hasAppName = headers.includes('application_name');

  if (hasCategoryField && hasMetricType) {
    // If we have both category and metric_type, check for multi-dimensional comparison
    const uniqueCategories = new Set(rows.map(r => r.category || r.Category)).size;
    const uniqueMetrics = new Set(rows.map(r => r.metric_type)).size;
    const uniqueApps = hasAppName ? new Set(rows.map(r => r.application_name)).size : 0;

    // Clustered if: multiple categories OR multiple metrics (for comparison)
    // Query 1 vs Query 4: Both have 4 apps, 2 categories, 2 metrics
    // The distinction is semantic (project names), not structural
    // Conservative approach: Treat data with multiple category values as clustered
    //
    // However, if we have many apps (5+), treat as simple list
    if (uniqueApps > 4) {
      return 'bar-horizontal';
    }

    // Otherwise, if multiple categories OR multiple metrics, treat as clustered
    if (uniqueCategories > 1 || uniqueMetrics > 1) {
      return 'bar-clustered'; // query_1, query_4, 6
    }
  }

  // Pattern 3b: Multiple applications being compared (without time dimension)
  // Query 5d: Comparing 2+ apps with same or different metrics
  if (hasAppName && !dateColumn) {
    const uniqueApps = new Set(rows.map(r => r.application_name)).size;
    // If we have 2+ distinct apps being compared, treat as clustered
    if (uniqueApps >= 2 && rows.length <= 5) {
      return 'bar-clustered'; // query_5d
    }
  }

  // Default: simple horizontal bar
  return 'bar-horizontal'; // query_1
}

// ============================================================================
// CHART TRANSFORMERS
// ============================================================================

/**
 * Transform to bar chart (horizontal or vertical)
 * Use case: Latency breakdown, simple comparisons (Q1)
 */
function transformToBarChart(
  tableData: TableData,
  chartType: 'bar' | 'bar-horizontal',
  title: string,
  context?: ChartContext
): ChartVisualization {
  const { headers, rows } = tableData;

  // Find value column (numeric, e.g., avg_latency_ms)
  const valueColumn = headers.find(h =>
    h.includes('latency') || h.includes('count') || h.includes('score') || h.includes('value')
  ) || headers[headers.length - 1] || 'value';

  // Find label column (categorical, e.g., application_name)
  const labelColumn = headers.find(h =>
    h.includes('name') || h.includes('application') || h.includes('service') || h.includes('app_identifier')
  ) || headers[0] || 'label';

  // Aggregate rows if there are duplicate categories
  // For bar charts with a single value, we use aggregateByCategory which sums
  // This is appropriate for count-type metrics
  const workingRows = needsAggregation(rows, labelColumn)
    ? aggregateByCategory(rows, labelColumn, [valueColumn])
    : rows;

  // Build categories from (potentially aggregated) rows
  const categories: CategoryValue[] = workingRows.map(row => ({
    value: row[labelColumn],
    label: cleanLabel(String(row[labelColumn]))
  }));

  // Build series values from (potentially aggregated) rows
  const values: DataPoint[] = workingRows.map(row => ({
    value: parseFloat(row[valueColumn]) || 0,
    metadata: row
  }));

  const series: DataSeries[] = [{
    key: valueColumn,
    name: formatLabel(valueColumn),
    color: DEFAULT_COLORS[0],
    values
  }];

  // Build config
  const isHorizontal = chartType === 'bar-horizontal';
  const config: ChartConfig = {
    xAxis: {
      field: isHorizontal ? 'value' : 'category',
      label: isHorizontal ? formatLabel(valueColumn) : formatLabel(labelColumn),
      type: isHorizontal ? 'numeric' : 'category'
    },
    yAxis: {
      field: isHorizontal ? 'category' : 'value',
      label: isHorizontal ? formatLabel(labelColumn) : formatLabel(valueColumn),
      type: isHorizontal ? 'category' : 'numeric'
    },
    orientation: isHorizontal ? 'horizontal' : 'vertical',
    showLegend: false,
    showGrid: true,
    showTooltip: true
  };

  return {
    id: uuidv4(),
    type: 'chart',
    chartType,
    title,
    config,
    data: {
      categories,
      series,
      rawData: rows as RawDataRow[]
    }
  };
}

/**
 * Transform to line chart (simple time series)
 * Use case: Performance trend over time (Q3)
 */
function transformToLineChart(
  tableData: TableData,
  title: string,
  context?: ChartContext
): ChartVisualization {
  const { headers, rows } = tableData;

  // Find date column (expanded patterns for time-aggregated data)
  // Covers: recorded_at, timestamp, week_start, month_start, discovery_date, latest_last_seen, last_recorded, etc.
  const dateColumn = headers.find(h =>
    h.includes('date') ||
    h.includes('time') ||
    h.includes('recorded_at') ||
    h.includes('recorded') ||
    h.includes('week') ||
    h.includes('month') ||
    h.includes('period') ||
    h.includes('discovery') ||
    h.includes('last_seen') ||
    h.includes('first_seen') ||
    h.endsWith('_at') ||
    h.endsWith('_on')
  ) || headers[0] || 'date';

  // Find value column
  const valueColumn = headers.find(h =>
    h !== dateColumn && (h.includes('latency') || h.includes('value') || h.includes('count'))
  ) || headers[headers.length - 1] || 'value';

  // Sort rows by date
  const sortedRows = [...rows].sort((a, b) =>
    new Date(a[dateColumn]).getTime() - new Date(b[dateColumn]).getTime()
  );

  // Build categories (dates)
  const categories: CategoryValue[] = sortedRows.map(row => ({
    value: row[dateColumn],
    label: formatDate(row[dateColumn])
  }));

  // Build series values
  const values: DataPoint[] = sortedRows.map(row => ({
    value: parseFloat(row[valueColumn]) || 0,
    metadata: row
  }));

  const series: DataSeries[] = [{
    key: valueColumn,
    name: formatLabel(valueColumn),
    color: DEFAULT_COLORS[0],
    values
  }];

  const config: ChartConfig = {
    xAxis: {
      field: 'category',
      label: formatLabel(dateColumn),
      type: 'datetime',
      format: 'MMM DD'
    },
    yAxis: {
      field: 'value',
      label: formatLabel(valueColumn),
      type: 'numeric'
    },
    showLegend: false,
    showGrid: true,
    showTooltip: true
  };

  return {
    id: uuidv4(),
    type: 'chart',
    chartType: 'line',
    title,
    config,
    data: {
      categories,
      series,
      rawData: rows as RawDataRow[]
    }
  };
}

/**
 * Transform to multi-line chart (multi-series time series)
 * Use case: Multiple metrics or apps over time (Q5a, Q5b, Q5e, Q7)
 *
 * Key enhancement: Handles missing date points (fills with 0)
 */
function transformToMultiLineChart(
  tableData: TableData,
  title: string,
  context?: ChartContext
): ChartVisualization {
  const { headers, rows } = tableData;

  // Find date column (expanded patterns for time-aggregated data)
  // Covers: recorded_at, timestamp, week_start, month_start, discovery_date, latest_last_seen, last_recorded, etc.
  const dateColumn = headers.find(h =>
    h.includes('date') ||
    h.includes('time') ||
    h.includes('recorded_at') ||
    h.includes('recorded') ||
    h.includes('week') ||
    h.includes('month') ||
    h.includes('period') ||
    h.includes('discovery') ||
    h.includes('last_seen') ||
    h.includes('first_seen') ||
    h.endsWith('_at') ||
    h.endsWith('_on')
  ) || headers[0] || 'date';

  // Find value column
  const valueColumn = headers.find(h =>
    h !== dateColumn && (h.includes('latency') || h.includes('value') || h.includes('avg_'))
  ) || headers[headers.length - 1] || 'value';

  // Determine grouping column (metric_type or application_name)
  const hasMetricType = headers.includes('metric_type');
  const hasMultipleApps = headers.includes('application_name');

  const groupColumn = hasMetricType ? 'metric_type' :
                     hasMultipleApps ? 'application_name' :
                     headers[1] || 'group';

  // Extract unique dates (sorted)
  const uniqueDates = [...new Set(rows.map(r => r[dateColumn]))]
    .sort((a, b) => new Date(a).getTime() - new Date(b).getTime());

  // Build categories
  const categories: CategoryValue[] = uniqueDates.map(date => ({
    value: date,
    label: formatDate(date)
  }));

  // Get unique groups (metrics or apps)
  const uniqueGroups = [...new Set(rows.map(r => r[groupColumn]))];

  // Build series - one per group
  const series: DataSeries[] = uniqueGroups.map((group, idx) => {
    // Filter rows for this group
    const groupRows = rows.filter(r => r[groupColumn] === group);

    // Map values to dates (handle missing dates with 0)
    const values: DataPoint[] = uniqueDates.map(date => {
      const matchRow = groupRows.find(r => r[dateColumn] === date);
      return {
        value: matchRow ? (parseFloat(matchRow[valueColumn]) || 0) : 0,
        metadata: matchRow
      };
    });

    return {
      key: String(group),
      name: cleanLabel(String(group)),
      color: DEFAULT_COLORS[idx % DEFAULT_COLORS.length],
      values
    };
  });

  const config: ChartConfig = {
    xAxis: {
      field: 'category',
      label: formatLabel(dateColumn),
      type: 'datetime',
      format: 'MMM DD'
    },
    yAxis: {
      field: 'value',
      label: formatLabel(valueColumn),
      type: 'numeric'
    },
    showLegend: true,
    showGrid: true,
    showTooltip: true,
    colors: series.map(s => s.color!)
  };

  return {
    id: uuidv4(),
    type: 'chart',
    chartType: 'line-multi',
    title,
    config,
    data: {
      categories,
      series,
      rawData: rows as RawDataRow[]
    }
  };
}

/**
 * Transform to clustered bar chart (grouped bar chart)
 * Use case: Comparison across multiple dimensions (Q4, Q5d, Q6)
 */
function transformToClusteredBar(
  tableData: TableData,
  chartType: 'bar-clustered' | 'bar-clustered-horizontal',
  title: string,
  context?: ChartContext
): ChartVisualization {
  const { headers, rows } = tableData;

  // Find grouping column (e.g., category: "Frontend" vs "Backend")
  const groupColumn = headers.find(h => h.includes('category') || h.includes('type')) || 'category';

  // Find label column (e.g., application_name)
  const labelColumn = headers.find(h =>
    h.includes('name') || h.includes('application')
  ) || headers[0] || 'label';

  // Find value column
  const valueColumn = headers.find(h =>
    h.includes('latency') || h.includes('count') || h.includes('value')
  ) || headers[headers.length - 1] || 'value';

  // Get unique categories (applications)
  const uniqueLabels = [...new Set(rows.map(r => r[labelColumn]))];
  const categories: CategoryValue[] = uniqueLabels.map(label => ({
    value: label,
    label: cleanLabel(String(label))
  }));

  // Get unique groups (e.g., Frontend, Backend)
  const uniqueGroups = [...new Set(rows.map(r => r[groupColumn]))];

  // Build series (one per group)
  const series: DataSeries[] = uniqueGroups.map((group, idx) => {
    const groupRows = rows.filter(r => r[groupColumn] === group);

    // Match values to categories (fill missing with 0)
    const values: DataPoint[] = uniqueLabels.map(label => {
      const matchRow = groupRows.find(r => r[labelColumn] === label);
      return {
        value: matchRow ? (parseFloat(matchRow[valueColumn]) || 0) : 0,
        metadata: matchRow
      };
    });

    return {
      key: String(group),
      name: cleanLabel(String(group)),
      color: DEFAULT_COLORS[idx % DEFAULT_COLORS.length],
      values
    };
  });

  const config: ChartConfig = {
    xAxis: {
      field: 'category',
      label: formatLabel(labelColumn),
      type: 'category'
    },
    yAxis: {
      field: 'value',
      label: formatLabel(valueColumn),
      type: 'numeric'
    },
    showLegend: true,
    showGrid: true,
    showTooltip: true,
    colors: series.map(s => s.color!)
  };

  return {
    id: uuidv4(),
    type: 'chart',
    chartType,
    title,
    config,
    data: {
      categories,
      series,
      rawData: rows as RawDataRow[]
    }
  };
}

/**
 * Transform to stacked bar chart
 * Use case: Vulnerability severity breakdown (Q5c, Q6)
 *
 * Color coding: Critical (Red) → High (Orange) → Medium (Yellow) → Low (Green)
 */
function transformToStackedBar(
  tableData: TableData,
  chartType: 'bar-stacked' | 'bar-stacked-horizontal',
  title: string,
  context?: ChartContext
): ChartVisualization {
  const { headers, rows } = tableData;

  // Find label column (e.g., application_name)
  const labelColumn = headers.find(h =>
    h.includes('name') || h.includes('application')
  ) || headers[0] || 'label';

  // Find count columns (e.g., critical_count, high_count, medium_count, low_count)
  const countColumns = headers.filter(h =>
    h.includes('count') && h !== 'total_vulnerabilities' && !h.includes('measurement')
  );

  // Sort count columns by severity order (critical → high → medium → low)
  const severityOrder = ['critical', 'high', 'medium', 'low'];
  const sortedCountColumns = countColumns.sort((a, b) => {
    const aIndex = severityOrder.findIndex(s => a.toLowerCase().includes(s));
    const bIndex = severityOrder.findIndex(s => b.toLowerCase().includes(s));
    return aIndex - bIndex;
  });

  // Aggregate rows if there are duplicate categories (e.g., 130 rows → 15 unique apps)
  // Include 'total_vulnerabilities' in aggregation if present
  const allNumericColumns = [...sortedCountColumns];
  if (headers.includes('total_vulnerabilities')) {
    allNumericColumns.push('total_vulnerabilities');
  }

  const workingRows = needsAggregation(rows, labelColumn)
    ? aggregateByCategory(rows, labelColumn, allNumericColumns)
    : rows;

  // Build categories from (potentially aggregated) rows
  const categories: CategoryValue[] = workingRows.map(row => ({
    value: row[labelColumn],
    label: cleanLabel(String(row[labelColumn]))
  }));

  // Build series (one per severity level) from (potentially aggregated) rows
  const series: DataSeries[] = sortedCountColumns.map((col, idx) => {
    // Extract severity name
    const severityMatch = col.toLowerCase().match(/(critical|high|medium|low)/);
    const severity = severityMatch ? severityMatch[1] : col;

    return {
      key: col,
      name: formatLabel(col),
      color: SEVERITY_COLORS[severity as keyof typeof SEVERITY_COLORS] || DEFAULT_COLORS[idx % DEFAULT_COLORS.length] || '#6366f1',
      values: workingRows.map(row => ({
        value: parseInt(row[col]) || 0
      }))
    };
  });

  const config: ChartConfig = {
    xAxis: {
      field: 'category',
      label: formatLabel(labelColumn),
      type: 'category'
    },
    yAxis: {
      field: 'value',
      label: 'Count',
      type: 'numeric'
    },
    stacked: true,
    showLegend: true,
    showGrid: true,
    showTooltip: true,
    colors: series.map(s => s.color!)
  };

  return {
    id: uuidv4(),
    type: 'chart',
    chartType,
    title,
    config,
    data: {
      categories,
      series,
      rawData: rows as RawDataRow[]
    }
  };
}

/**
 * Transform to pie chart
 * Use case: Proportions, severity distribution
 */
function transformToPieChart(
  tableData: TableData,
  chartType: 'pie' | 'donut',
  title: string,
  context?: ChartContext
): ChartVisualization {
  const { headers, rows } = tableData;

  // For pie chart, aggregate severity counts across all rows
  const countColumns = headers.filter(h =>
    h.includes('count') && h !== 'total_vulnerabilities'
  );

  // Sum up counts for each severity
  const aggregated: Record<string, number> = {};
  countColumns.forEach(col => {
    aggregated[col] = rows.reduce((sum, row) => sum + (parseInt(row[col]) || 0), 0);
  });

  // Filter out zero values
  const nonZeroSeverities = Object.entries(aggregated).filter(([_, count]) => count > 0);

  // Build categories and series
  const categories: CategoryValue[] = nonZeroSeverities.map(([col, _]) => ({
    value: col,
    label: formatLabel(col)
  }));

  const values: DataPoint[] = nonZeroSeverities.map(([col, count], idx) => {
    const severityMatch = col.toLowerCase().match(/(critical|high|medium|low)/);
    const severity = severityMatch ? severityMatch[1] : '';

    return {
      value: count,
      color: SEVERITY_COLORS[severity as keyof typeof SEVERITY_COLORS] || DEFAULT_COLORS[idx % DEFAULT_COLORS.length] || '#6366f1'
    };
  });

  const series: DataSeries[] = [{
    key: 'vulnerabilities',
    name: 'Vulnerabilities',
    values
  }];

  const config: ChartConfig = {
    xAxis: { field: 'category', type: 'category' },
    yAxis: { field: 'value', type: 'numeric' },
    showLegend: true,
    showTooltip: true,
    colorScheme: 'categorical',
    colors: values.map(v => v.color!)
  };

  return {
    id: uuidv4(),
    type: 'chart',
    chartType,
    title,
    config,
    data: {
      categories,
      series,
      rawData: rows as RawDataRow[]
    }
  };
}

// ============================================================================
// HELPER UTILITIES
// ============================================================================

/**
 * Clean label: remove prefixes, format for display
 */
function cleanLabel(label: string): string {
  return label
    .replace(/^service:/, '')
    .replace(/^organization:[^:]+:project:/, '')
    .replace(/_/g, ' ')
    .split(' ')
    .map(word => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(' ');
}

/**
 * Format column header to human-readable label
 */
function formatLabel(header: string): string {
  return header
    .replace(/_/g, ' ')
    .replace(/\b\w/g, l => l.toUpperCase())
    .replace(' Ms', ' (ms)')
    .replace(' Count', '');
}

/**
 * Format date string (YYYY-MM-DD or ISO string → "Dec 10")
 */
function formatDate(dateStr: string): string {
  try {
    const date = new Date(dateStr);
    if (isNaN(date.getTime())) return String(dateStr);
    return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  } catch {
    return String(dateStr);
  }
}

/**
 * Get chart color by index (from default palette)
 */
function getChartColor(index: number): string {
  return DEFAULT_COLORS[index % DEFAULT_COLORS.length] || '#6366f1';
}

/**
 * Generate title from context and data
 */
function generateTitle(tableData: TableData, context?: ChartContext): string {
  const { headers } = tableData;

  // Try to infer from headers
  if (headers.some(h => h.includes('latency'))) {
    return context?.projectName ?
      `Service Latency - ${context.projectName}` :
      'Service Latency by Application';
  }

  if (headers.some(h => h.includes('critical') || h.includes('vulnerability'))) {
    return context?.projectName ?
      `Vulnerability Severity - ${context.projectName}` :
      'Vulnerability Severity Breakdown';
  }

  if (headers.some(h => h.includes('date') || h.includes('time'))) {
    return context?.projectName ?
      `Performance Trend - ${context.projectName}` :
      'Performance Trend Over Time';
  }

  // Fallback
  return context?.userQuery?.substring(0, 50) || context?.projectName || 'Data Visualization';
}
