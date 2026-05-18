/**
 * PerformanceComparisonService - Compare performance/latency metrics across multiple applications
 *
 * Provides functionality to:
 * - Compare 2-5 applications' latency metrics side by side
 * - Rank applications by performance (best to worst latency)
 * - Generate trend data for charts (22 weeks, matching single-app view)
 * - Produce AI insights about performance patterns
 */

import { DatadogPerformanceClient } from "../databases/DatadogPerformanceClient";
import { getSharedPoolManager } from "../databases/SharedPoolManager";

// =============================================================================
// TYPE DEFINITIONS
// =============================================================================

export interface PerformanceAppData {
  name: string;
  color: string;
  // Page latency (RUM - frontend)
  page: {
    current: number;      // Current P95 latency (ms)
    previous: number;     // Previous period P95 (for trend)
    p95: number;          // 95th percentile (only P95 stored in DB)
    min: number;          // Minimum P95 latency (ms)
    max: number;          // Maximum P95 latency (ms)
  } | null;
  // Service latency (APM - backend)
  service: {
    current: number;
    previous: number;
    p95: number;          // 95th percentile (only P95 stored in DB)
    min: number;          // Minimum P95 latency (ms)
    max: number;          // Maximum P95 latency (ms)
  } | null;
  requests: string;       // Total requests (formatted: "3.2M")
  rps: number;            // Requests per second (average - combined)
  pageRps: number;        // RPS from RUM pages
  serviceRps: number;     // RPS from APM services
  errorRate: number;      // Error rate percentage
  hasApmData: boolean;    // Whether app has APM (service_latency) data
}

export interface PerformanceTrendData {
  page: Record<string, { latency: number[]; requests: number[] }>;
  service: Record<string, { latency: number[]; requests: number[] }>;
}

export interface PerformanceComparisonInsight {
  type: 'positive' | 'warning' | 'alert';
  title: string;
  description: string;
  appHighlight?: string;
}

// Load correlation insight for charts
export interface LoadCorrelationInsight {
  type: 'warning' | 'alert' | 'success' | 'info';
  icon: string;
  message: string;
}

// Structured AI insight (no HTML)
export interface StructuredAIInsight {
  bestPerformer: {
    appName: string;
    pageLatency: number | null;
    serviceLatency: number | null;
  } | null;
  correlations: {
    type: 'warning' | 'success' | 'info';
    appName: string;
    message: string;
  }[];
}

export interface PerformanceComparisonResult {
  apps: PerformanceAppData[];
  trendData: PerformanceTrendData;
  weekLabels: string[];
  insights: PerformanceComparisonInsight[];
  aiInsight: StructuredAIInsight;
  pageCorrelation: LoadCorrelationInsight;   // Data-driven insight for page chart
  serviceCorrelation: LoadCorrelationInsight; // Data-driven insight for service chart
  generated_at: string;
  timePeriodDays: number;
}

// Color palette for applications (supports all-apps dashboard with many apps)
const APP_COLORS = [
  '#3b82f6',  // Blue
  '#10b981',  // Green
  '#8b5cf6',  // Purple
  '#ec4899',  // Pink
  '#f59e0b',  // Amber
  '#06b6d4',  // Cyan
  '#f97316',  // Orange
  '#14b8a6',  // Teal
  '#6366f1',  // Indigo
  '#22c55e',  // Emerald
  '#e11d48',  // Rose
  '#0ea5e9',  // Sky
  '#a855f7',  // Violet
  '#84cc16',  // Lime
  '#ef4444',  // Red
  '#d946ef',  // Fuchsia
  '#eab308',  // Yellow
  '#64748b',  // Slate
  '#fb923c',  // Light Orange
  '#2dd4bf',  // Light Teal
  '#818cf8',  // Light Indigo
  '#a3e635',  // Light Lime
  '#f43f5e',  // Light Rose
  '#38bdf8',  // Light Sky
  '#4ade80',  // Light Green
  '#c026d3',  // Dark Fuchsia
  '#34d399',  // Medium Emerald
  '#60a5fa',  // Light Blue
  '#c084fc',  // Light Purple
  '#f87171',  // Light Red
] as const;

