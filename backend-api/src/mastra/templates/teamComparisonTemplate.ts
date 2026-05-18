/**
 * Team Comparison HTML Template Generator
 *
 * Generates interactive HTML visualization for comparing team sprint performance
 */

import type { TeamComparisonData, TeamComparisonResult } from "../services/TeamComparisonService";

const TEAM_COLORS = [
  { name: 'cyan', hex: '#00d4aa', rgb: '0, 212, 170' },
  { name: 'purple', hex: '#a855f7', rgb: '168, 85, 247' },
  { name: 'orange', hex: '#f97316', rgb: '249, 115, 22' },
] as const;

const DEFAULT_COLOR = { name: 'cyan', hex: '#00d4aa', rgb: '0, 212, 170' };

function getTeamColor(idx: number) {
  return TEAM_COLORS[idx % TEAM_COLORS.length] ?? DEFAULT_COLOR;
}

/**
 * Generate the full HTML comparison panel
 */
export function generateTeamComparisonHTML(result: TeamComparisonResult): string {
  const { teams, insights, summary } = result;

  if (teams.length === 0) {
    return '<div class="error">No team data available for comparison.</div>';
  }

  // Sort teams by consistency for ranking
  const rankedTeams = [...teams].sort((a, b) => b.consistency_score - a.consistency_score);

  return `
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Sprint Performance Analysis - Team Comparison</title>
    <script src="https://cdn.jsdelivr.net/npm/chart.js"></script>
    <link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet">
    ${generateStyles()}
</head>
<body>
    <div class="panel-container" id="comparePanel">
        <div class="panel-header">
            <span class="panel-title">Team Comparison</span>
            <button class="close-btn" onclick="window.parent.postMessage({type:'close-comparison'},'*')">✕</button>
        </div>

        <!-- Teams Context -->
        ${generateTeamsContext(teams)}

        <div class="cards-grid">
            <!-- Rankings Card -->
            ${generateRankingsCard(rankedTeams)}

            <!-- Velocity Trend Chart -->
            ${generateVelocityChartCard(teams)}

            <!-- Radar Chart -->
            ${generateRadarChartCard(teams)}

            <!-- Work Distribution -->
            ${generateWorkDistributionCard(teams)}

            <!-- Summary -->
            ${generateSummaryCard(summary, teams)}
        </div>
    </div>

    ${generateChartScripts(teams)}
</body>
</html>
  `.trim();
}

function getDisplayName(team: TeamComparisonData): string {
  return team.application_name || team.team_name;
}

function generateTeamsContext(teams: TeamComparisonData[]): string {
  const teamTags = teams.map((team, idx) => {
    return `<span class="context-team-tag color-${String.fromCharCode(97 + idx)}"><span class="dot"></span>${getDisplayName(team)}</span>`;
  }).join('\n                ');

  return `
        <div class="teams-context">
            <span class="context-label">Comparing</span>
            <div class="context-teams">
                ${teamTags}
            </div>
        </div>
  `;
}

