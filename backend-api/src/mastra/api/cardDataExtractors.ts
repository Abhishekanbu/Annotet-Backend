/**
 * Card Data Extractors
 * ====================
 * Helper functions to extract structured data from card API responses
 * and MCP tool results for storage in CardContext.
 *
 * These extractors convert various card formats (performance, functional, etc.)
 * into standardized dataframe/chart/table structures for LLM consumption.
 */

import type { CardRawData, ToolResult, CardType } from "../types/cardContext";

/**
 * Detect if data is UI blocks instead of raw data.
 * UI blocks have structure: [{id, type: "data"|"chart"|"table", ...}]
 * Raw data has structure: {p95_latency_ms: 1250, monthly_trend: [...], ...}
 *
 * FIX: Check ALL elements in array, not just first element.
 * This prevents bugs when array has mixed types.
 *
 * @param data - Data to check
 * @returns true if data is UI blocks (indicates caller bug)
 */
function isUIBlocks(data: any): boolean {
  if (!Array.isArray(data) || data.length === 0) return false;

  // Check if ANY element is a UI block (not just first)
  // UI blocks always have 'type' field with specific values
  return data.some(item =>
    item?.type &&
    (item.type === "data" || item.type === "chart" || item.type === "table")
  );
}

/**
 * Extract dataframe-like array from card response.
 * Converts various card data formats into row-based structure.
 *
 * @param cardData - Raw card response data
 * @param cardType - Type of card (performance, functional, etc.)
 * @returns Array of row objects or undefined
 */