// =============================================================================
// SERVICE IMPLEMENTATION
// =============================================================================

export class PerformanceComparisonService {
  private static instance: PerformanceComparisonService | null = null;
  private datadogClient: DatadogPerformanceClient;

  constructor() {
    this.datadogClient = new DatadogPerformanceClient();
  }

  static getInstance(): PerformanceComparisonService {
    if (!PerformanceComparisonService.instance) {
      PerformanceComparisonService.instance = new PerformanceComparisonService();
    }
    return PerformanceComparisonService.instance;
  }

  /**
   * Compare performance metrics for multiple applications
   * @param appNames - Array of application names to compare (2-5 apps)
   * @param days - Number of days for trend data (default: 180; API overrides to 30 for comparison cards)
   */
  async compareApplications(
    appNames: string[],
    days: number = 180
  ): Promise<PerformanceComparisonResult> {
    console.log(`[PerformanceComparisonService] Comparing ${appNames.length} applications: ${appNames.join(', ')}`);

    if (appNames.length < 2) {
      throw new Error('At least 2 applications required for comparison');
    }

    // Use wider window for chart trends AND min/max alignment
    const chartDays = Math.max(days * 2, 60); // 60 days for charts + min/max
    // Fetch data using chartDays so min/max aligns with chart; card "current" = latest week (unaffected)
    const appDataPromises = appNames.map((name, idx) =>
      this.fetchAppPerformanceData(name, idx, chartDays)
    );

    const appResults = await Promise.allSettled(appDataPromises);

    // Collect successful results
    const apps: PerformanceAppData[] = [];
    const appsNotFound: string[] = [];

    appResults.forEach((result, idx) => {
      if (result.status === 'fulfilled' && result.value) {
        apps.push(result.value);
      } else {
        appsNotFound.push(appNames[idx] || 'Unknown');
        console.warn(`[PerformanceComparisonService] Failed to fetch data for ${appNames[idx]}:`,
          result.status === 'rejected' ? result.reason : 'No data returned');
      }
    });

    if (apps.length === 0) {
      throw new Error(`No performance data found for any of the requested applications: ${appNames.join(', ')}`);
    }

    // Generate trend data — use chartDays (60) for wider trend visibility in graphs
    const trendData = await this.generateTrendData(apps.map(a => a.name), chartDays);
    // Derive week count from actual data (use max weeks across all apps)
    const allWeekCounts = [
      ...Object.values(trendData.page).map((d: any) => d.latency?.length || 0),
      ...Object.values(trendData.service).map((d: any) => d.latency?.length || 0),
    ];
    const numWeeks = Math.max(...allWeekCounts, 0) || Math.floor(days / 7);
    const weekLabels = this.generateWeekLabels(numWeeks);

    // Generate insights
    const insights = this.generateInsights(apps, appsNotFound);

    // Generate data-driven correlation insights
    const pageCorrelation = this.generateLoadCorrelationInsight(trendData.page, weekLabels, 'page');
    const serviceCorrelation = this.generateLoadCorrelationInsight(trendData.service, weekLabels, 'service');

    // Generate AI insight with trend data for traffic correlation
    const aiInsight = this.generateAIInsightWithCorrelation(apps, trendData);

    return {
      apps,
      trendData,
      weekLabels,
      insights,
      aiInsight,
      pageCorrelation,
      serviceCorrelation,
      generated_at: new Date().toISOString(),
      timePeriodDays: days,
    };
  }