function generateRankingsCard(rankedTeams: TeamComparisonData[]): string {
  const rankingItems = rankedTeams.map((team, idx) => {
    const colorClass = `color-${String.fromCharCode(97 + rankedTeams.indexOf(team) % 3)}`;
    const rankClass = `rank-${idx + 1}`;
    const scoreClass = team.consistency_score >= 80 ? 'high' : team.consistency_score >= 50 ? 'medium' : 'low';
    const varianceWidth = Math.min(100, team.consistency_score);
    const varianceColor = team.consistency_score >= 80 ? 'var(--success)' : team.consistency_score >= 50 ? 'var(--warning)' : 'var(--danger)';

    return `
                        <div class="ranking-item ${colorClass}">
                            <div class="rank-badge ${rankClass}">${idx + 1}</div>
                            <div class="team-info">
                                <div class="team-name">${getDisplayName(team)}</div>
                                <div class="team-meta">${team.sprint_count} sprints • σ = ${team.velocity_std_dev.toFixed(1)}</div>
                                <div class="variance-bar">
                                    <div class="variance-track">
                                        <div class="variance-fill" style="width: ${varianceWidth}%; background: ${varianceColor};"></div>
                                    </div>
                                    <span class="variance-value">±${team.velocity_variance_pct.toFixed(1)}%</span>
                                </div>
                            </div>
                            <div class="metric-display">
                                <div class="metric-value ${scoreClass}">${team.consistency_score.toFixed(1)}</div>
                                <div class="metric-label">score</div>
                            </div>
                        </div>
    `;
  }).join('\n');

  // Generate insight text
  const leader = rankedTeams[0];
  const laggard = rankedTeams[rankedTeams.length - 1];
  const gap = leader && laggard ? leader.consistency_score - laggard.consistency_score : 0;

  const leaderName = leader ? getDisplayName(leader) : 'N/A';
  const leaderScore = leader?.consistency_score?.toFixed(1) || '0';
  const leaderVariance = leader?.velocity_variance_pct?.toFixed(1) || '0';
  const laggardName = laggard ? getDisplayName(laggard) : 'N/A';
  const laggardVariance = laggard?.velocity_variance_pct?.toFixed(1) || '0';

  return `
            <div class="card full-width">
                <div class="card-header">
                    <span class="card-title">
                        <span class="card-title-icon" style="background: linear-gradient(135deg, var(--accent-cyan), var(--accent-blue));">📈</span>
                        Consistency Rankings
                    </span>
                </div>
                <div class="card-body">
                    <div class="rankings-list">
                        ${rankingItems}
                    </div>

                    <div class="insight-box">
                        <div class="insight-header">
                            <span class="insight-icon">💡</span>
                            <span class="insight-title">Key Finding</span>
                        </div>
                        <div class="insight-text">
                            <span class="hl-a">${leaderName}</span> leads with ${leaderScore} consistency score (±${leaderVariance}% variance).
                            ${rankedTeams.length > 1 ? `<span class="hl-b">${laggardName}</span> shows ${gap > 30 ? 'significant' : 'moderate'} volatility (±${laggardVariance}%) with a ${gap.toFixed(1)}-point gap from the top performer.` : ''}
                        </div>
                    </div>
                </div>
            </div>
  `;
}

function generateVelocityChartCard(teams: TeamComparisonData[]): string {
  const legend = teams.map((team, idx) => {
    const color = getTeamColor(idx);
    return `<div class="legend-item"><span class="legend-dot" style="background: ${color.hex};"></span> ${getDisplayName(team)}</div>`;
  }).join('\n                        ');

  return `
            <div class="card">
                <div class="card-header">
                    <span class="card-title">
                        <span class="card-title-icon" style="background: linear-gradient(135deg, var(--accent-blue), var(--accent-cyan));">📈</span>
                        Velocity Trend
                    </span>
                </div>
                <div class="card-body">
                    <div class="chart-container">
                        <canvas id="velocityChart"></canvas>
                    </div>
                    <div class="chart-legend">
                        ${legend}
                    </div>
                </div>
            </div>
  `;
}

function generateRadarChartCard(teams: TeamComparisonData[]): string {
  const legend = teams.map((team, idx) => {
    const color = getTeamColor(idx);
    return `<div class="legend-item"><span class="legend-dot" style="background: ${color.hex};"></span> ${getDisplayName(team)}</div>`;
  }).join('\n                        ');

  return `
            <div class="card">
                <div class="card-header">
                    <span class="card-title">
                        <span class="card-title-icon" style="background: linear-gradient(135deg, var(--accent-yellow), var(--accent-orange));">🎯</span>
                        Well-Roundedness
                    </span>
                </div>
                <div class="card-body">
                    <div class="chart-container">
                        <canvas id="radarChart"></canvas>
                    </div>
                    <div class="chart-legend">
                        ${legend}
                    </div>
                </div>
            </div>
  `;
}

