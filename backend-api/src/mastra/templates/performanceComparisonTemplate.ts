/**
 * Performance Comparison HTML Template Generator
 *
 * Generates interactive HTML visualization for comparing application latency/performance
 */

import type {
  PerformanceAppData,
  PerformanceComparisonResult,
  LoadCorrelationInsight,
} from "../services/PerformanceComparisonService";
import { PERF_THRESHOLDS } from "../constants/thresholds";

/**
 * Format error rate with better precision for small values
 * Shows "< 0.01%" for very small non-zero rates, or actual value with 2 decimal places
 */
function formatErrorRate(errorRate: number): string {
  if (errorRate === 0) {
    return "0%";
  }
  if (errorRate > 0 && errorRate < 0.01) {
    return "< 0.01%";
  }
  return `${errorRate.toFixed(2)}%`;
}

/**
 * Format RPS (requests per second) for display
 * Shows value with appropriate precision
 */
function formatRps(rps: number): string {
  if (rps === 0) return "0";
  if (rps >= 1000) {
    return `${(rps / 1000).toFixed(1)}K`;
  }
  if (rps >= 1) {
    return rps.toFixed(1);
  }
  return rps.toFixed(2);
}

/**
 * Format Min/Max latency values for display
 * Shows compact format: "85/580" for single type or "P:320/1680 S:125/780" for both
 */
function formatMinMax(app: PerformanceAppData): string {
  const hasPage = app.page && (app.page.min > 0 || app.page.max > 0);
  const hasService = app.service && (app.service.min > 0 || app.service.max > 0);

  if (hasPage && hasService) {
    // Both page and service - compact format without "ms" to fit one line
    return `P:${app.page!.min}/${app.page!.max} S:${app.service!.min}/${app.service!.max}`;
  } else if (hasService) {
    // Service only
    return `${app.service!.min}/${app.service!.max}ms`;
  } else if (hasPage) {
    // Page only
    return `${app.page!.min}/${app.page!.max}ms`;
  }
  return '-';
}

/**
 * Generate the full HTML comparison panel
 */
export function generatePerformanceComparisonHTML(result: PerformanceComparisonResult): string {
  const { apps, trendData, weekLabels, aiInsight, pageCorrelation, serviceCorrelation } = result;

  if (apps.length === 0) {
    return '<div class="error">No performance data available for comparison.</div>';
  }

  // Sort apps by performance (lowest latency = best)
  const rankedApps = [...apps].sort((a, b) => {
    const aVal = a.service?.current ?? a.page?.current ?? Infinity;
    const bVal = b.service?.current ?? b.page?.current ?? Infinity;
    return aVal - bVal;
  });

  return `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Latency Comparison Dashboard</title>
  <script src="https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.1/chart.umd.min.js"></script>
  ${generateStyles()}
</head>
<body>
  <!-- Header -->
  <div class="header">
    <div>
      <h2>Latency Comparison</h2>
      <p>Comparing ${apps.length} application${apps.length > 1 ? 's' : ''}</p>
    </div>
    <div class="header-right">
      <div class="legend-item">
        <svg class="icon icon-cyan" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>
        Page
      </div>
      <div class="legend-item">
        <svg class="icon icon-purple" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="2" width="20" height="8" rx="2"/><rect x="2" y="14" width="20" height="8" rx="2"/><line x1="6" y1="6" x2="6.01" y2="6"/><line x1="6" y1="18" x2="6.01" y2="18"/></svg>
        Service
      </div>
      <div class="legend-item">
        <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
        Last ${Math.round(result.timePeriodDays / 30)} Months
      </div>
    </div>
  </div>

  <!-- App Cards -->
  <div class="cards-grid cols-${apps.length <= 2 ? 2 : 3}">
    ${generateAppCards(rankedApps)}
  </div>

  <!-- Chart Controls -->
  <div class="chart-controls">
    <button class="toggle-btn active" id="toggleRequests" onclick="toggleRequests()">
      <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
      Request Load: ON
    </button>
  </div>

  <!-- Page Latency Chart -->
  ${generatePageChartSection(apps, trendData, pageCorrelation)}

  <!-- Service Latency Chart -->
  ${generateServiceChartSection(apps, trendData, serviceCorrelation)}

  <!-- AI Insight -->
  <div class="ai-insight">
    <div class="ai-icon">✨</div>
    <p>${aiInsight}</p>
  </div>

  ${generateChartScripts(apps, trendData, weekLabels)}
</body>
</html>
  `.trim();
}