  /**
   * Fetch performance data for a single application
   * Uses actual P50/P95/P99 percentiles from raw database data (not from daily averages)
   */
  private async fetchAppPerformanceData(
    appName: string,
    colorIndex: number,
    days: number
  ): Promise<PerformanceAppData | null> {
    try {
      console.log(`[PerformanceComparisonService] Fetching data for ${appName}...`);

      // Get ACTUAL percentiles from raw data (not from daily averages)
      const actualPercentiles = await this.datadogClient.getActualPercentiles(appName, days);

      // Check if app has ANY data (APM service_latency OR RUM page_load_time)
      const hasApmData = actualPercentiles.dataPoints > 0;
      const hasRumData = actualPercentiles.hasRumData;

      if (!hasApmData && !hasRumData) {
        console.warn(`[PerformanceComparisonService] No data found for ${appName}`);
        return null;
      }

      // Get trend data for previous period comparison and time-based min/max
      const trendResult = await this.datadogClient.getComprehensiveDailyTrend(appName, days);
      const weeklyTrend = trendResult.weeklyTrend || [];

      // Use latest week for "current" values and prior week for "previous" (matches left-side per-week display)
      const latestWeek = weeklyTrend[0]; // Most recent week (sorted DESC)
      const priorWeek = weeklyTrend[1];  // Week before latest

      // Latest week metrics
      const latestPageMs = latestWeek ? parseFloat(latestWeek.avg_page_load_ms) || 0 : 0;
      const latestServiceMs = latestWeek ? parseFloat(latestWeek.avg_latency_ms) || 0 : 0;
      const latestRps = latestWeek ? parseFloat(latestWeek.avg_rps) || 0 : 0;
      const latestPageRps = latestWeek ? parseFloat((latestWeek as any).avg_page_rps) || 0 : 0;
      const latestServiceRps = latestWeek ? parseFloat((latestWeek as any).avg_service_rps) || 0 : 0;

      // Prior week metrics (for trend comparison)
      const priorPageMs = priorWeek ? parseFloat(priorWeek.avg_page_load_ms) || 0 : 0;
      const priorServiceMs = priorWeek ? parseFloat(priorWeek.avg_latency_ms) || 0 : 0;

      // Calculate Min/Max across TIME (weekly), not across identifiers
      const weeklyPageVals = weeklyTrend
        .map((w: any) => parseFloat(w.avg_page_load_ms) || 0)
        .filter((v: number) => v > 0);
      const weeklyServiceVals = weeklyTrend
        .map((w: any) => parseFloat(w.avg_latency_ms) || 0)
        .filter((v: number) => v > 0);

      const pageMinTime = weeklyPageVals.length > 0 ? Math.round(Math.min(...weeklyPageVals)) : 0;
      const pageMaxTime = weeklyPageVals.length > 0 ? Math.round(Math.max(...weeklyPageVals)) : 0;
      const serviceMinTime = weeklyServiceVals.length > 0 ? Math.round(Math.min(...weeklyServiceVals)) : 0;
      const serviceMaxTime = weeklyServiceVals.length > 0 ? Math.round(Math.max(...weeklyServiceVals)) : 0;

      // Resolve canonical name for display
      const sharedManager = getSharedPoolManager();
      const canonicalName = await sharedManager.resolveProjectName(appName);
      const displayName = canonicalName || appName;

      // Use latest week as "current" (fallback to period-wide P95 if no weekly data)
      const currentPageLoad = latestPageMs > 0 ? Math.round(latestPageMs) : Math.round(actualPercentiles.avgPageLoadMs);
      const currentLatency = latestServiceMs > 0 ? Math.round(latestServiceMs) : Math.round(actualPercentiles.avgLatency);
      const currentRps = latestRps > 0 ? latestRps : actualPercentiles.avgRps;

      // Only show page latency if there's actual RUM data in the database
      const hasRealPageData = actualPercentiles.hasRumData && (latestPageMs > 0 || actualPercentiles.avgPageLoadMs > 0);

      return {
        name: displayName,
        color: APP_COLORS[colorIndex % APP_COLORS.length] || APP_COLORS[0],
        // Page latency - latest week current, prior week previous, full-range min/max
        page: hasRealPageData ? {
          current: currentPageLoad,
          previous: priorPageMs > 0 ? Math.round(priorPageMs) : currentPageLoad,
          p95: Math.round(actualPercentiles.pageP95),
          min: pageMinTime > 0 ? pageMinTime : actualPercentiles.pageMinMs,
          max: pageMaxTime > 0 ? pageMaxTime : actualPercentiles.pageMaxMs,
        } : null,
        // Service latency - latest week current, prior week previous, full-range min/max
        service: currentLatency > 0 ? {
          current: currentLatency,
          previous: priorServiceMs > 0 ? Math.round(priorServiceMs) : currentLatency,
          p95: Math.round(actualPercentiles.p95),
          min: serviceMinTime > 0 ? serviceMinTime : actualPercentiles.serviceMinMs,
          max: serviceMaxTime > 0 ? serviceMaxTime : actualPercentiles.serviceMaxMs,
        } : null,
        requests: this.formatRps(currentRps),
        rps: currentRps,
        pageRps: latestPageRps,
        serviceRps: latestServiceRps,
        // Keep full precision for error rate (template will format for display)
        errorRate: actualPercentiles.errorRate,
        hasApmData,
      };
    } catch (error) {
      console.error(`[PerformanceComparisonService] Error fetching data for ${appName}:`, error);
      return null;
    }
  }

