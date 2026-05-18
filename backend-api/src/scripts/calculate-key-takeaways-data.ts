/**
 * Calculate the exact data needed for Key Takeaways insights
 *
 * This script calculates:
 * 1. Risk Concentration - % of critical vulns in top 10 assets
 * 2. Remediation Velocity - % of critical vulns > 90 days old
 * 3. Ownership - Team consolidation analysis
 */

import { Pool } from "pg";
import * as dotenv from "dotenv";

dotenv.config();

// =============================================================================
// TYPE DEFINITIONS
// =============================================================================

export interface KeyTakeawaysData {
  // Risk Concentration
  riskConcentration: {
    top10AssetsCount: number;
    totalAssetsInClass: number;
    percentOfEstate: number;
    criticalVulnsInTop10: number;
    totalCriticalVulnsInClass: number;
    percentOfCriticalVulns: number;
    highestRiskClass: string;
  };

  // Remediation Velocity
  remediationVelocity: {
    criticalOver90DaysInTop10: number;
    totalCriticalInTop10: number;
    percentOver90Days: number;
    status: "critical_failure" | "needs_improvement" | "acceptable";
  };

  // Ownership
  ownership: {
    responsibleTeam: string;
    uniqueTeamsCount: number;
    isConsolidated: boolean;
    teamsList: string[];
  };

  // Top 10 Assets Detail
  top10Assets: Array<{
    hostname: string;
    serverClass: string;
    responsibleTeam: string;
    totalCritical: number;
    criticalOver90Days: number;
    totalHigh: number;
  }>;
}

// =============================================================================
// CALCULATE KEY TAKEAWAYS DATA
// =============================================================================