function generateAppCards(apps: PerformanceAppData[]): string {
  return apps.map((app, idx) => {
    const rank = idx + 1;
    const isBest = rank === 1;
    const isWorst = rank === apps.length && apps.length > 1;
    const hasBoth = app.page && app.service;

    return `
    <div class="app-card ${isBest ? 'best' : isWorst ? 'worst' : ''}">
      <div class="rank-badge ${isBest ? 'best' : isWorst ? 'worst' : ''}">${rank}</div>
      <div class="card-header">
        <div class="app-name">
          <div class="color-dot" style="background: ${app.color}"></div>
          ${app.name}
        </div>
        <div class="card-badges">
          ${app.page ? `<span class="type-badge page"><svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="3" width="20" height="14" rx="2"/></svg>${hasBoth ? '' : ' Page'}</span>` : ''}
          ${app.service ? `<span class="type-badge service"><svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="2" width="20" height="8" rx="2"/></svg>${hasBoth ? '' : ' Service'}</span>` : ''}
          ${isBest ? '<span class="trophy">🏆</span>' : ''}
          ${isWorst ? '<span class="alert">⚠️</span>' : ''}
        </div>
      </div>
      <div class="latency-blocks ${hasBoth ? 'dual' : ''}">
        ${app.page ? generateLatencyBlock('page', 'Page Latency', app.page) : ''}
        ${app.service ? generateLatencyBlock('service', 'Service Latency', app.service) : ''}
      </div>
      <div class="metrics-row">
        ${app.hasApmData ? `<div><div class="metric-label">RPS</div><div class="metric-value">${formatRps(app.rps)}</div></div>` : ''}
        <div><div class="metric-label">Errors</div><div class="metric-value">${formatErrorRate(app.errorRate)}</div></div>
        <div><div class="metric-label">Min/Max</div><div class="metric-value">${formatMinMax(app)}</div></div>
      </div>
    </div>
    `;
  }).join('\n');
}

function generateLatencyBlock(
  type: 'page' | 'service',
  label: string,
  data: { current: number; previous: number; p95: number }
): string {
  const change = data.previous > 0 ? ((data.current - data.previous) / data.previous * 100) : 0;
  const trendClass = change < -10 ? 'down' : change > 10 ? 'up' : 'flat';
  const trendArrow = change < -10 ? '↓' : change > 10 ? '↑' : '→';
  const trendSign = change > 0 ? '+' : '';

  const iconClass = type === 'page' ? 'icon-cyan' : 'icon-purple';
  const iconSvg = type === 'page'
    ? '<rect x="2" y="3" width="20" height="14" rx="2"/>'
    : '<rect x="2" y="2" width="20" height="8" rx="2"/>';

  // Status color: using centralized PERF_THRESHOLDS (APM: Red >500ms, Yellow >300ms | RUM: Red >4000ms, Yellow >2500ms)
  const valueColor = type === 'service'
    ? (data.current > PERF_THRESHOLDS.apm.red ? '#ef4444' : data.current > PERF_THRESHOLDS.apm.yellow ? '#f59e0b' : '#22c55e')
    : (data.current > PERF_THRESHOLDS.rum.red ? '#ef4444' : data.current > PERF_THRESHOLDS.rum.yellow ? '#f59e0b' : '#22c55e');

  return `
    <div class="latency-block">
      <div class="latency-label">
        <svg class="icon ${iconClass}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">${iconSvg}</svg>
        ${label}
      </div>
      <div class="latency-value">
        <span class="value" style="color: ${valueColor}">${data.current}ms</span>
        <span class="trend ${trendClass}">${trendArrow} ${trendSign}${change.toFixed(1)}%</span>
      </div>
    </div>
  `;
}

function generatePageChartSection(
  apps: PerformanceAppData[],
  trendData: { page: Record<string, { latency: number[]; requests: number[] }> },
  correlation: LoadCorrelationInsight
): string {
  const hasPageData = apps.some(a => a.page) && Object.keys(trendData.page).length > 0;

  if (!hasPageData) {
    return '';
  }

  // Determine CSS class based on insight type
  const labelClass = correlation.type === 'alert' ? 'alert' : correlation.type === 'success' ? 'success' : 'warning';

  return `
  <div class="chart-container" id="pageChartContainer">
    <div class="chart-header">
      <div class="chart-title">
        <svg class="icon icon-cyan" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>
        Page Latency Trend (10 Weeks)
      </div>
      <div class="chart-legend" id="pageLegend">
        <div class="legend-box"></div>
        <span>= RPS (Requests/sec)</span>
      </div>
    </div>
    <div class="chart-wrapper"><canvas id="pageChart"></canvas></div>
    <div class="correlation-insight" id="pageInsight">
      <span class="label ${labelClass}">${correlation.icon} Load Correlation:</span> ${correlation.message}
    </div>
  </div>
  `;
}