  /**
   * Calculate average of a metric from weekly trend rows
   */
  private avgFromWeekly(weeks: any[], field: string): number {
    const values = weeks
      .map((w: any) => parseFloat(w[field]) || 0)
      .filter((v: number) => v > 0);
    if (values.length === 0) return 0;
    return values.reduce((sum, v) => sum + v, 0) / values.length;
  }

  /**
   * Generate weekly trend data for charts
   */
  private async generateTrendData(
    appNames: string[],
    days: number
  ): Promise<PerformanceTrendData> {
    const pageTrend: Record<string, { latency: number[]; requests: number[] }> = {};
    const serviceTrend: Record<string, { latency: number[]; requests: number[] }> = {};

    for (const appName of appNames) {
      try {
        const result = await this.datadogClient.getComprehensiveDailyTrend(appName, days);

        if (result.weeklyTrend && result.weeklyTrend.length > 0) {
          // Use all weekly data (no capping) so chart aligns with card min/max
          const weeks = result.weeklyTrend.reverse();

          // Resolve display name
          const sharedManager = getSharedPoolManager();
          const displayName = await sharedManager.resolveProjectName(appName) || appName;

          // Use RPS directly (more intuitive and avoids scale issues)
          const parseRps = (rps: number) => {
            if (!rps || isNaN(rps)) return 0;
            return parseFloat(rps.toFixed(1));
          };

          // Page trend (RUM) - ONLY use actual RUM data (no estimates)
          const pageLatencies = weeks.map(w => {
            const pageLoad = parseFloat((w as any).avg_page_load_ms) || 0;
            return Math.round(pageLoad);
          });

          // Forward-fill trailing zeros (partial/missing week data shouldn't drop chart to 0)
          for (let i = pageLatencies.length - 1; i > 0; i--) {
            if (pageLatencies[i] === 0) {
              pageLatencies[i] = pageLatencies[i - 1] ?? 0;
            } else {
              break;
            }
          }

          // Only add to page trend if there's actual RUM data
          // Use page-specific RPS (RUM) — separate from service RPS
          if (pageLatencies.some(v => v > 0)) {
            const pageRpsValues = weeks.map(w => {
              const raw = (w as any).avg_page_rps;
              const parsed = parseRps(parseFloat(raw) || 0);
              return parsed;
            });
            console.log(`[PerformanceComparisonService] ${displayName} page RPS raw values:`, weeks.map(w => (w as any).avg_page_rps));
            console.log(`[PerformanceComparisonService] ${displayName} page RPS parsed:`, pageRpsValues);
            console.log(`[PerformanceComparisonService] ${displayName} service RPS raw:`, weeks.map(w => (w as any).avg_service_rps));
            pageTrend[displayName] = {
              latency: pageLatencies,
              requests: pageRpsValues,
            };
          }

          // Service trend (APM) - ONLY use actual APM data (no estimates)
          const serviceLatencies = weeks.map(w => {
            const apmLatency = parseFloat(w.avg_latency_ms) || 0;
            return Math.round(apmLatency);
          });

          // Forward-fill trailing zeros for service latency too
          for (let i = serviceLatencies.length - 1; i > 0; i--) {
            if (serviceLatencies[i] === 0) {
              serviceLatencies[i] = serviceLatencies[i - 1] ?? 0;
            } else {
              break;
            }
          }

          // Only add to service trend if there's actual APM data
          // Use service-specific RPS (APM), fall back to combined avg_rps for backward compat
          if (serviceLatencies.some(v => v > 0)) {
            serviceTrend[displayName] = {
              latency: serviceLatencies,
              requests: weeks.map(w => parseRps(parseFloat((w as any).avg_service_rps) || 0)),
            };
          }
        }
      } catch (error) {
        console.warn(`[PerformanceComparisonService] Failed to get trend for ${appName}:`, error);
      }
    }

    return { page: pageTrend, service: serviceTrend };
  }

