import { Searcher } from "fast-fuzzy";
import * as fs from "fs";
import * as path from "path";
import nodemailer from "nodemailer";
import { TableDataSchema, ChartDataSchema } from "./schema";
import { z } from "zod/v4";

type TableData = z.infer<typeof TableDataSchema>;
type ChartData = z.infer<typeof ChartDataSchema>;

// ============================================================================
// PROJECT MAPPING CACHE (Prevents event loop blocking from repeated file reads)
// ============================================================================

interface ProjectMappingCache {
  projectMapping: Record<string, any>;
  normalizationMap: Record<string, string>;
  lastModTime: number;
  path: string;
}

let cachedMapping: ProjectMappingCache | null = null;

/**
 * Load project mapping with in-memory caching (async, non-blocking)
 *
 * @param jsonFilePathProject - Path to projectMapping.json
 * @returns Project mapping and normalization map
 *
 * Performance:
 * - First call: ~200ms (file read + JSON parse)
 * - Subsequent calls: <1ms (cache hit)
 * - Cache invalidation: Automatic on file modification
 */
async function loadProjectMapping(jsonFilePathProject: string): Promise<{
  projectMapping: Record<string, any>;
  normalizationMap: Record<string, string>;
}> {
  try {
    // Check file modification time (non-blocking)
    const stats = await fs.promises.stat(jsonFilePathProject);

    // Cache hit: Use cached mapping if file unchanged
    if (
      cachedMapping &&
      cachedMapping.path === jsonFilePathProject &&
      stats.mtimeMs <= cachedMapping.lastModTime
    ) {
      console.log('[ProjectMapping] Cache hit (file unchanged)');
      return {
        projectMapping: cachedMapping.projectMapping,
        normalizationMap: cachedMapping.normalizationMap,
      };
    }

    // Cache miss: Load from file (non-blocking)
    console.log('[ProjectMapping] Loading from file:', jsonFilePathProject);
    const fileContent = await fs.promises.readFile(jsonFilePathProject, { encoding: "utf-8" });
    const projectMapping = JSON.parse(fileContent);

    // Build normalization map (synonyms → canonical name)
    const normalizationMap: Record<string, string> = {};
    for (const canonicalKey in projectMapping) {
      const dicVal = projectMapping[canonicalKey];
      if (dicVal && Array.isArray(dicVal.synonyms)) {
        for (const synonym of dicVal.synonyms) {
          normalizationMap[synonym.toLowerCase()] = canonicalKey;
        }
      }
    }

    // Update cache
    cachedMapping = {
      projectMapping,
      normalizationMap,
      lastModTime: stats.mtimeMs,
      path: jsonFilePathProject,
    };

    console.log('[ProjectMapping] Cached', Object.keys(normalizationMap).length, 'project synonyms');

    return { projectMapping, normalizationMap };
  } catch (error) {
    console.error('[ProjectMapping] Error loading mapping:', error);
    throw error;
  }
}

/**
 * Checks for project name mapping using fast-fuzzy (ASYNC, non-blocking)
 *
 * @param projectName The project name to check
 * @param jsonFilePathProject Path to the project mapping JSON file
 * @param scoreThreshold The score threshold (default 94%)
 * @returns The canonical project name if match score is above threshold, otherwise null
 *
 * Changes from v1:
 * - NOW ASYNC (prevents event loop blocking)
 * - Uses in-memory cache (prevents repeated file reads)
 * - All callers must use await
 */
export async function checkForProjectNameMapping(
  projectName: string,
  jsonFilePathProject: string,
  scoreThreshold: number = 94, // Match intentApi.ts threshold for consistency
): Promise<string | null> {
  try {
    // Load mapping (cached, non-blocking)
    const { normalizationMap } = await loadProjectMapping(jsonFilePathProject);

    // Fuzzy search (same algorithm as before)
    const choices = Object.keys(normalizationMap);
    const search = new Searcher(choices, {
      caseSensitive: false,
      returnMatchData: true,
      threshold: scoreThreshold / 100, // fast-fuzzy uses 0-1 scale
      matchType: "partial",
    });
    const results = search.search(projectName.toLowerCase());

    if (results.length === 0) {
      return null;
    } else {
      // Prefer exact match over fuzzy partial match to avoid ambiguity
      // e.g., "bookfairs ca" should match "bookfairs ca" not "bookfairs us"
      const lowerInput = projectName.toLowerCase();
      const exactMatch = results.find(r => r.item === lowerInput);
      if (exactMatch) {
        console.log(`Fuzzy search: exact match for "${projectName}":`, exactMatch);
        return normalizationMap[exactMatch.item] as string;
      }
      console.log(`Fuzzy search results for "${projectName}":`, results[0]);
      const matchedItem = results[0]?.item;
      if (matchedItem !== undefined) {
        return normalizationMap[matchedItem] as string;
      }
      return null;
    }
  } catch (error) {
    console.error('[ProjectMapping] Error in checkForProjectNameMapping:', error);
    return null;
  }
}