function generateServiceChartSection(
  apps: PerformanceAppData[],
  trendData: { service: Record<string, { latency: number[]; requests: number[] }> },
  correlation: LoadCorrelationInsight
): string {
  const hasServiceData = apps.some(a => a.service) && Object.keys(trendData.service).length > 0;

  if (!hasServiceData) {
    return '';
  }

  // Determine CSS class based on insight type
  const labelClass = correlation.type === 'alert' ? 'alert' : correlation.type === 'success' ? 'success' : 'warning';

  return `
  <div class="chart-container" id="serviceChartContainer">
    <div class="chart-header">
      <div class="chart-title">
        <svg class="icon icon-purple" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="2" width="20" height="8" rx="2"/><rect x="2" y="14" width="20" height="8" rx="2"/><line x1="6" y1="6" x2="6.01" y2="6"/><line x1="6" y1="18" x2="6.01" y2="18"/></svg>
        Service Latency Trend (10 Weeks)
      </div>
      <div class="chart-legend" id="serviceLegend">
        <div class="legend-box"></div>
        <span>= RPS (Requests/sec)</span>
      </div>
    </div>
    <div class="chart-wrapper"><canvas id="serviceChart"></canvas></div>
    <div class="correlation-insight" id="serviceInsight">
      <span class="label ${labelClass}">${correlation.icon} Load Correlation:</span> ${correlation.message}
    </div>
  </div>
  `;
}