  /**
   * Generate week labels for charts
   */
  private generateWeekLabels(numWeeks: number): string[] {
    const labels: string[] = [];
    const now = new Date();

    for (let i = numWeeks - 1; i >= 0; i--) {
      const date = new Date(now);
      date.setDate(date.getDate() - (i * 7));
      const month = date.toLocaleString('en-US', { month: 'short' });
      const day = date.getDate();
      labels.push(`${month} ${day}`);
    }

    return labels;
  }

  /**
   * Format request count for display
   */
  private formatRps(rps: number): string {
    if (rps >= 1_000_000) {
      return `${(rps / 1_000_000).toFixed(1)}M`;
    } else if (rps >= 1_000) {
      return `${(rps / 1_000).toFixed(1)}K`;
    }
    return rps.toFixed(1);
  }

  /**
   * Generate comparison insights
   */
  private generateInsights(
    apps: PerformanceAppData[],
    appsNotFound: string[]
  ): PerformanceComparisonInsight[] {
    const insights: PerformanceComparisonInsight[] = [];

    // Warning for missing apps
    if (appsNotFound.length > 0) {
      insights.push({
        type: 'warning',
        title: 'Missing Data',
        description: `No performance data available for: ${appsNotFound.join(', ')}`,
      });
    }

    // Find best and worst performers
    const withLatency = apps.filter(a => a.service || a.page);
    if (withLatency.length >= 2) {
      // Sort by combined latency (service + page average)
      const sorted = [...withLatency].sort((a, b) => {
        const aLatency = (a.service?.current || 0) + (a.page?.current || 0);
        const bLatency = (b.service?.current || 0) + (b.page?.current || 0);
        return aLatency - bLatency;
      });

      const best = sorted[0];
      const worst = sorted[sorted.length - 1];

      if (best && worst && best !== worst) {
        const bestLatency = best.service?.current || best.page?.current || 0;
        const worstLatency = worst.service?.current || worst.page?.current || 0;
        const diff = worstLatency - bestLatency;
        const pctDiff = Math.round((diff / bestLatency) * 100);

        insights.push({
          type: 'positive',
          title: 'Best Performer',
          description: `${best.name} has the lowest latency (${bestLatency}ms) - ${pctDiff}% faster than ${worst.name}`,
          appHighlight: best.name,
        });

        // Check for degradation
        const degradingApps = apps.filter(a => {
          if (a.service) {
            const change = ((a.service.current - a.service.previous) / a.service.previous) * 100;
            return change > 20;
          }
          return false;
        });

        if (degradingApps.length > 0) {
          const degraded = degradingApps[0];
          if (degraded && degraded.service) {
            const change = Math.round(((degraded.service.current - degraded.service.previous) / degraded.service.previous) * 100);
            insights.push({
              type: 'alert',
              title: 'Latency Degradation',
              description: `${degraded.name} latency increased ${change}% - consider scaling review`,
              appHighlight: degraded.name,
            });
          }
        }
      }
    }

    return insights;
  }