async function calculateKeyTakeawaysData(): Promise<KeyTakeawaysData> {
  console.log("=".repeat(70));
  console.log("CALCULATING KEY TAKEAWAYS DATA");
  console.log("=".repeat(70));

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
    const client = await pool.connect();

    try {
    // Step 1: Find the highest risk class (server_type with most critical vulns)
    console.log("\n>>> Step 1: Finding highest risk class...");
    const highestRiskClassQuery = `
      SELECT server_type, COUNT(*) as critical_count
      FROM vulnerability_findings
      WHERE deleted_at IS NULL
        AND status IN ('Active', 'New', 'Re-Opened')
        AND install_status NOT IN ('Retired', 'Disposed')
        AND (LOWER(severity) LIKE '%critical%' OR LOWER(severity) LIKE '%5%')
      GROUP BY server_type
      ORDER BY critical_count DESC
      LIMIT 1
    `;
    const highestRiskResult = await client.query(highestRiskClassQuery);
    const highestRiskClass = highestRiskResult.rows[0]?.server_type || 'Unknown';
    const totalCriticalInClass = parseInt(highestRiskResult.rows[0]?.critical_count || '0');

    console.log(`   Highest Risk Class: ${highestRiskClass}`);
    console.log(`   Total Critical in Class: ${totalCriticalInClass}`);

    // Step 2: Get total assets in that class
    console.log("\n>>> Step 2: Counting total assets in class...");
    const totalAssetsQuery = `
      SELECT COUNT(DISTINCT configuration_item) as total_assets
      FROM vulnerability_findings
      WHERE deleted_at IS NULL
        AND status IN ('Active', 'New', 'Re-Opened')
        AND install_status NOT IN ('Retired', 'Disposed')
        AND server_type = $1
    `;
    const totalAssetsResult = await client.query(totalAssetsQuery, [highestRiskClass]);
    const totalAssetsInClass = parseInt(totalAssetsResult.rows[0]?.total_assets || '0');

    console.log(`   Total Assets in ${highestRiskClass}: ${totalAssetsInClass}`);

    // Step 3: Get TOP 10 assets in that class ranked by critical count
    console.log("\n>>> Step 3: Finding TOP 10 asset hotspots...");
    const top10AssetsQuery = `
      SELECT
        configuration_item as hostname,
        server_type as server_class,
        CASE
          WHEN server_type LIKE '%Linux%' THEN 'Linux Team'
          WHEN server_type LIKE '%Windows%' THEN 'Windows/Infrastructure Team'
          WHEN server_type LIKE '%Network%' THEN 'Network Team'
          ELSE 'Infrastructure Team'
        END as responsible_team,
        COUNT(*) FILTER (WHERE LOWER(severity) LIKE '%critical%' OR LOWER(severity) LIKE '%5%') as total_critical,
        COUNT(*) FILTER (
          WHERE (LOWER(severity) LIKE '%critical%' OR LOWER(severity) LIKE '%5%')
          AND EXTRACT(day FROM NOW() - first_found_at) > 90
        ) as critical_over_90_days,
        COUNT(*) FILTER (WHERE LOWER(severity) LIKE '%high%' OR LOWER(severity) LIKE '%4%') as total_high
      FROM vulnerability_findings
      WHERE deleted_at IS NULL
        AND status IN ('Active', 'New', 'Re-Opened')
        AND install_status NOT IN ('Retired', 'Disposed')
        AND server_type = $1
      GROUP BY configuration_item, server_type
      HAVING COUNT(*) FILTER (WHERE LOWER(severity) LIKE '%critical%' OR LOWER(severity) LIKE '%5%') > 0
      ORDER BY
        total_critical DESC,
        critical_over_90_days DESC
      LIMIT 10
    `;
    const top10Result = await client.query(top10AssetsQuery, [highestRiskClass]);
    const top10Assets = top10Result.rows.map((r: any) => ({
      hostname: r.hostname,
      serverClass: r.server_class,
      responsibleTeam: r.responsible_team,
      totalCritical: parseInt(r.total_critical),
      criticalOver90Days: parseInt(r.critical_over_90_days),
      totalHigh: parseInt(r.total_high),
    }));

    // Step 4: Calculate aggregates from top 10
    const criticalVulnsInTop10 = top10Assets.reduce((sum, a) => sum + a.totalCritical, 0);
    const criticalOver90DaysInTop10 = top10Assets.reduce((sum, a) => sum + a.criticalOver90Days, 0);
    const uniqueTeams = [...new Set(top10Assets.map(a => a.responsibleTeam))];

    // Step 5: Calculate percentages
    const percentOfEstate = totalAssetsInClass > 0
      ? Math.round((top10Assets.length / totalAssetsInClass) * 100 * 10) / 10
      : 0;

    const percentOfCriticalVulns = totalCriticalInClass > 0
      ? Math.round((criticalVulnsInTop10 / totalCriticalInClass) * 100)
      : 0;

    const percentOver90Days = criticalVulnsInTop10 > 0
      ? Math.round((criticalOver90DaysInTop10 / criticalVulnsInTop10) * 100)
      : 0;

    // Determine remediation status
    let remediationStatus: "critical_failure" | "needs_improvement" | "acceptable";
    if (percentOver90Days >= 90) {
      remediationStatus = "critical_failure";
    } else if (percentOver90Days >= 50) {
      remediationStatus = "needs_improvement";
    } else {
      remediationStatus = "acceptable";
    }

    const result: KeyTakeawaysData = {
      riskConcentration: {
        top10AssetsCount: top10Assets.length,
        totalAssetsInClass,
        percentOfEstate,
        criticalVulnsInTop10,
        totalCriticalVulnsInClass: totalCriticalInClass,
        percentOfCriticalVulns,
        highestRiskClass,
      },
      remediationVelocity: {
        criticalOver90DaysInTop10,
        totalCriticalInTop10: criticalVulnsInTop10,
        percentOver90Days,
        status: remediationStatus,
      },
      ownership: {
        responsibleTeam: uniqueTeams[0] || 'Unknown',
        uniqueTeamsCount: uniqueTeams.length,
        isConsolidated: uniqueTeams.length === 1,
        teamsList: uniqueTeams,
      },
      top10Assets,
    };

    // Print results
    console.log("\n" + "=".repeat(70));
    console.log("KEY TAKEAWAYS DATA (Pass this to Model)");
    console.log("=".repeat(70));

    console.log("\n📊 RISK CONCENTRATION:");
    console.log(`   These ${result.riskConcentration.top10AssetsCount} assets (approximately ${result.riskConcentration.percentOfEstate}% of the total ${result.riskConcentration.highestRiskClass} estate)`);
    console.log(`   harbor ${result.riskConcentration.percentOfCriticalVulns}% of all active Critical (5) vulnerabilities on ${result.riskConcentration.highestRiskClass}s`);
    console.log(`   (${result.riskConcentration.criticalVulnsInTop10} out of ${result.riskConcentration.totalCriticalVulnsInClass}).`);

    console.log("\n⏱️  REMEDIATION VELOCITY:");
    console.log(`   ${result.remediationVelocity.percentOver90Days}% of the critical vulnerabilities on these top assets are >90 days old.`);
    console.log(`   Status: ${result.remediationVelocity.status.toUpperCase().replace('_', ' ')}`);

    console.log("\n👥 OWNERSHIP:");
    if (result.ownership.isConsolidated) {
      console.log(`   The risk is fully consolidated under the ${result.ownership.responsibleTeam},`);
      console.log(`   allowing for a single, focused remediation mandate.`);
    } else {
      console.log(`   Risk is distributed across ${result.ownership.uniqueTeamsCount} teams: ${result.ownership.teamsList.join(', ')}.`);
    }

    console.log("\n📋 TOP 10 ASSETS:");
    top10Assets.forEach((a, i) => {
      console.log(`   ${i + 1}. ${a.hostname}`);
      console.log(`      Critical: ${a.totalCritical} | >90 days: ${a.criticalOver90Days} | High: ${a.totalHigh}`);
    });

      return result;

    } finally {
      client.release();
    }
  } finally {
    // ✅ FIX: ALWAYS close pool, even if error before pool.connect()
    await pool.end();
  }
}