function generateChartScripts(
  apps: PerformanceAppData[],
  trendData: { page: Record<string, { latency: number[]; requests: number[] }>; service: Record<string, { latency: number[]; requests: number[] }> },
  weekLabels: string[]
): string {
  const appsJson = JSON.stringify(apps.map(a => ({ name: a.name, color: a.color, page: a.page, service: a.service })));
  const trendJson = JSON.stringify(trendData);
  const labelsJson = JSON.stringify(weekLabels);

  return `
  <script>
    const apps = ${appsJson};
    const trendData = ${trendJson};
    const weeks = ${labelsJson};
    let showRequests = true;
    let pageChart, serviceChart;

    function createChart(canvasId, type) {
      const canvas = document.getElementById(canvasId);
      if (!canvas) return null;

      const ctx = canvas.getContext('2d');
      const data = trendData[type];
      const datasets = [];

      // Collect all request values to determine scale
      const allRequests = [];

      // Request bars (if enabled) - data is already in millions from the service
      if (showRequests) {
        Object.entries(data).forEach(([appName, appData]) => {
          const app = apps.find(a => a.name === appName);
          if (app && appData.requests && Array.isArray(appData.requests) && appData.requests.length > 0) {
            // Data is already in millions, use directly
            allRequests.push(...appData.requests);

            datasets.push({
              type: 'bar',
              label: appName + ' Requests',
              data: appData.requests,
              backgroundColor: app.color + '40',
              borderColor: app.color + '80',
              borderWidth: 1,
              yAxisID: 'y1',
              order: 2,
              barPercentage: 0.6,
              categoryPercentage: 0.8
            });
          }
        });
      }

      // Latency lines
      Object.entries(data).forEach(([appName, appData]) => {
        const app = apps.find(a => a.name === appName);
        if (app && appData.latency) {
          datasets.push({
            type: 'line',
            label: appName + ' Latency',
            data: appData.latency,
            borderColor: app.color,
            backgroundColor: app.color,
            borderWidth: 2,
            pointRadius: 3,
            tension: 0.3,
            yAxisID: 'y',
            order: 1
          });
        }
      });

      if (datasets.length === 0) return null;

      // Calculate max values for scales
      const allLatencies = Object.values(data).flatMap(d => d.latency || []);
      const maxLatency = Math.ceil((Math.max(...allLatencies, 100) + 100) / 100) * 100;

      // Dynamic request scale based on actual data
      const maxRequest = allRequests.length > 0 ? Math.max(...allRequests) : 10;
      const requestMax = Math.ceil(maxRequest * 1.2); // Add 20% headroom

      return new Chart(ctx, {
        data: { labels: weeks, datasets },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          interaction: { mode: 'index', intersect: false },
          plugins: {
            legend: {
              position: 'bottom',
              labels: { color: '#94a3b8', font: { size: 10 }, boxWidth: 12 }
            },
            tooltip: {
              callbacks: {
                label: function(context) {
                  const label = context.dataset.label || '';
                  const value = context.parsed.y;
                  if (label.includes('Requests')) {
                    return label + ': ' + value.toFixed(1);
                  }
                  return label + ': ' + value + 'ms';
                }
              }
            }
          },
          scales: {
            x: { ticks: { color: '#94a3b8', font: { size: 10 } }, grid: { color: '#334155' } },
            y: {
              type: 'linear', position: 'left',
              title: { display: true, text: 'Latency (ms)', color: '#94a3b8', font: { size: 10 } },
              ticks: { color: '#94a3b8', font: { size: 10 } },
              grid: { color: '#334155' },
              max: maxLatency
            },
            y1: {
              type: 'linear', position: 'right',
              title: { display: true, text: 'RPS', color: '#64748b', font: { size: 10 } },
              ticks: { color: '#64748b', font: { size: 10 } },
              grid: { display: false },
              min: 0,
              max: requestMax > 0 ? requestMax : 10,
              display: showRequests
            }
          }
        }
      });
    }

    function updateCharts() {
      if (pageChart) pageChart.destroy();
      if (serviceChart) serviceChart.destroy();

      const hasPage = Object.keys(trendData.page).length > 0;
      const hasService = Object.keys(trendData.service).length > 0;

      const pageContainer = document.getElementById('pageChartContainer');
      const serviceContainer = document.getElementById('serviceChartContainer');

      if (pageContainer) pageContainer.style.display = hasPage ? 'block' : 'none';
      if (serviceContainer) serviceContainer.style.display = hasService ? 'block' : 'none';

      if (hasPage) pageChart = createChart('pageChart', 'page');
      if (hasService) serviceChart = createChart('serviceChart', 'service');

      // Update legend visibility
      const pageLegend = document.getElementById('pageLegend');
      const serviceLegend = document.getElementById('serviceLegend');
      const pageInsight = document.getElementById('pageInsight');
      const serviceInsight = document.getElementById('serviceInsight');

      if (pageLegend) pageLegend.style.display = showRequests ? 'flex' : 'none';
      if (serviceLegend) serviceLegend.style.display = showRequests ? 'flex' : 'none';
      if (pageInsight) pageInsight.style.display = showRequests ? 'block' : 'none';
      if (serviceInsight) serviceInsight.style.display = showRequests ? 'block' : 'none';
    }

    function toggleRequests() {
      showRequests = !showRequests;
      const btn = document.getElementById('toggleRequests');
      btn.classList.toggle('active', showRequests);
      btn.innerHTML = \`
        <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
        Request Load: \${showRequests ? 'ON' : 'OFF'}
      \`;
      updateCharts();
    }

    // Initialize
    updateCharts();
  </script>
  `;
}