  /**
   * Calculate percentage change between first and last portion of an array
   */
  private calculateTrendChange(values: number[]): number {
    const validValues = values.filter(v => v > 0);
    if (validValues.length < 4) return 0;

    // Compare first 3 values with last 3 values
    const firstHalf = validValues.slice(0, 3);
    const lastHalf = validValues.slice(-3);

    const avgFirst = firstHalf.reduce((a, b) => a + b, 0) / firstHalf.length;
    const avgLast = lastHalf.reduce((a, b) => a + b, 0) / lastHalf.length;

    if (avgFirst === 0) return 0;
    return Math.round(((avgLast - avgFirst) / avgFirst) * 100);
  }

  /**
   * Find the week with the biggest latency spike
   */
  private findLatencySpike(
    latencies: number[],
    requests: number[],
    weekLabels: string[]
  ): { weekLabel: string; latencyBefore: number; latencyAfter: number; trafficChange: number } | null {
    let maxSpike = 0;
    let spikeWeek = -1;
    let trafficChangeAtSpike = 0;

    for (let i = 1; i < latencies.length; i++) {
      const prevLatency = latencies[i - 1] ?? 0;
      const currLatency = latencies[i] ?? 0;
      const prevReqs = requests[i - 1] ?? 0;
      const currReqs = requests[i] ?? 0;

      if (prevLatency > 0) {
        const latencyChange = ((currLatency - prevLatency) / prevLatency) * 100;

        if (latencyChange > maxSpike && latencyChange > 15) {
          maxSpike = latencyChange;
          spikeWeek = i;

          if (prevReqs > 0) {
            trafficChangeAtSpike = Math.round(((currReqs - prevReqs) / prevReqs) * 100);
          }
        }
      }
    }

    if (spikeWeek > 0 && weekLabels[spikeWeek]) {
      return {
        weekLabel: weekLabels[spikeWeek] ?? '',
        latencyBefore: Math.round(latencies[spikeWeek - 1] ?? 0),
        latencyAfter: Math.round(latencies[spikeWeek] ?? 0),
        trafficChange: trafficChangeAtSpike,
      };
    }

    return null;
  }