function generateWorkDistributionCard(teams: TeamComparisonData[]): string {
  const distItems = teams.map((team, idx) => {
    const colorClass = `color-${String.fromCharCode(97 + idx)}`;
    const wd = team.work_distribution;

    return `
                        <div class="dist-item ${colorClass}">
                            <div class="dist-header">
                                <span class="dist-team-name"><span class="dot"></span> ${getDisplayName(team)}</span>
                                <span class="dist-balance">Balance: ${wd.balance_score}%</span>
                            </div>
                            <div class="stacked-bar">
                                <div class="bar-segment segment-feature" style="width: ${wd.feature_pct}%;">${wd.feature_pct > 4 ? wd.feature_pct + '%' : ''}</div>
                                <div class="bar-segment segment-enhancement" style="width: ${wd.enhancement_pct}%;">${wd.enhancement_pct > 4 ? wd.enhancement_pct + '%' : ''}</div>
                                <div class="bar-segment segment-maintenance" style="width: ${wd.maintenance_pct}%;">${wd.maintenance_pct > 4 ? wd.maintenance_pct + '%' : ''}</div>
                                <div class="bar-segment segment-defect" style="width: ${wd.defect_pct}%;">${wd.defect_pct > 4 ? wd.defect_pct + '%' : ''}</div>
                                <div class="bar-segment segment-security" style="width: ${wd.security_pct}%;">${wd.security_pct > 4 ? wd.security_pct + '%' : ''}</div>
                            </div>
                        </div>
    `;
  }).join('\n');

  return `
            <div class="card full-width">
                <div class="card-header">
                    <span class="card-title">
                        <span class="card-title-icon" style="background: linear-gradient(135deg, var(--accent-purple), var(--accent-pink));">⚖️</span>
                        Work Distribution
                    </span>
                </div>
                <div class="card-body">
                    <div class="distribution-section">
                        ${distItems}
                    </div>

                    <div class="dist-legend">
                        <div class="dist-legend-item"><span class="box segment-feature"></span> Feature</div>
                        <div class="dist-legend-item"><span class="box segment-enhancement"></span> Enhancement</div>
                        <div class="dist-legend-item"><span class="box segment-maintenance"></span> Maintenance</div>
                        <div class="dist-legend-item"><span class="box segment-defect"></span> Defect</div>
                        <div class="dist-legend-item"><span class="box segment-security"></span> Security</div>
                    </div>
                </div>
            </div>
  `;
}

function generateSummaryCard(summary: any, teams: TeamComparisonData[]): string {
  // Find team with highest non-feature work
  const highestNonFeature = [...teams].sort((a, b) =>
    (b.work_distribution.maintenance_pct + b.work_distribution.defect_pct) -
    (a.work_distribution.maintenance_pct + a.work_distribution.defect_pct)
  )[0];

  return `
            <div class="card full-width">
                <div class="card-header">
                    <span class="card-title">
                        <span class="card-title-icon" style="background: linear-gradient(135deg, var(--accent-yellow), var(--accent-orange));">📋</span>
                        Summary
                    </span>
                </div>
                <div class="card-body">
                    <div class="summary-grid">
                        <div class="summary-stat">
                            <div class="stat-icon" style="background: rgba(0, 212, 170, 0.2); color: var(--accent-cyan);">🏆</div>
                            <div class="stat-value" style="color: var(--accent-cyan);">${summary.most_consistent}</div>
                            <div class="stat-label">Most Consistent</div>
                        </div>
                        <div class="summary-stat">
                            <div class="stat-icon" style="background: rgba(168, 85, 247, 0.2); color: var(--accent-purple);">⚠️</div>
                            <div class="stat-value" style="color: var(--accent-purple);">${summary.least_consistent}</div>
                            <div class="stat-label">Least Consistent</div>
                        </div>
                        <div class="summary-stat">
                            <div class="stat-icon" style="background: rgba(0, 212, 170, 0.2); color: var(--accent-cyan);">⚖️</div>
                            <div class="stat-value" style="color: var(--accent-cyan);">${summary.most_balanced}</div>
                            <div class="stat-label">Most Well Rounded</div>
                        </div>
                        <div class="summary-stat">
                            <div class="stat-icon" style="background: rgba(168, 85, 247, 0.2); color: var(--accent-purple);">🔧</div>
                            <div class="stat-value" style="color: var(--accent-purple);">${highestNonFeature ? getDisplayName(highestNonFeature) : 'N/A'}</div>
                            <div class="stat-label">Highest Non-Feature Work</div>
                        </div>
                    </div>
                </div>
            </div>
  `;
}