export function extractDataframeFromCard(
  cardData: any,
  cardType: CardType
): any[] | undefined {
  if (!cardData) return undefined;

  // Guard: Detect UI blocks (indicates bug in caller - should receive raw data)
  if (isUIBlocks(cardData)) {
    console.error(
      `[Extractor] ❌ BUG: Received UI blocks for ${cardType}! ` +
      `Expected raw data object. First block type: ${cardData[0]?.type}. ` +
      `Extraction will return empty. Check cardsApi.ts data passing.`
    );
    return undefined; // Cannot extract from UI blocks
  }

  try {
    switch (cardType) {
      case "performance": {
        // Priority 1: Extract weekly trend data (most recent format)
        if (cardData.weekly_trend && Array.isArray(cardData.weekly_trend)) {
          return cardData.weekly_trend
            .filter((item: any) => item != null)
            .map((item: any) => ({
              week: item?.week || item?.period || "Unknown",
              avg_latency_ms: item?.avgLatency || item?.avg_latency_ms || 0,
              period_start: item?.periodStart || "",
              period_end: item?.periodEnd || "",
            }));
        }

        // Priority 2: Extract daily data (raw from DatadogPerformanceClient)
        if (cardData.daily_data && Array.isArray(cardData.daily_data)) {
          return cardData.daily_data.filter((item: any) => item != null);
        }

        // Priority 3: Extract from 'rows' field (table format)
        if (cardData.rows && Array.isArray(cardData.rows)) {
          return cardData.rows.filter((row: any) => row != null);
        }

        // Priority 4: Extract monthly trend data
        if (cardData.monthly_trend && Array.isArray(cardData.monthly_trend)) {
          return cardData.monthly_trend
            .filter((item: any) => item != null)
            .map((item: any) => ({
              month: item?.month || item?.x || "Unknown",
              avg_latency_ms: item?.avgLatencyMs || item?.y || item?.avg_latency_ms || 0,
              avg_page_load_ms: item?.avgPageLoadMs || item?.avg_page_load_ms || 0,
              data_points: item?.dataPoints || item?.data_points || 0,
            }));
        }

        // Priority 5: Extract sprints data
        if (cardData.sprints && Array.isArray(cardData.sprints)) {
          return cardData.sprints
            .filter((sprint: any) => sprint != null)
            .map((sprint: any) => ({
              sprint_number: sprint?.sprintNumber || 0,
              avg_latency: sprint?.avgLatency || 0,
              period_start: sprint?.periodStart || "",
              period_end: sprint?.periodEnd || "",
            }));
        }
        break;
      }

      case "functional": {
        // Extract defect data by severity
        if (cardData.total_open_defects !== undefined) {
          return [
            {
              metric: "Total Open Defects",
              value: cardData.total_open_defects,
            },
            {
              metric: "Critical Severity",
              value: cardData.critical_severity,
            },
            {
              metric: "High Severity",
              value: cardData.high_severity,
            },
            {
              metric: "Medium Severity",
              value: cardData.medium_severity,
            },
            {
              metric: "Low Severity",
              value: cardData.low_severity,
            },
          ];
        }
        break;
      }

      case "quality": {
        // Extract code quality metrics
        if (cardData.overall_quality_rating !== undefined) {
          return [
            {
              metric: "Overall Quality Rating",
              value: cardData.overall_quality_rating,
            },
            {
              metric: "Critical Vulnerabilities",
              value: cardData.critical_vulnerabilities,
            },
            {
              metric: "High Vulnerabilities",
              value: cardData.high_vulnerabilities,
            },
            {
              metric: "Code Coverage",
              value: cardData.code_coverage,
            },
            {
              metric: "Last Analysis",
              value: cardData.last_analysis,
            },
          ];
        }
        // Fallback: extract sprint metrics
        if (cardData.sprintMetrics && Array.isArray(cardData.sprintMetrics)) {
          return cardData.sprintMetrics;
        }
        break;
      }

      case "operational": {
        // Extract operational metrics
        if (cardData.uptime_30d !== undefined) {
          return [
            { metric: "Uptime (30d)", value: cardData.uptime_30d },
            {
              metric: "Total Incidents (30d)",
              value: cardData.total_incidents_30d,
            },
            { metric: "Avg MTTA (min)", value: cardData.avg_mtta_min },
            { metric: "Avg MTTR (min)", value: cardData.avg_mttr_min },
            { metric: "System Status", value: cardData.system_status },
          ];
        }
        break;
      }

      case "sprintdata": {
        // Extract sprint team metrics
        if (cardData?.teamInfo) {
          const rows: any[] = [];

          // Add team info
          if (cardData.teamInfo?.teamName) {
            rows.push({
              category: "Team",
              metric: "Team Name",
              value: cardData.teamInfo.teamName,
            });
          }
          if (cardData.teamInfo?.teamSize) {
            rows.push({
              category: "Team",
              metric: "Team Size",
              value: cardData.teamInfo.teamSize,
            });
          }

          // Add sprint metrics
          if (cardData?.currentSprint) {
            rows.push(
              {
                category: "Current Sprint",
                metric: "Sprint Name",
                value: cardData.currentSprint?.sprintName || "Unknown",
              },
              {
                category: "Current Sprint",
                metric: "Completed Story Points",
                value: cardData.currentSprint?.completedStoryPoints || 0,
              },
              {
                category: "Current Sprint",
                metric: "Total Story Points",
                value: cardData.currentSprint?.totalStoryPoints || 0,
              }
            );
          }

          // Add defect metrics
          if (cardData.defectMetrics) {
            rows.push(
              {
                category: "Defects",
                metric: "Open Defects",
                value: cardData.defectMetrics.openDefects,
              },
              {
                category: "Defects",
                metric: "Critical Defects",
                value: cardData.defectMetrics.criticalDefects,
              }
            );
          }

          return rows;
        }
        break;
      }

      case "umbrella": {
        // Extract Cisco Umbrella DNS Security metrics
        const umbrellaRows: any[] = [];
        if (cardData.coverage_percent !== undefined)
          umbrellaRows.push({ metric: "Endpoint Coverage %", value: cardData.coverage_percent });
        if (cardData.version_compliance_percent !== undefined)
          umbrellaRows.push({ metric: "Version Compliance %", value: cardData.version_compliance_percent });
        if (cardData.total_endpoints !== undefined)
          umbrellaRows.push({ metric: "Total Endpoints", value: cardData.total_endpoints });
        if (cardData.active_endpoints !== undefined)
          umbrellaRows.push({ metric: "Active Endpoints", value: cardData.active_endpoints });
        if (cardData.not_installed !== undefined)
          umbrellaRows.push({ metric: "Not Installed", value: cardData.not_installed });
        if (cardData.compliant_count !== undefined)
          umbrellaRows.push({ metric: "Compliant", value: cardData.compliant_count });
        if (cardData.outdated_count !== undefined)
          umbrellaRows.push({ metric: "Version Outdated", value: cardData.outdated_count });
        if (cardData.swg_coverage_percent !== undefined)
          umbrellaRows.push({ metric: "SWG Coverage %", value: cardData.swg_coverage_percent });
        if (cardData.blocked_domains_total !== undefined)
          umbrellaRows.push({ metric: "Blocked Domains", value: cardData.blocked_domains_total });
        if (cardData.malicious_count !== undefined)
          umbrellaRows.push({ metric: "Malicious Domains", value: cardData.malicious_count });
        return umbrellaRows.length > 0 ? umbrellaRows : undefined;
      }

      case "application_info": {
        // Extract CMDB data
        const rows: any[] = [];
        if (cardData.application_owner) {
          rows.push({
            field: "Application Owner",
            value: cardData.application_owner,
          });
        }
        if (cardData.business_owner) {
          rows.push({
            field: "Business Owner",
            value: cardData.business_owner,
          });
        }
        if (cardData.install_status) {
          rows.push({ field: "Install Status", value: cardData.install_status });
        }
        if (cardData.data_hosting) {
          rows.push({ field: "Data Hosting", value: cardData.data_hosting });
        }
        if (cardData.business_criticality) {
          rows.push({
            field: "Business Criticality",
            value: cardData.business_criticality,
          });
        }
        if (cardData.data_classification) {
          rows.push({
            field: "Data Classification",
            value: cardData.data_classification,
          });
        }
        return rows.length > 0 ? rows : undefined;
      }

      default:
        // Generic fallback: try to convert object to key-value pairs
        if (typeof cardData === "object" && !Array.isArray(cardData)) {
          return Object.entries(cardData).map(([key, value]) => ({
            field: key,
            value: value,
          }));
        }
    }
  } catch (error) {
    console.error(
      `[CardDataExtractors] Error extracting dataframe from ${cardType}:`,
      error
    );
  }

  return undefined;
}