  /**
   * Generate data-driven Load Correlation insight for a chart
   */
  private generateLoadCorrelationInsight(
    trendData: Record<string, { latency: number[]; requests: number[] }>,
    weekLabels: string[],
    chartType: 'page' | 'service'
  ): LoadCorrelationInsight {
    const appNames = Object.keys(trendData);

    if (appNames.length === 0) {
      return {
        type: 'info',
        icon: '📊',
        message: `No ${chartType} latency data available for correlation analysis.`,
      };
    }

    // Analyze each app for spikes and correlations
    type SpikeInfo = { weekLabel: string; latencyBefore: number; latencyAfter: number; trafficChange: number } | null;
    const analyses: Array<{
      appName: string;
      latencyChange: number;
      trafficChange: number;
      spike: SpikeInfo;
    }> = [];

    for (const appName of appNames) {
      const data = trendData[appName];
      if (!data) continue;

      const latencyChange = this.calculateTrendChange(data.latency);
      const trafficChange = this.calculateTrendChange(data.requests);
      const spike = this.findLatencySpike(data.latency, data.requests, weekLabels);

      analyses.push({ appName, latencyChange, trafficChange, spike });
    }

    // Find the most significant insight
    // Priority 1: Spike with traffic correlation (capacity issue)
    const spikeWithTraffic = analyses.find(a => a.spike && a.spike.trafficChange > 10);
    if (spikeWithTraffic && spikeWithTraffic.spike) {
      const s = spikeWithTraffic.spike;
      return {
        type: 'warning',
        icon: '📊',
        message: `${spikeWithTraffic.appName} latency spike (${s.latencyBefore}→${s.latencyAfter}ms) on ${s.weekLabel} correlates with ${s.trafficChange}% traffic increase, suggesting capacity issues.`,
      };
    }

    // Priority 2: Bad scaling (latency up with traffic up)
    const badScaling = analyses.find(a => a.latencyChange > 20 && a.trafficChange > 10);
    if (badScaling) {
      return {
        type: 'alert',
        icon: '⚠️',
        message: `${badScaling.appName} ${chartType} latency increased ${badScaling.latencyChange}% alongside ${badScaling.trafficChange}% traffic growth – indicating ${badScaling.appName} may have scaling issues.`,
      };
    }

    // Priority 3: Good scaling (traffic up, latency stable or down)
    const goodScaling = analyses.find(a => a.trafficChange > 10 && a.latencyChange < 5);
    if (goodScaling) {
      const latencyDesc = goodScaling.latencyChange < 0
        ? `${Math.abs(goodScaling.latencyChange)}% improved latency`
        : 'stable latency';
      return {
        type: 'success',
        icon: '✅',
        message: `${goodScaling.appName} handled ${goodScaling.trafficChange}% more traffic while maintaining ${latencyDesc} – demonstrates good scaling.`,
      };
    }

    // Priority 4: Latency spike without traffic correlation (code/infrastructure issue)
    const spikeNoTraffic = analyses.find(a => a.spike && (a.spike.trafficChange <= 5 || a.spike.trafficChange < 0));
    if (spikeNoTraffic && spikeNoTraffic.spike) {
      const s = spikeNoTraffic.spike;
      return {
        type: 'warning',
        icon: '🔍',
        message: `${spikeNoTraffic.appName} latency spike (${s.latencyBefore}→${s.latencyAfter}ms) on ${s.weekLabel} without traffic increase – investigate code or infrastructure changes.`,
      };
    }

    // Default: General observation
    return {
      type: 'info',
      icon: '📊',
      message: `${chartType === 'page' ? 'Page' : 'Service'} latency trends appear stable. Monitor for spikes during high-traffic periods.`,
    };
  }

  /**
   * Generate AI insight with traffic correlation analysis (structured JSON, no HTML)
   */
  private generateAIInsightWithCorrelation(
    apps: PerformanceAppData[],
    trendData: PerformanceTrendData
  ): StructuredAIInsight {
    const correlations: StructuredAIInsight['correlations'] = [];

    if (apps.length === 0) {
      return { bestPerformer: null, correlations: [] };
    }

    // 1. Find best performer
    const sorted = [...apps].sort((a, b) => {
      const aLatency = a.service?.current || a.page?.current || Infinity;
      const bLatency = b.service?.current || b.page?.current || Infinity;
      return aLatency - bLatency;
    });

    const best = sorted[0];
    const bestPerformer = best ? {
      appName: best.name,
      pageLatency: best.page?.current || null,
      serviceLatency: best.service?.current || null,
    } : null;

    // 2. Analyze each app for traffic/latency correlation
    for (const app of apps) {
      const serviceTrend = trendData.service[app.name];
      if (!serviceTrend) continue;

      const latencyChange = this.calculateTrendChange(serviceTrend.latency);
      const trafficChange = this.calculateTrendChange(serviceTrend.requests);

      // Bad scaling: latency up with traffic up
      if (latencyChange > 15 && trafficChange > 10) {
        correlations.push({
          type: 'warning',
          appName: app.name,
          message: `Latency degradation correlates with ${trafficChange}% traffic growth – consider scaling review.`,
        });
      }
      // Good scaling: traffic up, latency down
      else if (trafficChange > 10 && latencyChange < -5) {
        correlations.push({
          type: 'success',
          appName: app.name,
          message: `Demonstrates good scaling: +${trafficChange}% traffic with improved latency.`,
        });
      }
      // Good scaling: traffic up, latency stable
      else if (trafficChange > 10 && Math.abs(latencyChange) <= 5) {
        correlations.push({
          type: 'success',
          appName: app.name,
          message: `Handled +${trafficChange}% traffic while maintaining stable latency.`,
        });
      }
    }

    // If no correlation insights, check for simple degradation
    if (correlations.length === 0) {
      const degrading = apps.filter(a => {
        if (a.service && a.service.previous > 0) {
          return a.service.current > a.service.previous * 1.2;
        }
        return false;
      });

      if (degrading.length > 0) {
        const deg = degrading[0];
        if (deg && deg.service) {
          const pct = Math.round(((deg.service.current - deg.service.previous) / deg.service.previous) * 100);
          correlations.push({
            type: 'warning',
            appName: deg.name,
            message: `Latency degradation (+${pct}%) may indicate capacity issues.`,
          });
        }
      }

      // Check for improving apps
      const improving = apps.filter(a => {
        if (a.service && a.service.previous > 0) {
          return a.service.current < a.service.previous * 0.8;
        }
        return false;
      });

      if (improving.length > 0) {
        const imp = improving[0];
        if (imp && imp.service) {
          const pct = Math.round(((imp.service.previous - imp.service.current) / imp.service.previous) * 100);
          correlations.push({
            type: 'success',
            appName: imp.name,
            message: `Shows good optimization with ${pct}% latency improvement.`,
          });
        }
      }
    }

    return { bestPerformer, correlations };
  }

