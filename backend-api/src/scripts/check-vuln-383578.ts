/**
 * Check what vulnerability 383578 actually is
 */

import { Pool } from "pg";
import * as dotenv from "dotenv";

dotenv.config();

async function checkVuln383578() {
  console.log("=".repeat(70));
  console.log("CHECKING VULNERABILITY 383578");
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
        MAX(details->>'description') as description,
        MAX(details->>'remediation_notes') as remediation,
        MAX(vulnerability_type) as vuln_type,
        severity,
        COUNT(*) as instances,
        COUNT(DISTINCT configuration_item) as servers_affected,
        ARRAY_AGG(DISTINCT server_type) FILTER (WHERE server_type IS NOT NULL) as server_types
      FROM vulnerability_findings
      WHERE vulnerability_code = '383578'
        AND deleted_at IS NULL
        AND status IN ('Active', 'New', 'Re-Opened')
      GROUP BY vulnerability_code, severity
    `);

    if (result.rows.length > 0) {
      const r = result.rows[0];
      console.log("\nCode:", r.vulnerability_code);
      console.log("Name:", r.vulnerability_name);
      console.log("Type:", r.vuln_type);
      console.log("Severity:", r.severity);
      console.log("Instances:", r.instances);
      console.log("Servers Affected:", r.servers_affected);
      console.log("Server Types:", r.server_types?.join(", "));
      console.log("\n--- Description ---");
      console.log(r.description?.substring(0, 800) || "No description available");
      console.log("\n--- Remediation ---");
      console.log(r.remediation?.substring(0, 500) || "No remediation notes available");
    } else {
      console.log("Vulnerability 383578 not found in active vulnerabilities");
    }

    console.log("\n" + "=".repeat(70));

    } finally {
      client.release();
    }
  } finally {
    // ✅ FIX: ALWAYS close pool, even if error before pool.connect()
    await pool.end();
  }
}

checkVuln383578().catch((err) => {
  console.error("❌ Error:", err.message);
  process.exit(1);
});