/**
 * Extract chart configuration and data from card response.
 * Used for visualizations like trend graphs, pie charts, etc.
 *
 * @param cardData - Raw card response data
 * @param cardType - Type of card
 * @returns Chart configuration or undefined
 */
export function extractChartDataFromCard(
  cardData: any,
  cardType: CardType
):
  | { type: string; data: any[]; config?: Record<string, any> }
  | undefined {
  if (!cardData) return undefined;

  try {
    switch (cardType) {
      case "performance": {
        // Extract trend graph data
        if (cardData.monthly_trend && Array.isArray(cardData.monthly_trend)) {
          return {
            type: "line",
            data: cardData.monthly_trend.map((item: any) => ({
              x: item.month || item.x,
              y: item.avgLatencyMs || item.y || item.avg_latency_ms || 0,
            })),
            config: {
              xAxisLabel: "Month",
              yAxisLabel: "Latency (ms)",
              title:
                cardData.graph_title ||
                `Performance Trend - Last ${cardData.monthly_trend.length} Months`,
            },
          };
        }
        break;
      }

      case "functional": {
        // Pie chart for severity distribution
        const severityData = [];
        if (cardData.critical_severity)
          severityData.push({
            name: "Critical",
            value: cardData.critical_severity,
          });
        if (cardData.high_severity)
          severityData.push({ name: "High", value: cardData.high_severity });
        if (cardData.medium_severity)
          severityData.push({ name: "Medium", value: cardData.medium_severity });
        if (cardData.low_severity)
          severityData.push({ name: "Low", value: cardData.low_severity });

        if (severityData.length > 0) {
          return {
            type: "pie",
            data: severityData,
            config: {
              title: "Defect Severity Distribution",
            },
          };
        }
        break;
      }

      case "quality": {
        // Bar chart for sprint metrics
        if (cardData.sprintMetrics && Array.isArray(cardData.sprintMetrics)) {
          return {
            type: "bar",
            data: cardData.sprintMetrics.map((sprint: any) => ({
              x: sprint.sprintName || sprint.sprint_name,
              y: sprint.qualityScore || sprint.quality_score || 0,
            })),
            config: {
              xAxisLabel: "Sprint",
              yAxisLabel: "Quality Score",
              title: "Code Quality by Sprint",
            },
          };
        }
        break;
      }

      case "sprintdata": {
        // Sprint velocity chart
        if (
          cardData.sprintVelocity &&
          Array.isArray(cardData.sprintVelocity)
        ) {
          return {
            type: "bar",
            data: cardData.sprintVelocity.map((item: any) => ({
              x: item.sprintName,
              y: item.completedStoryPoints,
            })),
            config: {
              xAxisLabel: "Sprint",
              yAxisLabel: "Story Points",
              title: "Sprint Velocity",
            },
          };
        }
        break;
      }
    }
  } catch (error) {
    console.error(
      `[CardDataExtractors] Error extracting chart data from ${cardType}:`,
      error
    );
  }

  return undefined;
}

