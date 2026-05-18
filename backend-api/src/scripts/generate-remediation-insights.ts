/**
 * Generate Detailed Multi-Dimensional Remediation Insights
 *
 * This script provides comprehensive analysis on:
 * 1. Impact of fixing specific vulnerabilities (QIDs)
 * 2. Impact of patching specific assets
 * 3. Impact by server type / team
 * 4. Quick wins vs long-term remediation
 * 5. Application risk reduction
 */

import { Pool } from "pg";
import * as dotenv from "dotenv";
import { generateText } from "ai";
import { createVertex } from "@ai-sdk/google-vertex";

dotenv.config();

// =============================================================================
// DATABASE & MODEL CONFIGURATION
// =============================================================================

const pool = new Pool({
  host: process.env.DB_HOST,
  port: parseInt(process.env.DB_PORT || "5432"),
  database: process.env.DB_NAME,
  user: process.env.DATA_DB_USER || process.env.VULN_DB_USER,
  password: process.env.DATA_DB_PASSWORD || process.env.VULN_DB_PASSWORD,
  ssl: false,
});

const geminiModel = createVertex({
  project: process.env.GEMINI_PROJECT_ID || process.env.GEMINI_PORJECTID, // Support both correct and legacy typo
  location: "us-central1",
  googleAuthOptions: {
    credentials: {
      client_email: process.env.GEMINI_CLIENT_EMAIL,
      private_key: process.env.GEMINI_API_KEY,
    },
  },
});

const model = geminiModel("gemini-2.0-flash");

// =============================================================================
// TYPE DEFINITIONS
// =============================================================================

interface RemediationAnalysis {
  // Overall metrics
  overall: {
    totalVulnerabilities: number;
    totalCritical: number;
    totalHigh: number;
    totalAssets: number;
    totalOver90Days: number;
    criticalOver90Days: number;
  };

  // Dimension 1: By Vulnerability Code (QID)
  byVulnerabilityCode: Array<{
    vulnerabilityCode: string;
    summary: string;
    severity: string;
    instanceCount: number;
    affectedAssets: number;
    percentOfTotal: number;
    percentOfCritical: number;
    over90DaysCount: number;
    cumulativeReduction: number;
  }>;

  // Dimension 2: By Asset
  byAsset: Array<{
    hostname: string;
    serverType: string;
    totalVulns: number;
    criticalCount: number;
    highCount: number;
    over90Days: number;
    percentOfTotal: number;
    percentOfCritical: number;
    cumulativeReduction: number;
    appName: string | null;
  }>;

  // Dimension 3: By Server Type / Team
  byServerType: Array<{
    serverType: string;
    responsibleTeam: string;
    totalVulns: number;
    criticalCount: number;
    highCount: number;
    assetCount: number;
    percentOfTotal: number;
    percentOfCritical: number;
    avgVulnsPerAsset: number;
    over90Days: number;
  }>;

  // Dimension 4: Quick Wins (Single patch = multiple fixes)
  quickWins: Array<{
    vulnerabilityCode: string;
    summary: string;
    severity: string;
    instanceCount: number;
    affectedAssets: number;
    effortScore: number; // lower = easier (instances / assets)
    impactScore: number; // higher = better ROI
  }>;

  // Dimension 5: By Application (Business Impact)
  byApplication: Array<{
    appName: string;
    businessCriticality: string | null;
    totalVulns: number;
    criticalCount: number;
    affectedAssets: number;
    percentOfTotal: number;
    riskScore: number;
  }>;

  // Dimension 6: Age-based Priority
  byAge: {
    over180Days: { count: number; critical: number; assets: number };
    over90Days: { count: number; critical: number; assets: number };
    over60Days: { count: number; critical: number; assets: number };
    over30Days: { count: number; critical: number; assets: number };
    under30Days: { count: number; critical: number; assets: number };
  };

  // Dimension 7: Remediation Scenarios
  scenarios: Array<{
    name: string;
    description: string;
    vulnsFixed: number;
    percentReduction: number;
    criticalFixed: number;
    criticalPercentReduction: number;
    assetsImpacted: number;
    effort: "Low" | "Medium" | "High";
  }>;
}

// =============================================================================
// CALCULATE REMEDIATION ANALYSIS
// =============================================================================