/**
 * DEPRECATED: Use loadProjectMapping() instead (async, cached)
 *
 * Legacy sync function kept for backward compatibility.
 * Will be removed in future version.
 */
export function readProjectMapping(jsonFilePathProject: string): {
  projectMapping: Record<string, any>;
  normalizationMap: Record<string, string>;
} {
  const fileContent = fs.readFileSync(jsonFilePathProject, {
    encoding: "utf-8",
  });
  const projectMapping = JSON.parse(fileContent);
  const normalizationMap: Record<string, string> = {};
  for (const canonicalKey in projectMapping) {
    const dicVal = projectMapping[canonicalKey];
    if (dicVal && Array.isArray(dicVal.synonyms)) {
      for (const synonym of dicVal.synonyms) {
        normalizationMap[synonym.toLowerCase()] = canonicalKey;
      }
    }
  }
  return { projectMapping, normalizationMap };
}

type Status = "green" | "yellow" | "red" | "<PH>";

// M3 FIX: Make status defaults consistent - both use neutral "Unknown" (grade 0)
const statusToGrade = (status: string): number => {
  switch (status.toLowerCase()) {
    case "green":
      return 1;
    case "yellow":
      return 2;
    case "red":
      return 3;
    case "unknown":
    case "na":
    case "error":
      return 0; // Neutral - won't affect worst grade calculation
    default:
      return 0; // Default to neutral for unknown status
  }
};

const gradeToStatus = (grade: number): string => {
  switch (grade) {
    case 0:
      return "Unknown"; // Neutral case
    case 1:
      return "Green";
    case 2:
      return "Yellow";
    case 3:
      return "Red";
    default:
      return "Unknown"; // Default to neutral for unknown grade
  }
};

// BUG FIX #13: Consistent status color handling - return neutral indicator for unknown states
export const statusToStatusColor = (status: string): string => {
  switch (status.toLowerCase()) {
    case "green":
      return "🟢";
    case "yellow":
      return "🟡";
    case "red":
      return "🔴";
    case "unknown":
    case "na":
    case "error":
      return "⚪";  // Neutral indicator for unknown states
    default:
      return "⚪";  // Default to neutral instead of raw status string
  }
};

export const getWorstGrade = (statuses: string[]): string => {
  if (!statuses || statuses.length === 0) {
    return "Green"; // Default to best grade
  }
  const grades = statuses.map(statusToGrade);
  return gradeToStatus(Math.max(...grades));
};

export async function sendEmail(
  recipientEmail: string,
  emailMsg: string,
  teamName: string,
): Promise<boolean> {
  // Get the current date
  const today = new Date().toISOString().split("T")[0];

  // SMTP configuration
  const smtpServer = process.env.EMAIL_HOST;
  const smtpPort = Number(process.env.EMAIL_PORT);
  const senderEmail = process.env.EMAIL_USER;

  const transporter = nodemailer.createTransport({
    host: smtpServer,
    port: smtpPort,
    secure: false,
    tls: {
      rejectUnauthorized: false,
    },
  });

  // Define the email options
  const mailOptions = {
    from: senderEmail,
    to: recipientEmail, // comma-separated strings for multiple recipients
    subject: `Application ${teamName} Quality Posture - ${today}`,
    html: emailMsg, // HTML body
  };

  // Send the email
  try {
    // The sendMail method returns a Promise
    const info = await transporter.sendMail(mailOptions);
    console.log("Email sent successfully.");
    console.log("Message ID:", info.messageId);
    return true;
  } catch (error) {
    console.error(`Failed to send email: ${error}`);
    return false;
  }
}