/**
 * Extract table data (headers + rows) from card response.
 *
 * @param cardData - Raw card response data
 * @param cardType - Type of card
 * @returns Table data or undefined
 */
export function extractTableDataFromCard(
  cardData: any,
  cardType: CardType
): { headers: string[]; rows: any[] } | undefined {
  if (!cardData) return undefined;

  try {
    // For most card types, convert dataframe to table format
    const dataframe = extractDataframeFromCard(cardData, cardType);
    if (dataframe && dataframe.length > 0) {
      const headers = Object.keys(dataframe[0]);
      return {
        headers,
        rows: dataframe,
      };
    }
  } catch (error) {
    console.error(
      `[CardDataExtractors] Error extracting table data from ${cardType}:`,
      error
    );
  }

  return undefined;
}

/**
 * Extract key-value metrics from card response.
 * Used for primary metrics display (P95 latency, uptime, etc.)
 *
 * @param cardData - Raw card response data
 * @param cardType - Type of card
 * @returns Metrics object or undefined
 */
export function extractMetricsFromCard(
  cardData: any,
  cardType: CardType
): Record<string, any> | undefined {
  if (!cardData) return undefined;

  const metrics: Record<string, any> = {};

  try {
    switch (cardType) {
      case "performance": {
        if (cardData.p95_latency_ms !== undefined)
          metrics.p95_latency_ms = cardData.p95_latency_ms;
        if (cardData.avg_page_load_ms !== undefined)
          metrics.avg_page_load_ms = cardData.avg_page_load_ms;
        if (cardData.status_color)
          metrics.status_color = cardData.status_color;
        if (cardData.trendDirection)
          metrics.trend_direction = cardData.trendDirection;
        if (cardData.trendAnalysis)
          metrics.trend_analysis = cardData.trendAnalysis;
        break;
      }

      case "functional": {
        if (cardData.total_open_defects !== undefined)
          metrics.total_open_defects = cardData.total_open_defects;
        if (cardData.critical_severity !== undefined)
          metrics.critical_severity = cardData.critical_severity;
        if (cardData.high_severity !== undefined)
          metrics.high_severity = cardData.high_severity;
        break;
      }

      case "quality": {
        if (cardData.overall_quality_rating)
          metrics.overall_quality_rating = cardData.overall_quality_rating;
        if (cardData.critical_vulnerabilities !== undefined)
          metrics.critical_vulnerabilities = cardData.critical_vulnerabilities;
        if (cardData.code_coverage)
          metrics.code_coverage = cardData.code_coverage;
        break;
      }

      case "operational": {
        if (cardData.uptime_30d) metrics.uptime_30d = cardData.uptime_30d;
        if (cardData.total_incidents_30d !== undefined)
          metrics.total_incidents_30d = cardData.total_incidents_30d;
        if (cardData.avg_mtta_min) metrics.avg_mtta_min = cardData.avg_mtta_min;
        if (cardData.avg_mttr_min) metrics.avg_mttr_min = cardData.avg_mttr_min;
        if (cardData.system_status)
          metrics.system_status = cardData.system_status;
        break;
      }

      case "sprintdata": {
        if (cardData.teamInfo?.teamSize)
          metrics.team_size = cardData.teamInfo.teamSize;
        if (cardData.currentSprint?.completedStoryPoints)
          metrics.completed_story_points =
            cardData.currentSprint.completedStoryPoints;
        if (cardData.defectMetrics?.openDefects)
          metrics.open_defects = cardData.defectMetrics.openDefects;
        break;
      }

      case "umbrella": {
        if (cardData.coverage_percent !== undefined)
          metrics.coverage_percent = cardData.coverage_percent;
        if (cardData.version_compliance_percent !== undefined)
          metrics.version_compliance_percent = cardData.version_compliance_percent;
        if (cardData.total_endpoints !== undefined)
          metrics.total_endpoints = cardData.total_endpoints;
        if (cardData.active_endpoints !== undefined)
          metrics.active_endpoints = cardData.active_endpoints;
        if (cardData.not_installed !== undefined)
          metrics.not_installed = cardData.not_installed;
        if (cardData.swg_coverage_percent !== undefined)
          metrics.swg_coverage_percent = cardData.swg_coverage_percent;
        if (cardData.blocked_domains_total !== undefined)
          metrics.blocked_domains_total = cardData.blocked_domains_total;
        if (cardData.malicious_count !== undefined)
          metrics.malicious_count = cardData.malicious_count;
        break;
      }

      case "application_info": {
        if (cardData.application_owner)
          metrics.application_owner = cardData.application_owner;
        if (cardData.business_criticality)
          metrics.business_criticality = cardData.business_criticality;
        if (cardData.install_status)
          metrics.install_status = cardData.install_status;
        break;
      }
    }
  } catch (error) {
    console.error(
      `[CardDataExtractors] Error extracting metrics from ${cardType}:`,
      error
    );
  }

  return Object.keys(metrics).length > 0 ? metrics : undefined;
}