async function calculateRemediationAnalysis(pool: Pool): Promise<RemediationAnalysis> {
  console.log("[Analysis] Calculating multi-dimensional remediation data...");
  const client = await pool.connect();

  try {
    const baseFilter = `
      WHERE deleted_at IS NULL
        AND status IN ('Active', 'New', 'Re-Opened')
        AND install_status NOT IN ('Retired', 'Disposed')
    `;

    // Overall metrics
    console.log("  [1/7] Overall metrics...");
    const overallQuery = `
      SELECT
        COUNT(*) as total,
        COUNT(*) FILTER (WHERE LOWER(severity) LIKE '%critical%' OR LOWER(severity) LIKE '%5%') as critical_count,
        COUNT(*) FILTER (WHERE LOWER(severity) LIKE '%high%' OR LOWER(severity) LIKE '%4%') as high_count,
        COUNT(DISTINCT configuration_item) as total_assets,
        COUNT(*) FILTER (WHERE EXTRACT(day FROM NOW() - first_found_at) > 90) as over_90_days,
        COUNT(*) FILTER (WHERE (LOWER(severity) LIKE '%critical%' OR LOWER(severity) LIKE '%5%') AND EXTRACT(day FROM NOW() - first_found_at) > 90) as critical_over_90_days
      FROM vulnerability_findings
      ${baseFilter}
    `;
    const overallResult = await client.query(overallQuery);
    const overall = overallResult.rows[0];
    const totalVulns = parseInt(overall.total);
    const totalCritical = parseInt(overall.critical_count);

    // Dimension 1: By Vulnerability Code
    console.log("  [2/7] By vulnerability code...");
    const byVulnCodeQuery = `
      SELECT
        vulnerability_code,
        MAX(summary) as summary,
        MAX(severity) as severity,
        COUNT(*) as instance_count,
        COUNT(DISTINCT configuration_item) as affected_assets,
        COUNT(*) FILTER (WHERE EXTRACT(day FROM NOW() - first_found_at) > 90) as over_90_days
      FROM vulnerability_findings
      ${baseFilter}
        AND vulnerability_code IS NOT NULL
      GROUP BY vulnerability_code
      ORDER BY instance_count DESC
      LIMIT 25
    `;
    const byVulnCodeResult = await client.query(byVulnCodeQuery);
    let cumulativeVuln = 0;
    const byVulnerabilityCode = byVulnCodeResult.rows.map((r: any) => {
      const count = parseInt(r.instance_count);
      cumulativeVuln += count;
      const isCritical = r.severity?.toLowerCase().includes('critical') || r.severity?.includes('5');
      return {
        vulnerabilityCode: r.vulnerability_code,
        summary: r.summary,
        severity: r.severity,
        instanceCount: count,
        affectedAssets: parseInt(r.affected_assets),
        percentOfTotal: Math.round((count / totalVulns) * 100 * 10) / 10,
        percentOfCritical: isCritical ? Math.round((count / totalCritical) * 100 * 10) / 10 : 0,
        over90DaysCount: parseInt(r.over_90_days),
        cumulativeReduction: Math.round((cumulativeVuln / totalVulns) * 100 * 10) / 10,
      };
    });

    // Dimension 2: By Asset
    console.log("  [3/7] By asset...");
    const byAssetQuery = `
      SELECT
        v.configuration_item as hostname,
        MAX(v.server_type) as server_type,
        COUNT(*) as total_vulns,
        COUNT(*) FILTER (WHERE LOWER(v.severity) LIKE '%critical%' OR LOWER(v.severity) LIKE '%5%') as critical_count,
        COUNT(*) FILTER (WHERE LOWER(v.severity) LIKE '%high%' OR LOWER(v.severity) LIKE '%4%') as high_count,
        COUNT(*) FILTER (WHERE EXTRACT(day FROM NOW() - v.first_found_at) > 90) as over_90_days,
        MAX(app.name) as app_name
      FROM vulnerability_findings v
      LEFT JOIN assets a ON LOWER(v.configuration_item) = LOWER(a.name)
      LEFT JOIN applications app ON a.application_name IS NOT NULL AND LOWER(a.application_name) = LOWER(app.name)
      WHERE v.deleted_at IS NULL
        AND v.status IN ('Active', 'New', 'Re-Opened')
        AND v.install_status NOT IN ('Retired', 'Disposed')
      GROUP BY v.configuration_item
      ORDER BY critical_count DESC, total_vulns DESC
      LIMIT 20
    `;
    const byAssetResult = await client.query(byAssetQuery);
    let cumulativeAsset = 0;
    let cumulativeCriticalAsset = 0;
    const byAsset = byAssetResult.rows.map((r: any) => {
      const vulns = parseInt(r.total_vulns);
      const critical = parseInt(r.critical_count);
      cumulativeAsset += vulns;
      cumulativeCriticalAsset += critical;
      return {
        hostname: r.hostname,
        serverType: r.server_type,
        totalVulns: vulns,
        criticalCount: critical,
        highCount: parseInt(r.high_count),
        over90Days: parseInt(r.over_90_days),
        percentOfTotal: Math.round((vulns / totalVulns) * 100 * 10) / 10,
        percentOfCritical: Math.round((critical / totalCritical) * 100 * 10) / 10,
        cumulativeReduction: Math.round((cumulativeAsset / totalVulns) * 100 * 10) / 10,
        appName: r.app_name,
      };
    });

    // Dimension 3: By Server Type
    console.log("  [4/7] By server type...");
    const byServerTypeQuery = `
      SELECT
        server_type,
        COUNT(*) as total_vulns,
        COUNT(*) FILTER (WHERE LOWER(severity) LIKE '%critical%' OR LOWER(severity) LIKE '%5%') as critical_count,
        COUNT(*) FILTER (WHERE LOWER(severity) LIKE '%high%' OR LOWER(severity) LIKE '%4%') as high_count,
        COUNT(DISTINCT configuration_item) as asset_count,
        COUNT(*) FILTER (WHERE EXTRACT(day FROM NOW() - first_found_at) > 90) as over_90_days
      FROM vulnerability_findings
      ${baseFilter}
      GROUP BY server_type
      ORDER BY critical_count DESC
    `;
    const byServerTypeResult = await client.query(byServerTypeQuery);
    const byServerType = byServerTypeResult.rows.map((r: any) => {
      const vulns = parseInt(r.total_vulns);
      const assets = parseInt(r.asset_count);
      return {
        serverType: r.server_type,
        responsibleTeam: r.server_type?.includes('Linux') ? 'Linux Team' :
                         r.server_type?.includes('Windows') ? 'Windows/Infrastructure Team' :
                         r.server_type?.includes('Network') ? 'Network Team' : 'Infrastructure Team',
        totalVulns: vulns,
        criticalCount: parseInt(r.critical_count),
        highCount: parseInt(r.high_count),
        assetCount: assets,
        percentOfTotal: Math.round((vulns / totalVulns) * 100 * 10) / 10,
        percentOfCritical: Math.round((parseInt(r.critical_count) / totalCritical) * 100 * 10) / 10,
        avgVulnsPerAsset: Math.round((vulns / assets) * 10) / 10,
        over90Days: parseInt(r.over_90_days),
      };
    });

    // Dimension 4: Quick Wins
    console.log("  [5/7] Quick wins analysis...");
    const quickWinsQuery = `
      SELECT
        vulnerability_code,
        MAX(summary) as summary,
        MAX(severity) as severity,
        COUNT(*) as instance_count,
        COUNT(DISTINCT configuration_item) as affected_assets
      FROM vulnerability_findings
      ${baseFilter}
        AND vulnerability_code IS NOT NULL
        AND (LOWER(severity) LIKE '%critical%' OR LOWER(severity) LIKE '%5%' OR LOWER(severity) LIKE '%high%' OR LOWER(severity) LIKE '%4%')
      GROUP BY vulnerability_code
      HAVING COUNT(DISTINCT configuration_item) >= 5
      ORDER BY COUNT(*) DESC
      LIMIT 15
    `;
    const quickWinsResult = await client.query(quickWinsQuery);
    const quickWins = quickWinsResult.rows.map((r: any) => {
      const instances = parseInt(r.instance_count);
      const assets = parseInt(r.affected_assets);
      return {
        vulnerabilityCode: r.vulnerability_code,
        summary: r.summary,
        severity: r.severity,
        instanceCount: instances,
        affectedAssets: assets,
        effortScore: Math.round((assets / instances) * 100) / 100, // Lower = single patch fixes many
        impactScore: Math.round((instances / assets) * 100) / 100, // Higher = better ROI
      };
    }).sort((a, b) => b.impactScore - a.impactScore);

    // Dimension 5: By Application
    console.log("  [6/7] By application...");
    const byAppQuery = `
      SELECT
        app.name as app_name,
        app.business_criticality,
        COUNT(*) as total_vulns,
        COUNT(*) FILTER (WHERE LOWER(v.severity) LIKE '%critical%' OR LOWER(v.severity) LIKE '%5%') as critical_count,
        COUNT(DISTINCT v.configuration_item) as affected_assets
      FROM vulnerability_findings v
      LEFT JOIN assets a ON LOWER(v.configuration_item) = LOWER(a.name)
      LEFT JOIN applications app ON a.application_name IS NOT NULL AND LOWER(a.application_name) = LOWER(app.name)
      WHERE v.deleted_at IS NULL
        AND v.status IN ('Active', 'New', 'Re-Opened')
        AND v.install_status NOT IN ('Retired', 'Disposed')
        AND app.name IS NOT NULL
      GROUP BY app.name, app.business_criticality
      ORDER BY critical_count DESC, total_vulns DESC
      LIMIT 15
    `;
    const byAppResult = await client.query(byAppQuery);
    const byApplication = byAppResult.rows.map((r: any) => {
      const vulns = parseInt(r.total_vulns);
      const critical = parseInt(r.critical_count);
      const criticalityMultiplier = r.business_criticality?.toLowerCase().includes('critical') ? 3 :
                                     r.business_criticality?.toLowerCase().includes('high') ? 2 : 1;
      return {
        appName: r.app_name,
        businessCriticality: r.business_criticality,
        totalVulns: vulns,
        criticalCount: critical,
        affectedAssets: parseInt(r.affected_assets),
        percentOfTotal: Math.round((vulns / totalVulns) * 100 * 10) / 10,
        riskScore: critical * criticalityMultiplier,
      };
    });

    // Dimension 6: By Age
    console.log("  [7/7] By age breakdown...");
    const byAgeQuery = `
      SELECT
        CASE
          WHEN EXTRACT(day FROM NOW() - first_found_at) > 180 THEN 'over_180'
          WHEN EXTRACT(day FROM NOW() - first_found_at) > 90 THEN 'over_90'
          WHEN EXTRACT(day FROM NOW() - first_found_at) > 60 THEN 'over_60'
          WHEN EXTRACT(day FROM NOW() - first_found_at) > 30 THEN 'over_30'
          ELSE 'under_30'
        END as age_bucket,
        COUNT(*) as count,
        COUNT(*) FILTER (WHERE LOWER(severity) LIKE '%critical%' OR LOWER(severity) LIKE '%5%') as critical_count,
        COUNT(DISTINCT configuration_item) as asset_count
      FROM vulnerability_findings
      ${baseFilter}
      GROUP BY age_bucket
    `;
    const byAgeResult = await client.query(byAgeQuery);
    const byAge = {
      over180Days: { count: 0, critical: 0, assets: 0 },
      over90Days: { count: 0, critical: 0, assets: 0 },
      over60Days: { count: 0, critical: 0, assets: 0 },
      over30Days: { count: 0, critical: 0, assets: 0 },
      under30Days: { count: 0, critical: 0, assets: 0 },
    };
    byAgeResult.rows.forEach((r: any) => {
      const data = { count: parseInt(r.count), critical: parseInt(r.critical_count), assets: parseInt(r.asset_count) };
      switch (r.age_bucket) {
        case 'over_180': byAge.over180Days = data; break;
        case 'over_90': byAge.over90Days = data; break;
        case 'over_60': byAge.over60Days = data; break;
        case 'over_30': byAge.over30Days = data; break;
        case 'under_30': byAge.under30Days = data; break;
      }
    });

    // Build scenarios
    const scenarios = [
      {
        name: "Fix Top 5 QIDs",
        description: `Remediate ${byVulnerabilityCode.slice(0, 5).map(v => v.vulnerabilityCode).join(', ')}`,
        vulnsFixed: byVulnerabilityCode.slice(0, 5).reduce((sum, v) => sum + v.instanceCount, 0),
        percentReduction: byVulnerabilityCode[4]?.cumulativeReduction || 0,
        criticalFixed: byVulnerabilityCode.slice(0, 5).filter(v => v.severity?.toLowerCase().includes('critical')).reduce((sum, v) => sum + v.instanceCount, 0),
        criticalPercentReduction: 0,
        assetsImpacted: byVulnerabilityCode.slice(0, 5).reduce((sum, v) => sum + v.affectedAssets, 0),
        effort: "Medium" as const,
      },
      {
        name: "Fix Top 10 Assets",
        description: "Fully patch the 10 highest-risk assets",
        vulnsFixed: byAsset.slice(0, 10).reduce((sum, a) => sum + a.totalVulns, 0),
        percentReduction: byAsset[9]?.cumulativeReduction || 0,
        criticalFixed: byAsset.slice(0, 10).reduce((sum, a) => sum + a.criticalCount, 0),
        criticalPercentReduction: Math.round((byAsset.slice(0, 10).reduce((sum, a) => sum + a.criticalCount, 0) / totalCritical) * 100),
        assetsImpacted: 10,
        effort: "High" as const,
      },
      {
        name: "Quick Wins Only",
        description: "Fix top 5 high-impact vulnerabilities (best ROI)",
        vulnsFixed: quickWins.slice(0, 5).reduce((sum, q) => sum + q.instanceCount, 0),
        percentReduction: Math.round((quickWins.slice(0, 5).reduce((sum, q) => sum + q.instanceCount, 0) / totalVulns) * 100 * 10) / 10,
        criticalFixed: quickWins.slice(0, 5).filter(q => q.severity?.toLowerCase().includes('critical')).reduce((sum, q) => sum + q.instanceCount, 0),
        criticalPercentReduction: 0,
        assetsImpacted: quickWins.slice(0, 5).reduce((sum, q) => sum + q.affectedAssets, 0),
        effort: "Low" as const,
      },
      {
        name: "Critical Over 90 Days",
        description: "Address all critical vulnerabilities older than 90 days",
        vulnsFixed: parseInt(overall.critical_over_90_days),
        percentReduction: Math.round((parseInt(overall.critical_over_90_days) / totalVulns) * 100 * 10) / 10,
        criticalFixed: parseInt(overall.critical_over_90_days),
        criticalPercentReduction: Math.round((parseInt(overall.critical_over_90_days) / totalCritical) * 100),
        assetsImpacted: byAge.over90Days.assets,
        effort: "High" as const,
      },
      {
        name: "Linux Server Focus",
        description: "Remediate all vulnerabilities on Linux Servers (highest risk class)",
        vulnsFixed: byServerType.find(s => s.serverType === 'Linux Server')?.totalVulns || 0,
        percentReduction: byServerType.find(s => s.serverType === 'Linux Server')?.percentOfTotal || 0,
        criticalFixed: byServerType.find(s => s.serverType === 'Linux Server')?.criticalCount || 0,
        criticalPercentReduction: byServerType.find(s => s.serverType === 'Linux Server')?.percentOfCritical || 0,
        assetsImpacted: byServerType.find(s => s.serverType === 'Linux Server')?.assetCount || 0,
        effort: "High" as const,
      },
    ];

    // Calculate critical percent reduction for scenarios
    if (scenarios[0]) {
      scenarios[0].criticalPercentReduction = Math.round((scenarios[0].criticalFixed / totalCritical) * 100);
    }
    if (scenarios[2]) {
      scenarios[2].criticalPercentReduction = Math.round((scenarios[2].criticalFixed / totalCritical) * 100);
    }

    console.log("[Analysis] Multi-dimensional analysis complete");

    return {
      overall: {
        totalVulnerabilities: totalVulns,
        totalCritical,
        totalHigh: parseInt(overall.high_count),
        totalAssets: parseInt(overall.total_assets),
        totalOver90Days: parseInt(overall.over_90_days),
        criticalOver90Days: parseInt(overall.critical_over_90_days),
      },
      byVulnerabilityCode,
      byAsset,
      byServerType,
      quickWins,
      byApplication,
      byAge,
      scenarios,
    };
  } finally {
    client.release();
  }
}