// =============================================================================
// GENERATE PROMPT FOR MODEL
// =============================================================================

export function generateKeyTakeawaysPrompt(data: KeyTakeawaysData): string {
  return `
Based on the following pre-calculated vulnerability metrics, generate a "Key Takeaways" section with exactly 3 insights:

## PRE-CALCULATED METRICS

### Risk Concentration
- Top 10 Assets Count: ${data.riskConcentration.top10AssetsCount}
- Total Assets in ${data.riskConcentration.highestRiskClass}: ${data.riskConcentration.totalAssetsInClass}
- Percent of Estate: ${data.riskConcentration.percentOfEstate}%
- Critical Vulns in Top 10: ${data.riskConcentration.criticalVulnsInTop10}
- Total Critical Vulns in Class: ${data.riskConcentration.totalCriticalVulnsInClass}
- Percent of Critical Vulns: ${data.riskConcentration.percentOfCriticalVulns}%
- Highest Risk Class: ${data.riskConcentration.highestRiskClass}

### Remediation Velocity
- Critical >90 Days in Top 10: ${data.remediationVelocity.criticalOver90DaysInTop10}
- Total Critical in Top 10: ${data.remediationVelocity.totalCriticalInTop10}
- Percent Over 90 Days: ${data.remediationVelocity.percentOver90Days}%
- Status: ${data.remediationVelocity.status}

### Ownership
- Primary Team: ${data.ownership.responsibleTeam}
- Teams Count: ${data.ownership.uniqueTeamsCount}
- Is Consolidated: ${data.ownership.isConsolidated}
- Teams List: ${data.ownership.teamsList.join(', ')}

### Top 10 Asset Hotspots
${data.top10Assets.map((a, i) => `${i + 1}. ${a.hostname} (${a.serverClass}): Critical=${a.totalCritical}, >90days=${a.criticalOver90Days}, High=${a.totalHigh}`).join('\n')}

## REQUIRED OUTPUT FORMAT

Generate exactly 3 Key Takeaways in this format:

**Key Takeaways**

**Risk Concentration:** These [X] assets (approximately [Y]% of the total [ServerClass] estate) harbor [Z]% of all active Critical (5) vulnerabilities on [ServerClass] servers ([A] out of [B]).

**Remediation Velocity Failure:** The fact that [X]% of the critical vulnerabilities on these top assets are >90 days old suggests a [critical failure/significant gap/moderate concern] in the patch management process for your most important assets.

**Ownership:** The risk is [fully consolidated under/distributed across] the [Team Name(s)], [allowing for a single, focused remediation mandate / requiring coordination across teams].

Use the EXACT numbers from the pre-calculated metrics above. Do not calculate or estimate - use the provided values.
`;
}

// =============================================================================
// MAIN
// =============================================================================

calculateKeyTakeawaysData()
  .then((data) => {
    console.log("\n" + "=".repeat(70));
    console.log("PROMPT FOR MODEL");
    console.log("=".repeat(70));
    console.log(generateKeyTakeawaysPrompt(data));
  })
  .catch((err) => {
    console.error("❌ Error calculating key takeaways:", err.message);
    process.exit(1);
  });