function generateChartScripts(teams: TeamComparisonData[]): string {
  // Prepare velocity chart data
  const velocityDatasets = teams.map((team, idx) => {
    const color = getTeamColor(idx);
    const data = team.sprints.map(s => s.completed_work);

    return `{
                        label: '${getDisplayName(team)}',
                        data: [${data.join(', ')}],
                        borderColor: '${color.hex}',
                        backgroundColor: 'rgba(${color.rgb}, 0.1)',
                        fill: true,
                        borderWidth: 2,
                        tension: 0.3,
                        pointRadius: 4,
                        pointBackgroundColor: '#0f0d1a',
                        pointBorderColor: '${color.hex}',
                        pointBorderWidth: 2
                    }`;
  }).join(',\n                    ');

  // Get sprint labels from first team
  const sprintLabels = teams[0]?.sprints.map(s => `'${s.sprint_name}'`).join(', ') || "'Sprint 1', 'Sprint 2', 'Sprint 3'";

  // Prepare radar chart data
  const radarDatasets = teams.map((team, idx) => {
    const color = getTeamColor(idx);
    const rm = team.radar_metrics;

    return `{
                        label: '${getDisplayName(team)}',
                        data: [${rm.consistency}, ${rm.velocity}, ${rm.accuracy}, ${rm.feature_focus}, ${rm.balance}],
                        borderColor: '${color.hex}',
                        backgroundColor: 'rgba(${color.rgb}, 0.15)',
                        borderWidth: 2,
                        pointRadius: 4,
                        pointBackgroundColor: '${color.hex}'
                    }`;
  }).join(',\n                    ');

  // Calculate Y axis range for velocity chart
  const allVelocities = teams.flatMap(t => t.sprints.map(s => s.completed_work));
  const minVel = Math.max(0, Math.floor((Math.min(...allVelocities) - 20) / 50) * 50);
  const maxVel = Math.ceil((Math.max(...allVelocities) + 20) / 50) * 50;

  return `
    <script>
        const chartColors = {
            cyan: '#00d4aa',
            purple: '#a855f7',
            orange: '#f97316'
        };

        // Velocity Chart
        new Chart(document.getElementById('velocityChart').getContext('2d'), {
            type: 'line',
            data: {
                labels: [${sprintLabels}],
                datasets: [
                    ${velocityDatasets}
                ]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                plugins: { legend: { display: false } },
                scales: {
                    x: { grid: { color: '#2d2640' }, ticks: { color: '#71717a', font: { size: 10 } } },
                    y: { min: ${minVel}, max: ${maxVel}, grid: { color: '#2d2640' }, ticks: { color: '#71717a', font: { size: 10 } } }
                }
            }
        });

        // Radar Chart
        new Chart(document.getElementById('radarChart').getContext('2d'), {
            type: 'radar',
            data: {
                labels: ['Consistency', 'Velocity', 'Accuracy', 'Feature Focus', 'Balance'],
                datasets: [
                    ${radarDatasets}
                ]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                plugins: { legend: { display: false } },
                scales: {
                    r: {
                        beginAtZero: true,
                        max: 100,
                        ticks: { stepSize: 25, color: '#71717a', backdropColor: 'transparent', font: { size: 9 } },
                        grid: { color: '#2d2640' },
                        angleLines: { color: '#2d2640' },
                        pointLabels: { color: '#a1a1aa', font: { size: 10 } }
                    }
                }
            }
        });
    </script>
  `;
}