// =============================================================================
// GENERATE INSIGHTS WITH MODEL
// =============================================================================

async function generateRemediationInsights(data: RemediationAnalysis): Promise<string> {
  console.log("[Model] Generating detailed remediation insights...");

  const prompt = `
You are a senior cybersecurity analyst specializing in vulnerability management. Generate a comprehensive, executive-ready remediation analysis report based on the following PRE-CALCULATED metrics.

## OVERALL VULNERABILITY LANDSCAPE
- Total Active Vulnerabilities: ${data.overall.totalVulnerabilities.toLocaleString()}
- Critical Vulnerabilities: ${data.overall.totalCritical.toLocaleString()}
- High Vulnerabilities: ${data.overall.totalHigh.toLocaleString()}
- Total Affected Assets: ${data.overall.totalAssets.toLocaleString()}
- Vulnerabilities >90 Days Old: ${data.overall.totalOver90Days.toLocaleString()}
- Critical >90 Days Old: ${data.overall.criticalOver90Days.toLocaleString()}

## DIMENSION 1: TOP VULNERABILITIES BY INSTANCE COUNT
${data.byVulnerabilityCode.slice(0, 10).map((v, i) =>
  `${i + 1}. ${v.vulnerabilityCode} [${v.severity}]
     - Instances: ${v.instanceCount.toLocaleString()} (${v.percentOfTotal}% of total)
     - Affected Assets: ${v.affectedAssets}
     - >90 Days Old: ${v.over90DaysCount}
     - Cumulative Reduction if Fixed: ${v.cumulativeReduction}%
     - Summary: ${v.summary?.substring(0, 100)}...`
).join('\n')}

## DIMENSION 2: TOP 10 HIGHEST-RISK ASSETS
${data.byAsset.slice(0, 10).map((a, i) =>
  `${i + 1}. ${a.hostname} (${a.serverType})
     - Total Vulns: ${a.totalVulns} | Critical: ${a.criticalCount} | High: ${a.highCount}
     - >90 Days: ${a.over90Days}
     - % of Total: ${a.percentOfTotal}% | % of Critical: ${a.percentOfCritical}%
     - Cumulative Reduction: ${a.cumulativeReduction}%
     - Application: ${a.appName || 'N/A'}`
).join('\n')}

## DIMENSION 3: BY SERVER TYPE / TEAM
${data.byServerType.map(s =>
  `- ${s.serverType} (${s.responsibleTeam})
     Total: ${s.totalVulns.toLocaleString()} | Critical: ${s.criticalCount} | High: ${s.highCount}
     Assets: ${s.assetCount} | Avg/Asset: ${s.avgVulnsPerAsset}
     % of Total: ${s.percentOfTotal}% | % of Critical: ${s.percentOfCritical}%`
).join('\n')}

## DIMENSION 4: QUICK WINS (Best ROI - Single Patch, Multiple Fixes)
${data.quickWins.slice(0, 10).map((q, i) =>
  `${i + 1}. ${q.vulnerabilityCode} [${q.severity}]
     - ${q.instanceCount} instances across ${q.affectedAssets} assets
     - Impact Score: ${q.impactScore} (higher = better ROI)
     - ${q.summary?.substring(0, 80)}...`
).join('\n')}

## DIMENSION 5: APPLICATION RISK
${data.byApplication.slice(0, 10).map((a, i) =>
  `${i + 1}. ${a.appName} [${a.businessCriticality || 'N/A'}]
     - Vulns: ${a.totalVulns} | Critical: ${a.criticalCount}
     - Assets: ${a.affectedAssets}
     - Risk Score: ${a.riskScore}`
).join('\n')}

## DIMENSION 6: AGE-BASED BREAKDOWN
- >180 Days: ${data.byAge.over180Days.count.toLocaleString()} vulns (${data.byAge.over180Days.critical} critical) on ${data.byAge.over180Days.assets} assets
- 90-180 Days: ${data.byAge.over90Days.count.toLocaleString()} vulns (${data.byAge.over90Days.critical} critical) on ${data.byAge.over90Days.assets} assets
- 60-90 Days: ${data.byAge.over60Days.count.toLocaleString()} vulns (${data.byAge.over60Days.critical} critical) on ${data.byAge.over60Days.assets} assets
- 30-60 Days: ${data.byAge.over30Days.count.toLocaleString()} vulns (${data.byAge.over30Days.critical} critical) on ${data.byAge.over30Days.assets} assets
- <30 Days: ${data.byAge.under30Days.count.toLocaleString()} vulns (${data.byAge.under30Days.critical} critical) on ${data.byAge.under30Days.assets} assets

## REMEDIATION SCENARIOS
${data.scenarios.map(s =>
  `### ${s.name} (Effort: ${s.effort})
   ${s.description}
   - Vulnerabilities Fixed: ${s.vulnsFixed.toLocaleString()} (${s.percentReduction}% reduction)
   - Critical Fixed: ${s.criticalFixed.toLocaleString()} (${s.criticalPercentReduction}% of critical)
   - Assets Impacted: ${s.assetsImpacted}`
).join('\n\n')}

---

## REQUIRED OUTPUT FORMAT

Generate a comprehensive remediation report with the following sections:

### 1. Executive Summary
- 2-3 sentences summarizing the vulnerability posture
- Key risk highlight

### 2. Key Takeaways
**Risk Concentration:** [Use exact numbers from data]
**Remediation Velocity Failure:** [Use exact percentages]
**Ownership:** [Team consolidation analysis]

### 3. Prioritized Remediation Roadmap

#### Phase 1: Quick Wins (Week 1-2)
List specific QIDs to fix with exact impact numbers:
- "Fixing QID XXXXX will reduce total vulnerabilities by X% (YYYY instances across ZZ assets)"

#### Phase 2: High-Impact Asset Remediation (Week 3-4)
List specific assets with impact:
- "Fully patching [hostname] will eliminate X critical and Y high vulnerabilities"

#### Phase 3: Systematic Server Class Remediation (Month 2)
Breakdown by team with specific targets

### 4. Impact Analysis Table
Create a table showing:
| Action | Vulns Fixed | % Reduction | Critical Fixed | Effort |

### 5. Risk Reduction Projections
- If we fix top 5 QIDs: X% reduction
- If we fix top 10 assets: X% reduction
- If we address all >90 day critical: X% reduction

### 6. Recommendations
3-5 specific, actionable recommendations with measurable outcomes

USE EXACT NUMBERS FROM THE DATA. Do not estimate or round differently than provided.
`;

  const { text } = await generateText({
    model,
    prompt,
  });

  return text;
}

