/**
 * Generate Key Takeaways Insights using pre-calculated data
 *
 * This script:
 * 1. Calculates exact metrics from database
 * 2. Passes to Gemini model with structured prompt
 * 3. Returns formatted Key Takeaways insights
 */

import { Pool } from "pg";
import * as dotenv from "dotenv";
import { generateText } from "ai";
import { createVertex } from "@ai-sdk/google-vertex";

dotenv.config();

// =============================================================================
// MODEL CONFIGURATION
// =============================================================================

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

interface KeyTakeawaysData {
  riskConcentration: {
    top10AssetsCount: number;
    totalAssetsInClass: number;
    percentOfEstate: number;
    criticalVulnsInTop10: number;
    totalCriticalVulnsInClass: number;
    percentOfCriticalVulns: number;
    highestRiskClass: string;
  };
  remediationVelocity: {
    criticalOver90DaysInTop10: number;
    totalCriticalInTop10: number;
    percentOver90Days: number;
    status: "critical_failure" | "needs_improvement" | "acceptable";
  };
  ownership: {
    responsibleTeam: string;
    uniqueTeamsCount: number;
    isConsolidated: boolean;
    teamsList: string[];
  };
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

async function calculateKeyTakeawaysData(pool: Pool): Promise<KeyTakeawaysData> {
  console.log("[Data] Calculating Key Takeaways metrics from database...");
  const client = await pool.connect();

  try {
    // Step 1: Find the highest risk class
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

    // Step 2: Get total assets in that class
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

    // Step 3: Get TOP 10 assets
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
      ORDER BY total_critical DESC, critical_over_90_days DESC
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

    // Step 4: Calculate aggregates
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

    let remediationStatus: "critical_failure" | "needs_improvement" | "acceptable";
    if (percentOver90Days >= 90) {
      remediationStatus = "critical_failure";
    } else if (percentOver90Days >= 50) {
      remediationStatus = "needs_improvement";
    } else {
      remediationStatus = "acceptable";
    }

    console.log("[Data] Metrics calculated successfully");

    return {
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
  } finally {
    client.release();
  }
}

// =============================================================================
// GENERATE INSIGHTS WITH MODEL
// =============================================================================

async function generateKeyTakeawaysInsights(data: KeyTakeawaysData): Promise<string> {
  console.log("[Model] Generating Key Takeaways insights...");

  const prompt = `
You are a senior cybersecurity analyst. Based on the following PRE-CALCULATED vulnerability metrics, generate a "Key Takeaways" section with exactly 3 insights.

## PRE-CALCULATED METRICS (USE THESE EXACT NUMBERS)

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

Generate exactly 3 Key Takeaways using this EXACT format:

**Key Takeaways**

**Risk Concentration:** These ${data.riskConcentration.top10AssetsCount} assets (approximately ${data.riskConcentration.percentOfEstate}% of the total ${data.riskConcentration.highestRiskClass} estate) harbor ${data.riskConcentration.percentOfCriticalVulns}% of all active Critical (5) vulnerabilities on ${data.riskConcentration.highestRiskClass}s (${data.riskConcentration.criticalVulnsInTop10} out of ${data.riskConcentration.totalCriticalVulnsInClass}).

**Remediation Velocity Failure:** The fact that ${data.remediationVelocity.percentOver90Days}% of the critical vulnerabilities on these top assets are >90 days old suggests a ${data.remediationVelocity.status === 'critical_failure' ? 'critical failure' : data.remediationVelocity.status === 'needs_improvement' ? 'significant gap' : 'moderate concern'} in the patch management process for your most important assets.

**Ownership:** ${data.ownership.isConsolidated
  ? `The risk is fully consolidated under the ${data.ownership.responsibleTeam}, allowing for a single, focused remediation mandate.`
  : `The risk is distributed across ${data.ownership.uniqueTeamsCount} teams (${data.ownership.teamsList.join(', ')}), requiring coordination across teams for effective remediation.`}

IMPORTANT: Use the EXACT numbers provided above. Do not calculate, estimate, or round any values differently.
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
  console.log("=".repeat(70));
  console.log("GENERATING KEY TAKEAWAYS INSIGHTS");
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
    // Step 1: Calculate data from database
    const data = await calculateKeyTakeawaysData(pool);

    // Print calculated data
    console.log("\n--- Calculated Metrics ---");
    console.log(`Highest Risk Class: ${data.riskConcentration.highestRiskClass}`);
    console.log(`Top 10 Assets: ${data.riskConcentration.top10AssetsCount} (${data.riskConcentration.percentOfEstate}% of estate)`);
    console.log(`Critical in Top 10: ${data.riskConcentration.criticalVulnsInTop10} (${data.riskConcentration.percentOfCriticalVulns}% of all critical)`);
    console.log(`Over 90 Days: ${data.remediationVelocity.percentOver90Days}% (Status: ${data.remediationVelocity.status})`);
    console.log(`Ownership: ${data.ownership.isConsolidated ? 'Consolidated' : 'Distributed'} - ${data.ownership.teamsList.join(', ')}`);

    // Step 2: Generate insights with model
    const insights = await generateKeyTakeawaysInsights(data);

    // Step 3: Print results
    console.log("\n" + "=".repeat(70));
    console.log("KEY TAKEAWAYS INSIGHTS (Model Output)");
    console.log("=".repeat(70));
    console.log(insights);
    console.log("\n" + "=".repeat(70));

  } finally {
    // ✅ FIX: ALWAYS close pool, even if error before calculateKeyTakeawaysData()
    await pool.end();
  }
}

main().catch((err) => {
  console.error("❌ Error:", err.message);
  process.exit(1);
});
