/**
 * Check where vulnerability_code comes from and what columns exist
 */

import { Pool } from "pg";
import * as dotenv from "dotenv";

dotenv.config();

async function checkVulnSource() {
  console.log("=".repeat(70));
  console.log("CHECKING WHERE vulnerability_code COMES FROM");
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
    // Get a sample row with vulnerability_code = 383578
    const result = await client.query(`
      SELECT
        id,
        vulnerability_code,
        summary,
        severity,
        vulnerability_type,
        source,
        configuration_item,
        details::text as details_json
      FROM vulnerability_findings
      WHERE vulnerability_code = '383578'
      LIMIT 1
    `);

    if (result.rows.length > 0) {
      const r = result.rows[0];
      console.log("\n--- SAMPLE ROW FOR 383578 ---\n");
      console.log("id:", r.id);
      console.log("vulnerability_code:", r.vulnerability_code);
      console.log("summary:", r.summary);
      console.log("severity:", r.severity);
      console.log("vulnerability_type:", r.vulnerability_type);
      console.log("source:", r.source);
      console.log("configuration_item:", r.configuration_item);
      console.log("\n--- DETAILS JSON (first 2000 chars) ---\n");
      console.log(r.details_json?.substring(0, 2000));
    }

    // Check if vulnerability_code is a direct column or extracted from details
    console.log("\n\n--- CHECKING COLUMN STRUCTURE ---\n");
    const columnsResult = await client.query(`
      SELECT column_name, data_type
      FROM information_schema.columns
      WHERE table_name = 'vulnerability_findings'
      ORDER BY ordinal_position
    `);

    console.log("Columns in vulnerability_findings:");
    columnsResult.rows.forEach((col: any) => {
      console.log(`  - ${col.column_name} (${col.data_type})`);
    });

    } finally {
      client.release();
    }
  } finally {
    // ✅ FIX: ALWAYS close pool, even if error before pool.connect()
    await pool.end();
  }
}

checkVulnSource().catch((err) => {
  console.error("❌ Error:", err.message);
  process.exit(1);
});