  /**
   * Generate AI insight summary (legacy - kept for compatibility)
   */
  private generateAIInsight(apps: PerformanceAppData[]): string {
    if (apps.length === 0) {
      return 'No performance data available for analysis.';
    }

    // Find best performer
    const sorted = [...apps].sort((a, b) => {
      const aLatency = a.service?.current || a.page?.current || Infinity;
      const bLatency = b.service?.current || b.page?.current || Infinity;
      return aLatency - bLatency;
    });

    const best = sorted[0];
    if (!best) {
      return 'Unable to determine best performer from available data.';
    }

    let insight = `<strong>AI Insight:</strong> <strong>${best.name}</strong> has the best overall latency`;

    if (best.page && best.service) {
      insight += ` (Page: ${best.page.current}ms, Service: ${best.service.current}ms).`;
    } else if (best.service) {
      insight += ` (Service: ${best.service.current}ms).`;
    } else if (best.page) {
      insight += ` (Page: ${best.page.current}ms).`;
    }

    // Check for degrading apps
    const degrading = apps.filter(a => {
      if (a.service && a.service.previous > 0) {
        return a.service.current > a.service.previous * 1.2;
      }
      return false;
    });

    if (degrading.length > 0) {
      const deg = degrading[0];
      if (deg && deg.service) {
        const pct = Math.round(((deg.service.current - deg.service.previous) / deg.service.previous) * 100);
        insight += ` <span class="warning">${deg.name}'s latency degradation (+${pct}%) may indicate capacity issues.</span>`;
      }
    }

    // Check for improving apps
    const improving = apps.filter(a => {
      if (a.service && a.service.previous > 0) {
        return a.service.current < a.service.previous * 0.8;
      }
      return false;
    });

    if (improving.length > 0) {
      const imp = improving[0];
      if (imp && imp.service) {
        const pct = Math.round(((imp.service.previous - imp.service.current) / imp.service.previous) * 100);
        insight += ` <span class="success">${imp.name} shows good optimization with ${pct}% latency improvement.</span>`;
      }
    }

    return insight;
  }

  /**
   * Close database connections
   */
  async close(): Promise<void> {
    console.log('[PerformanceComparisonService] Closing connections...');
    await this.datadogClient.close();
    PerformanceComparisonService.instance = null;
    console.log('[PerformanceComparisonService] Connections closed');
  }
}

// Export singleton getter
export const getPerformanceComparisonService = (): PerformanceComparisonService => {
  return PerformanceComparisonService.getInstance();
};