function generateStyles(): string {
  return `
    <style>
        :root {
            --bg-primary: #0f0d1a;
            --bg-secondary: #1a1625;
            --bg-card: #1e1a2d;
            --bg-card-hover: #252038;
            --accent-cyan: #00d4aa;
            --accent-purple: #a855f7;
            --accent-pink: #ec4899;
            --accent-orange: #f97316;
            --accent-blue: #3b82f6;
            --accent-yellow: #fbbf24;
            --text-primary: #ffffff;
            --text-secondary: #a1a1aa;
            --text-muted: #71717a;
            --border-color: #2d2640;
            --success: #22c55e;
            --warning: #f59e0b;
            --danger: #ef4444;
        }

        * { margin: 0; padding: 0; box-sizing: border-box; }

        body {
            font-family: 'DM Sans', sans-serif;
            background: var(--bg-primary);
            color: var(--text-primary);
            min-height: 100vh;
            padding: 20px 24px;
        }

        .panel-container { width: 100%; max-width: 100%; display: flex; flex-direction: column; gap: 16px; }
        .panel-header { display: flex; align-items: center; justify-content: space-between; padding-bottom: 16px; border-bottom: 1px solid var(--border-color); }
        .panel-title { font-size: 16px; font-weight: 600; color: var(--text-primary); }
        .close-btn { width: 28px; height: 28px; border-radius: 6px; background: var(--bg-card); border: 1px solid var(--border-color); color: var(--text-secondary); cursor: pointer; display: flex; align-items: center; justify-content: center; transition: all 0.2s; }
        .close-btn:hover { background: var(--bg-card-hover); color: var(--text-primary); }

        .teams-context { display: flex; align-items: center; gap: 10px; padding: 12px 14px; background: var(--bg-card); border-radius: 10px; border: 1px solid var(--border-color); }
        .context-label { font-size: 11px; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.5px; flex-shrink: 0; }
        .context-teams { display: flex; flex-wrap: wrap; gap: 8px; }
        .context-team-tag { display: flex; align-items: center; gap: 5px; padding: 5px 10px; background: var(--bg-secondary); border-radius: 6px; font-size: 12px; color: var(--text-primary); font-weight: 500; }
        .context-team-tag .dot { width: 6px; height: 6px; border-radius: 50%; }
        .context-team-tag.color-a .dot { background: var(--accent-cyan); }
        .context-team-tag.color-b .dot { background: var(--accent-purple); }
        .context-team-tag.color-c .dot { background: var(--accent-orange); }

        .card { background: var(--bg-card); border-radius: 12px; border: 1px solid var(--border-color); overflow: hidden; }
        .card-header { display: flex; align-items: center; justify-content: space-between; padding: 14px 16px; border-bottom: 1px solid var(--border-color); }
        .card-title { font-size: 13px; font-weight: 600; color: var(--text-primary); display: flex; align-items: center; gap: 8px; }
        .card-title-icon { width: 18px; height: 18px; border-radius: 4px; display: flex; align-items: center; justify-content: center; font-size: 10px; }
        .card-body { padding: 16px; }

        .rankings-list { display: flex; flex-direction: column; gap: 8px; }
        .ranking-item { display: flex; align-items: center; gap: 12px; padding: 14px; background: var(--bg-secondary); border-radius: 8px; transition: all 0.2s; border: 1px solid transparent; }
        .ranking-item:hover { background: var(--bg-card-hover); }
        .ranking-item.color-a { border-color: rgba(0, 212, 170, 0.3); background: rgba(0, 212, 170, 0.05); }
        .ranking-item.color-b { border-color: rgba(168, 85, 247, 0.3); background: rgba(168, 85, 247, 0.05); }
        .ranking-item.color-c { border-color: rgba(249, 115, 22, 0.3); background: rgba(249, 115, 22, 0.05); }

        .rank-badge { width: 32px; height: 32px; border-radius: 8px; display: flex; align-items: center; justify-content: center; font-size: 13px; font-weight: 700; font-family: 'JetBrains Mono', monospace; flex-shrink: 0; }
        .rank-1 { background: linear-gradient(135deg, #fbbf24, #f59e0b); color: #000; }
        .rank-2 { background: linear-gradient(135deg, #94a3b8, #64748b); color: #000; }
        .rank-3 { background: linear-gradient(135deg, #cd7c32, #a85d1c); color: #fff; }

        .team-info { flex: 1; min-width: 0; }
        .team-name { font-size: 14px; font-weight: 600; color: var(--text-primary); margin-bottom: 2px; }
        .team-meta { font-size: 11px; color: var(--text-muted); }

        .metric-display { text-align: right; }
        .metric-value { font-size: 20px; font-weight: 700; font-family: 'JetBrains Mono', monospace; }
        .metric-value.high { color: var(--success); }
        .metric-value.medium { color: var(--warning); }
        .metric-value.low { color: var(--danger); }
        .metric-label { font-size: 10px; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.3px; }

        .variance-bar { display: flex; align-items: center; gap: 8px; margin-top: 6px; }
        .variance-track { flex: 1; height: 4px; background: var(--bg-card); border-radius: 2px; overflow: hidden; }
        .variance-fill { height: 100%; border-radius: 2px; }
        .variance-value { font-size: 10px; font-family: 'JetBrains Mono', monospace; color: var(--text-muted); min-width: 40px; text-align: right; }

        .distribution-section { display: flex; flex-direction: column; gap: 14px; }
        .dist-item { display: flex; flex-direction: column; gap: 6px; }
        .dist-header { display: flex; align-items: center; justify-content: space-between; }
        .dist-team-name { font-size: 12px; font-weight: 600; display: flex; align-items: center; gap: 6px; }
        .dist-team-name .dot { width: 8px; height: 8px; border-radius: 50%; }
        .dist-item.color-a .dist-team-name { color: var(--accent-cyan); }
        .dist-item.color-a .dot { background: var(--accent-cyan); }
        .dist-item.color-b .dist-team-name { color: var(--accent-purple); }
        .dist-item.color-b .dot { background: var(--accent-purple); }
        .dist-item.color-c .dist-team-name { color: var(--accent-orange); }
        .dist-item.color-c .dot { background: var(--accent-orange); }
        .dist-balance { font-size: 11px; color: var(--text-muted); font-family: 'JetBrains Mono', monospace; }

        .stacked-bar { height: 28px; display: flex; border-radius: 5px; overflow: hidden; background: var(--bg-card); }
        .bar-segment { height: 100%; display: flex; align-items: center; justify-content: center; font-size: 9px; font-weight: 600; color: rgba(255,255,255,0.9); transition: all 0.3s; }
        .bar-segment:hover { filter: brightness(1.15); }
        .segment-feature { background: #00d4aa; }
        .segment-enhancement { background: #3b82f6; }
        .segment-maintenance { background: #a855f7; }
        .segment-defect { background: #f97316; }
        .segment-security { background: #ec4899; }

        .dist-legend { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--border-color); justify-content: center; }
        .dist-legend-item { display: flex; align-items: center; gap: 5px; font-size: 10px; color: var(--text-muted); }
        .dist-legend-item .box { width: 10px; height: 10px; border-radius: 2px; }

        .chart-container { position: relative; height: 200px; }
        .chart-legend { display: flex; justify-content: center; flex-wrap: wrap; gap: 12px; margin-top: 12px; }
        .legend-item { display: flex; align-items: center; gap: 6px; font-size: 11px; color: var(--text-secondary); }
        .legend-dot { width: 8px; height: 8px; border-radius: 50%; }

        .insight-box { background: linear-gradient(135deg, rgba(0, 212, 170, 0.1), rgba(59, 130, 246, 0.1)); border: 1px solid rgba(0, 212, 170, 0.2); border-radius: 8px; padding: 14px; margin-top: 14px; }
        .insight-header { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
        .insight-icon { width: 20px; height: 20px; border-radius: 4px; background: var(--accent-cyan); display: flex; align-items: center; justify-content: center; font-size: 11px; color: var(--bg-primary); }
        .insight-title { font-size: 12px; font-weight: 600; color: var(--accent-cyan); }
        .insight-text { font-size: 12px; color: var(--text-secondary); line-height: 1.6; }
        .hl-a { color: var(--accent-cyan); font-weight: 600; }
        .hl-b { color: var(--accent-purple); font-weight: 600; }
        .hl-c { color: var(--accent-orange); font-weight: 600; }

        .summary-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 10px; }
        .summary-stat { background: var(--bg-secondary); border-radius: 8px; padding: 14px; text-align: center; }
        .stat-icon { width: 32px; height: 32px; border-radius: 8px; display: flex; align-items: center; justify-content: center; margin: 0 auto 8px; font-size: 14px; }
        .stat-value { font-size: 14px; font-weight: 700; margin-bottom: 2px; }
        .stat-label { font-size: 10px; color: var(--text-muted); }

        .cards-grid { display: grid; grid-template-columns: 1fr; gap: 16px; }

        @media (min-width: 800px) {
            .cards-grid { grid-template-columns: repeat(2, 1fr); }
            .cards-grid .card.full-width { grid-column: 1 / -1; }
            .chart-container { height: 260px; }
            .rankings-list { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; }
            .summary-grid { grid-template-columns: repeat(4, 1fr); }
            .distribution-section { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; }
        }

        @keyframes fadeInUp { from { opacity: 0; transform: translateY(10px); } to { opacity: 1; transform: translateY(0); } }
        .card, .teams-context { animation: fadeInUp 0.3s ease forwards; }
    </style>
  `;
}