/**
 * Extract MCP tool results from workflow execution.
 * Used to capture which tools were called and their results.
 *
 * @param toolResults - Array of tool call results from workflow
 * @returns Formatted tool results or undefined
 */
export function extractToolResults(
  toolResults: any[] | undefined
): ToolResult[] | undefined {
  if (!toolResults || !Array.isArray(toolResults) || toolResults.length === 0) {
    return undefined;
  }

  try {
    return toolResults
      .filter((tool) => tool.toolName && tool.result !== undefined)
      .map((tool) => ({
        toolName: tool.toolName,
        result: tool.result,
        executionTimeMs: tool.executionTimeMs || tool.execution_time_ms,
      }));
  } catch (error) {
    console.error("[CardDataExtractors] Error extracting tool results:", error);
    return undefined;
  }
}

/**
 * Extract UI rendering hints from card response.
 * Used to reconstruct the card UI for context display.
 *
 * @param cardResponse - Full card API response
 * @returns UI hints object
 */
export function extractUIHints(cardResponse: any): {
  title: string;
  contentType: string;
  primaryMetric?: { label: string; value: string; valueColor?: string };
} {
  const title = cardResponse.card_name
    ? `${cardResponse.card_name.charAt(0).toUpperCase()}${cardResponse.card_name.slice(1)} Card`
    : "Card";

  // Determine content type from data structure
  let contentType = "metric-list"; // default

  if (cardResponse.data) {
    const data = cardResponse.data;

    // Check if it's a multi-project response (keyed by project names)
    if (
      typeof data === "object" &&
      !Array.isArray(data) &&
      cardResponse.application_names
    ) {
      contentType = "multi-field-two-column";
    }
    // Check if it's a dashboard (all cards)
    else if (
      data.performance ||
      data.functional ||
      data.quality ||
      data.operational
    ) {
      contentType = "multi-field-two-column";
    }
    // Check if it has chart data
    else if (
      data.monthly_trend ||
      data.sprintMetrics ||
      data.sprintVelocity
    ) {
      contentType = "chart";
    }
    // Check if it has tabular data
    else if (
      data.defectMetrics ||
      (Array.isArray(data) && data.length > 0 && data[0].rows)
    ) {
      contentType = "table";
    }
  }

  // Extract primary metric based on card type
  let primaryMetric: { label: string; value: string; valueColor?: string } | undefined;

  if (cardResponse.card_name === "performance" && cardResponse.data) {
    const p95 = cardResponse.data.p95_latency_ms;
    const status = cardResponse.data.status_color;
    if (p95 !== undefined && p95 !== null) {
      primaryMetric = {
        label: "P95 Latency",
        value: `${Math.round(p95)}ms`,
        valueColor:
          status === "Green"
            ? "#10b981"
            : status === "Yellow"
              ? "#f59e0b"
              : "#ef4444",
      };
    }
  } else if (
    cardResponse.card_name === "functional" &&
    cardResponse.data
  ) {
    const total = cardResponse.data.total_open_defects;
    if (total !== undefined) {
      primaryMetric = {
        label: "Total Open Defects",
        value: String(total),
        valueColor: total > 10 ? "#ef4444" : total > 5 ? "#f59e0b" : "#10b981",
      };
    }
  } else if (cardResponse.card_name === "operational" && cardResponse.data) {
    const uptime = cardResponse.data.uptime_30d;
    if (uptime !== undefined) {
      primaryMetric = {
        label: "Uptime (30d)",
        value: uptime,
        valueColor: uptime.includes("99.9") ? "#10b981" : "#f59e0b",
      };
    }
  }

  return {
    title,
    contentType,
    primaryMetric,
  };
}