/**
 * Converts a structured table data object into a perfectly formatted Markdown table string.
 * It dynamically calculates the required width for each column based on the
 * longest content (header or data) in that column.
 *
 * @param tableData - An object containing the table headers and rows.
 * @returns A string containing the Markdown formatted table.
 */

export const toMarkdownTable = (tableData: TableData): string => {
  // 1. Handle edge cases for empty or null input
  if (!tableData || !tableData.rows || tableData.rows.length === 0) {
    return "No data available.";
  }

  const { headers, rows } = tableData;

  // 2. Format headers for display
  const formattedHeaders = headers.map(
    (header) =>
      header
        .replace(/_/g, " ") // Replace underscores with spaces
        .replace(/\b\w/g, (char) => char.toUpperCase()), // Capitalize each word
  );

  // 3. Calculate the maximum width for each column
  // ✅ FIX: Cap column width to prevent enormous separator lines
  const MAX_COLUMN_WIDTH = 50;

  const columnWidths = headers.map((header, index) => {
    const headerWidth = (formattedHeaders[index] ?? "").length;
    const maxWidthInData = Math.max(
      ...rows.map((row) => String(row[header] || "").length), // Use empty string as fallback
    );
    // The column width is the maximum of the header width and the widest cell in that column
    // Cap at MAX_COLUMN_WIDTH to prevent very long separator lines
    return Math.min(Math.max(headerWidth, maxWidthInData), MAX_COLUMN_WIDTH);
  });

  // 4. Create the Markdown table structure with proper padding

  // Helper to truncate and pad cell content
  const truncateAndPad = (content: string, width: number): string => {
    if (content.length > width) {
      return content.substring(0, width - 3) + "...";  // Truncate with ellipsis
    }
    return content.padEnd(width);
  };

  // Create the header row, padding each header to the calculated column width
  const headerLine =
    "| " +
    formattedHeaders
      .map((header, index) => truncateAndPad(header, columnWidths[index] as number))
      .join(" | ") +
    " |";

  // Create the separator line, using the calculated widths
  const separatorLine =
    "| " + columnWidths.map((width) => "-".repeat(width)).join(" | ") + " |";

  // Create the data rows, padding each cell to its respective column width
  const dataLines = rows.map((record) => {
    const cells = headers.map(
      (header, index) =>
        truncateAndPad(String(record[header] || ""), columnWidths[index] as number),
    );
    return "| " + cells.join(" | ") + " |";
  });

  // 5. Combine all parts into the final Markdown string
  return [headerLine, separatorLine, ...dataLines].join("\n");
}

/**
 * Transform table data to chart data for visualization
 *
 * @param tableData - Table data from server (format: "table")
 * @returns Chart data (format: "chart") or null if cannot transform
 *
 * Algorithm:
 * 1. Find numeric column (value column) - first column with parseable numbers
 * 2. Find label column - first non-numeric column (usually app_name/application_name)
 * 3. Extract labels and values from rows
 * 4. Return chart data structure
 */
export function transformTableToChart(tableData: TableData): ChartData | null {
  const { headers, rows } = tableData;

  if (!headers || headers.length === 0 || !rows || rows.length === 0) {
    return null;
  }

  // 1. Find value column (first numeric column)
  let valueColumn: string | null = null;
  for (const header of headers) {
    const firstValue = rows[0]?.[header];
    if (firstValue !== undefined && firstValue !== null && firstValue !== "") {
      const parsed = parseFloat(String(firstValue));
      if (!isNaN(parsed)) {
        valueColumn = header;
        break;
      }
    }
  }

  if (!valueColumn) {
    return null; // No numeric column found
  }

  // 2. Find label column (first non-numeric column, preferably app_name or application_name)
  let labelColumn: string | null = null;

  // Prioritize common label column names
  const preferredLabels = ["application_name", "app_name", "name", "project", "service"];
  for (const preferred of preferredLabels) {
    if (headers.includes(preferred)) {
      labelColumn = preferred;
      break;
    }
  }

  // If no preferred column, use first non-numeric column
  if (!labelColumn) {
    for (const header of headers) {
      if (header === valueColumn) continue; // Skip value column
      const firstValue = rows[0]?.[header];
      if (firstValue !== undefined && firstValue !== null && firstValue !== "") {
        const parsed = parseFloat(String(firstValue));
        if (isNaN(parsed)) {
          labelColumn = header;
          break;
        }
      }
    }
  }

  if (!labelColumn) {
    return null; // No label column found
  }

  // 3. Extract labels and values
  const labels: string[] = [];
  const values: number[] = [];

  for (const row of rows) {
    const label = String(row[labelColumn] || "Unknown");
    const valueStr = String(row[valueColumn] || "0");
    const value = parseFloat(valueStr);

    if (!isNaN(value)) {
      labels.push(label);
      values.push(value);
    }
  }

  if (labels.length === 0 || values.length === 0) {
    return null; // No valid data
  }

  // 4. Return chart data
  return {
    format: "chart",
    chartType: "bar",
    labels,
    values,
    valueColumn,
    labelColumn,
  };
}

