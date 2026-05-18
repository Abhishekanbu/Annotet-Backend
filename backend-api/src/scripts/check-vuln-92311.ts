/**
 * Check what vulnerability 92311 is
 */

import { Pool } from "pg";
import * as dotenv from "dotenv";

dotenv.config();

async function checkVuln92311() {
  console.log("=".repeat(70));
  console.log("CHECKING VULNERABILITY 92311");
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
    const result = await client.query(`
      SELECT
        vulnerability_code,
        MAX(summary) as vulnerability_name,
        MAX(vulnerability_type) as vuln_type,
        severity,
        source,
        COUNT(*) as instances,
        COUNT(DISTINCT configuration_item) as servers_affected,
        ARRAY_AGG(DISTINCT server_type) FILTER (WHERE server_type IS NOT NULL) as server_types,
        MIN(first_found_at) as first_found,
        MAX(last_found_at) as last_found
      FROM vulnerability_findings
      WHERE vulnerability_code = '92311'
        AND deleted_at IS NULL
        AND status IN ('Active', 'New', 'Re-Opened')
      GROUP BY vulnerability_code, severity, source
    `);

    if (result.rows.length > 0) {
      const r = result.rows[0];
      console.log("\n--- VULNERABILITY 92311 DETAILS ---\n");
      console.log("Code:", r.vulnerability_code);
      console.log("Name:", r.vulnerability_name);
      console.log("Type:", r.vuln_type);
      console.log("Severity:", r.severity);
      console.log("Source:", r.source);
      console.log("Instances:", r.instances);
      console.log("Servers Affected:", r.servers_affected);
      console.log("Server Types:", r.server_types?.join(", "));
      console.log("First Found:", r.first_found);
      console.log("Last Found:", r.last_found);
    } else {
      console.log("Vulnerability 92311 not found in active vulnerabilities");
    }

    // Also check ALGDEMATICPDAPP
    console.log("\n" + "=".repeat(70));
    console.log("CHECKING HOST: ALGDEMATICPDAPP");
    console.log("=".repeat(70));

    const hostResult = await client.query(`
      SELECT
        configuration_item,
        server_type,
        COUNT(*) as total_vulns,
        COUNT(*) FILTER (WHERE LOWER(severity) LIKE '%critical%' OR LOWER(severity) LIKE '%5%') as critical_count,
        COUNT(*) FILTER (WHERE LOWER(severity) LIKE '%high%' OR LOWER(severity) LIKE '%4%') as high_count,
        COUNT(*) FILTER (
          WHERE (LOWER(severity) LIKE '%critical%' OR LOWER(severity) LIKE '%5%')
          AND EXTRACT(day FROM NOW() - first_found_at) > 90
        ) as critical_over_90_days
      FROM vulnerability_findings
      WHERE configuration_item = 'ALGDEMATICPDAPP'
        AND deleted_at IS NULL
        AND status IN ('Active', 'New', 'Re-Opened')
      GROUP BY configuration_item, server_type
    `);

    if (hostResult.rows.length > 0) {
      const h = hostResult.rows[0];
      console.log("\nHost:", h.configuration_item);
      console.log("Server Type:", h.server_type);
      console.log("Total Vulnerabilities:", h.total_vulns);
      console.log("Critical:", h.critical_count);
      console.log("High:", h.high_count);
      console.log("Critical >90 days:", h.critical_over_90_days);
    } else {
      console.log("Host ALGDEMATICPDAPP not found");
    }

    } finally {
      client.release();
    }
  } finally {
    // ✅ FIX: ALWAYS close pool, even if error before pool.connect()
    await pool.end();
  }
}

checkVuln92311().catch((err) => {
  console.error("❌ Error:", err.message);
  process.exit(1);
});