/**
 * Convenience function to extract all data from a card response at once.
 * Returns a complete CardRawData object ready for storage.
 *
 * @param cardResponse - Full card API response
 * @param cardType - Type of card
 * @returns CardRawData object
 */
export function extractAllCardData(
  cardResponse: any,
  cardType: CardType
): {
  rawData: CardRawData;
  uiHints: ReturnType<typeof extractUIHints>;
  toolsUsed: string[];
  toolResults?: ToolResult[];
} {
  // CRITICAL: ALWAYS store full response as fallback (data structures can change)
  // This ensures LLM always has complete context even if extraction fails
  const rawData: CardRawData = {
    rawResponse: cardResponse, // FULL response (including data, status, metadata, etc.)
    // Also extract structured data for easier consumption (best effort)
    dataframe: extractDataframeFromCard(cardResponse.data || cardResponse, cardType),
    chartData: extractChartDataFromCard(cardResponse.data || cardResponse, cardType),
    tableData: extractTableDataFromCard(cardResponse.data || cardResponse, cardType),
    metrics: extractMetricsFromCard(cardResponse.data || cardResponse, cardType),
  };

  // Log extraction results for debugging (helps catch UI blocks bug)
  const inputType = Array.isArray(cardResponse.data) ? 'array' : typeof cardResponse.data;
  const inputSample = JSON.stringify(cardResponse.data)?.substring(0, 150);

  console.log(`[Extractor] ${cardType} extraction summary:`, {
    hasRawResponse: !!rawData.rawResponse,
    dataframeRows: rawData.dataframe?.length || 0,
    chartDataPoints: rawData.chartData?.data?.length || 0,
    tableDataRows: rawData.tableData?.rows?.length || 0,
    metricsCount: rawData.metrics ? Object.keys(rawData.metrics).length : 0,
    inputType,
    inputIsUIBlocks: isUIBlocks(cardResponse.data || cardResponse),
    inputSample: inputSample || 'null'
  });

  // Warn if extraction returned empty (indicates data mismatch)
  if ((!rawData.dataframe || rawData.dataframe.length === 0) &&
      (!rawData.metrics || Object.keys(rawData.metrics).length === 0)) {
    console.warn(
      `[Extractor] ⚠️ EMPTY extraction for ${cardType}! ` +
      `Input type: ${inputType}${isUIBlocks(cardResponse.data) ? ' (UI BLOCKS DETECTED - This is a bug!)' : ''}. ` +
      `This may indicate data format mismatch.`
    );
  }

  const uiHints = extractUIHints(cardResponse);

  // Extract tool names from metadata if available
  const toolsUsed: string[] = [];
  if (cardResponse.tools_used && Array.isArray(cardResponse.tools_used)) {
    toolsUsed.push(...cardResponse.tools_used);
  }

  // Extract tool results if available
  const toolResults = extractToolResults(cardResponse.tool_results);

  return {
    rawData,
    uiHints,
    toolsUsed,
    toolResults,
  };
}