/**
 * Render chart data as ASCII bar chart (markdown-friendly)
 *
 * @param chartData - Chart data (format: "chart")
 * @returns Markdown-formatted ASCII bar chart
 *
 * Example output:
 * ```
 * CPTK         ████████████ 1200ms
 * eWallet      ██████████████████████ 2200ms
 * CMDM         ████████ 800ms
 * ```
 */
export function toMarkdownChart(chartData: ChartData): string {
  const { labels, values, valueColumn } = chartData;

  if (labels.length === 0 || values.length === 0) {
    return "_(No data to display)_";
  }

  // 1. Calculate max value for scaling
  const maxValue = Math.max(...values);

  // 2. Calculate max label width for alignment
  const maxLabelWidth = Math.max(...labels.map(label => label.length));

  // 3. Calculate bar width (max 40 characters for terminal readability)
  const maxBarWidth = 40;

  // 4. Build chart lines
  const chartLines = labels.map((label, index) => {
    const value = values[index] as number;
    const barWidth = Math.round((value / maxValue) * maxBarWidth);
    const bar = "█".repeat(barWidth);
    const paddedLabel = label.padEnd(maxLabelWidth);

    return `${paddedLabel}  ${bar} ${value}`;
  });

  // 5. Add header
  const header = `**${valueColumn}** (Bar Chart)`;

  // 6. Combine into markdown code block
  return `${header}\n\`\`\`\n${chartLines.join("\n")}\n\`\`\``;
}

/**
 * Transform ChartData to Chart.js compatible format
 *
 * @param chartData - Internal chart data format
 * @returns Chart.js compatible object (works with any chart library: Chart.js, Recharts, Plotly)
 *
 * Output format:
 * {
 *   type: "bar",
 *   data: {
 *     labels: ["CPTK", "eWallet", "CMDM"],
 *     datasets: [{
 *       label: "p95_latency_ms",
 *       data: [1200, 2200, 800],
 *       backgroundColor: "rgba(54, 162, 235, 0.6)",
 *       borderColor: "rgba(54, 162, 235, 1)",
 *       borderWidth: 1
 *     }]
 *   },
 *   options: { ... }
 * }
 */
export function transformChartDataToChartJS(chartData: ChartData) {
  const { labels, values, valueColumn, labelColumn, chartType } = chartData;

  return {
    type: chartType,  // 'bar'
    data: {
      labels: labels,  // Y-axis labels (e.g., app names)
      datasets: [
        {
          label: valueColumn,  // Dataset label (e.g., "p95_latency_ms")
          data: values,  // Numeric values
          backgroundColor: 'rgba(54, 162, 235, 0.6)',  // Blue bars
          borderColor: 'rgba(54, 162, 235, 1)',
          borderWidth: 1
        }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      indexAxis: 'y',  // Horizontal bar chart (easier to read labels)
      plugins: {
        legend: {
          display: true,
          position: 'top' as const
        },
        title: {
          display: true,
          text: `${valueColumn} by ${labelColumn}`
        },
        tooltip: {
          enabled: true
        }
      },
      scales: {
        x: {
          beginAtZero: true,
          title: {
            display: true,
            text: valueColumn
          }
        },
        y: {
          title: {
            display: true,
            text: labelColumn
          }
        }
      }
    }
  };
};