// =============================================================================
// MAIN
// =============================================================================

async function main() {
  console.log("=".repeat(80));
  console.log("MULTI-DIMENSIONAL REMEDIATION ANALYSIS");
  console.log("=".repeat(80));

  // ✅ FIX: Create pool inside function to ensure cleanup on early errors
  const pool = new Pool({
    host: process.env.DB_HOST,
    port: parseInt(process.env.DB_PORT || "5432"),
    database: process.env.DB_NAME,
    user: process.env.DATA_DB_USER || process.env.VULN_DB_USER,
    password: process.env.DATA_DB_PASSWORD || process.env.VULN_DB_PASSWORD,
    ssl: false,
  });

  try {
    // Calculate analysis
    const analysis = await calculateRemediationAnalysis(pool);

    // Print summary
    console.log("\n--- Analysis Summary ---");
    console.log(`Total Vulnerabilities: ${analysis.overall.totalVulnerabilities.toLocaleString()}`);
    console.log(`Total Critical: ${analysis.overall.totalCritical.toLocaleString()}`);
    console.log(`Top QID: ${analysis.byVulnerabilityCode[0]?.vulnerabilityCode} (${analysis.byVulnerabilityCode[0]?.instanceCount} instances)`);
    console.log(`Top Asset: ${analysis.byAsset[0]?.hostname} (${analysis.byAsset[0]?.criticalCount} critical)`);
    console.log(`Quick Wins identified: ${analysis.quickWins.length}`);
    console.log(`Scenarios defined: ${analysis.scenarios.length}`);

    // Generate insights
    const insights = await generateRemediationInsights(analysis);

    // Print results
    console.log("\n" + "=".repeat(80));
    console.log("DETAILED REMEDIATION INSIGHTS");
    console.log("=".repeat(80));
    console.log(insights);
    console.log("\n" + "=".repeat(80));

  } finally {
    // ✅ FIX: ALWAYS close pool, even if error before calculateRemediationAnalysis()
    await pool.end();
  }
}

main().catch((err) => {
  console.error("❌ Error:", err.message);
  process.exit(1);
});