function generateStyles(): string {
  return `
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      background: #0f172a;
      color: #fff;
      padding: 16px;
      min-height: 100vh;
    }

    /* Header */
    .header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 16px; }
    .header h2 { font-size: 18px; color: #e2e8f0; }
    .header p { font-size: 12px; color: #64748b; }
    .header-right { display: flex; align-items: center; gap: 12px; font-size: 12px; color: #94a3b8; }
    .legend-item { display: flex; align-items: center; gap: 4px; }
    .icon { width: 12px; height: 12px; }
    .icon-cyan { color: #22d3ee; }
    .icon-purple { color: #a855f7; }

    /* App Cards Grid */
    .cards-grid { display: grid; gap: 12px; margin-bottom: 16px; }
    .cards-grid.cols-2 { grid-template-columns: repeat(2, 1fr); }
    .cards-grid.cols-3 { grid-template-columns: repeat(3, 1fr); }

    /* App Card */
    .app-card {
      background: rgba(30, 41, 59, 0.5);
      border-radius: 8px;
      padding: 12px;
      border: 1px solid #334155;
      position: relative;
    }
    .app-card.best { border-color: rgba(34, 197, 94, 0.4); }
    .app-card.worst { border-color: rgba(239, 68, 68, 0.4); }

    .rank-badge {
      position: absolute; top: -8px; left: -8px;
      width: 24px; height: 24px; border-radius: 50%;
      display: flex; align-items: center; justify-content: center;
      font-size: 12px; font-weight: bold;
      background: #475569; color: #e2e8f0;
    }
    .rank-badge.best { background: #22c55e; color: #fff; }
    .rank-badge.worst { background: #ef4444; color: #fff; }

    .card-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; margin-left: 12px; }
    .app-name { display: flex; align-items: center; gap: 8px; font-weight: 600; font-size: 14px; }
    .color-dot { width: 10px; height: 10px; border-radius: 50%; }
    .card-badges { display: flex; gap: 4px; align-items: center; }
    .type-badge {
      padding: 2px 6px; border-radius: 4px; font-size: 10px;
      display: flex; align-items: center; gap: 4px;
    }
    .type-badge.page { background: rgba(34, 211, 238, 0.2); color: #22d3ee; }
    .type-badge.service { background: rgba(168, 85, 247, 0.2); color: #a855f7; }

    .trophy { color: #22c55e; font-size: 16px; }
    .alert { color: #ef4444; font-size: 16px; }

    /* Latency Blocks */
    .latency-blocks { display: grid; gap: 8px; }
    .latency-blocks.dual { grid-template-columns: repeat(2, 1fr); }
    .latency-block { background: rgba(15, 23, 42, 0.4); border-radius: 8px; padding: 8px; }
    .latency-label { display: flex; align-items: center; gap: 6px; font-size: 11px; color: #94a3b8; margin-bottom: 4px; }
    .latency-value { display: flex; align-items: baseline; gap: 8px; }
    .latency-value .value { font-size: 20px; font-weight: bold; }
    .latency-value .trend { font-size: 12px; font-weight: 500; display: flex; align-items: center; gap: 2px; }
    .trend.up { color: #ef4444; }
    .trend.down { color: #22c55e; }
    .trend.flat { color: #eab308; }
    .latency-details { display: flex; gap: 12px; margin-top: 4px; font-size: 11px; color: #64748b; }
    .latency-details span { color: #94a3b8; }

    /* Metrics Row */
    .metrics-row {
      display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px;
      padding-top: 8px; margin-top: 8px;
      border-top: 1px solid rgba(51, 65, 85, 0.5);
      font-size: 11px;
    }
    .metric-label { color: #64748b; }
    .metric-value { color: #cbd5e1; white-space: nowrap; font-size: 10px; }

    /* Chart Controls */
    .chart-controls { display: flex; justify-content: flex-end; margin-bottom: 8px; }
    .toggle-btn {
      display: flex; align-items: center; gap: 6px;
      padding: 6px 12px; font-size: 12px; border-radius: 8px;
      border: 1px solid #334155; background: rgba(30, 41, 59, 0.5);
      color: #94a3b8; cursor: pointer;
    }
    .toggle-btn.active { background: rgba(16, 185, 129, 0.2); border-color: rgba(16, 185, 129, 0.5); color: #34d399; }

    /* Chart Container */
    .chart-container {
      background: rgba(30, 41, 59, 0.5);
      border-radius: 8px;
      padding: 16px;
      border: 1px solid #334155;
      margin-bottom: 16px;
    }
    .chart-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; }
    .chart-title { font-size: 14px; font-weight: 500; color: #cbd5e1; display: flex; align-items: center; gap: 8px; }
    .chart-legend { font-size: 11px; color: #64748b; display: flex; align-items: center; gap: 4px; }
    .legend-box { width: 12px; height: 12px; background: rgba(71, 85, 105, 0.5); border-radius: 2px; }

    .chart-wrapper { height: 200px; position: relative; }

    /* Correlation Insight */
    .correlation-insight {
      margin-top: 12px; padding: 8px;
      background: rgba(15, 23, 42, 0.5); border-radius: 8px;
      font-size: 12px; color: #94a3b8;
    }
    .correlation-insight .label { font-weight: 500; }
    .correlation-insight .label.warning { color: #f59e0b; }
    .correlation-insight .label.alert { color: #ef4444; }
    .correlation-insight .label.success { color: #22c55e; }

    /* AI Insight */
    .ai-insight {
      background: rgba(59, 130, 246, 0.1);
      border: 1px solid rgba(59, 130, 246, 0.3);
      border-radius: 8px; padding: 12px;
      display: flex; gap: 8px;
    }
    .ai-icon {
      width: 20px; height: 20px; border-radius: 4px;
      background: rgba(59, 130, 246, 0.2);
      display: flex; align-items: center; justify-content: center;
      font-size: 12px; flex-shrink: 0;
    }
    .ai-insight p { font-size: 12px; color: #cbd5e1; line-height: 1.5; }
    .ai-insight strong { color: #60a5fa; }
    .ai-insight .warning { color: #fbbf24; }
    .ai-insight .success { color: #34d399; }
  </style>
  `;
}
