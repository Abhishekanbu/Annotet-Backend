/**
 * Debug script to investigate what fields exist in the details JSONB column
 * for different vulnerability types (Windows QIDs vs Library vulnerabilities)
 */

import { Pool } from "pg";
import * as dotenv from "dotenv";

dotenv.config();

const pool = new Pool({
  host: process.env.DB_HOST,
  port: parseInt(process.env.DB_PORT || "5432"),
  database: process.env.DB_NAME,
  user: process.env.DATA_DB_USER || process.env.VULN_DB_USER,
  password: process.env.DATA_DB_PASSWORD || process.env.VULN_DB_PASSWORD,
  ssl: false,
});

async function debugDetailsJsonb() {
  console.log("=".repeat(70));
  console.log("INVESTIGATING DETAILS JSONB COLUMN STRUCTURE");
  console.log("=".repeat(70));

  const client = await pool.connect();

  try {
    // Query 1: Get a sample Windows QID vulnerability with its full details
    console.log("\n### WINDOWS QID VULNERABILITY (e.g., 106302) ###\n");
    const windowsQidQuery = `
      SELECT
        vulnerability_code,
        summary,
        server_type,
        vulnerability_type,
        details
      FROM vulnerability_findings
      WHERE vulnerability_code = '106302'
        AND deleted_at IS NULL
      LIMIT 1
    `;
    const windowsResult = await client.query(windowsQidQuery);
    if (windowsResult.rows.length > 0) {
      const row = windowsResult.rows[0];
      console.log(`Vulnerability Code: ${row.vulnerability_code}`);
      console.log(`Summary: ${row.summary}`);
      console.log(`Server Type: ${row.server_type}`);
      console.log(`Vulnerability Type: ${row.vulnerability_type}`);
      console.log(`\nFULL DETAILS JSONB:`);
      console.log(JSON.stringify(row.details, null, 2));
      console.log(`\nALL KEYS IN DETAILS:`);
      if (row.details) {
        console.log(Object.keys(row.details));
      } else {
        console.log("details is NULL");
      }
    } else {
      console.log("No Windows QID 106302 found");
    }

    // Query 2: Get a sample library vulnerability with remediation_notes
    console.log("\n### LIBRARY VULNERABILITY (with remediation_notes) ###\n");
    const libraryQuery = `
      SELECT
        vulnerability_code,
        summary,
        server_type,
        vulnerability_type,
        details
      FROM vulnerability_findings
      WHERE details->>'remediation_notes' IS NOT NULL
        AND details->>'remediation_notes' != ''
        AND deleted_at IS NULL
      LIMIT 1
    `;
    const libraryResult = await client.query(libraryQuery);
    if (libraryResult.rows.length > 0) {
      const row = libraryResult.rows[0];
      console.log(`Vulnerability Code: ${row.vulnerability_code}`);
      console.log(`Summary: ${row.summary}`);
      console.log(`Server Type: ${row.server_type}`);
      console.log(`Vulnerability Type: ${row.vulnerability_type}`);
      console.log(`\nFULL DETAILS JSONB:`);
      console.log(JSON.stringify(row.details, null, 2));
      console.log(`\nALL KEYS IN DETAILS:`);
      if (row.details) {
        console.log(Object.keys(row.details));
      } else {
        console.log("details is NULL");
      }
    } else {
      console.log("No library vulnerability with remediation_notes found");
    }

    // Query 3: Count how many vulnerabilities have each key in details
    console.log("\n### COUNT OF VULNERABILITIES BY DETAILS FIELDS ###\n");
    const countQuery = `
      SELECT
        COUNT(*) as total_vulnerabilities,
        COUNT(*) FILTER (WHERE details IS NOT NULL) as has_details,
        COUNT(*) FILTER (WHERE details->>'remediation_notes' IS NOT NULL AND details->>'remediation_notes' != '') as has_remediation_notes,
        COUNT(*) FILTER (WHERE details->>'solution' IS NOT NULL AND details->>'solution' != '') as has_solution,
        COUNT(*) FILTER (WHERE details->>'fix' IS NOT NULL AND details->>'fix' != '') as has_fix,
        COUNT(*) FILTER (WHERE details->>'vulnerable_asset_summary' IS NOT NULL AND details->>'vulnerable_asset_summary' != '') as has_vulnerable_asset_summary,
        COUNT(*) FILTER (WHERE details->>'consequence' IS NOT NULL AND details->>'consequence' != '') as has_consequence,
        COUNT(*) FILTER (WHERE details->>'diagnosis' IS NOT NULL AND details->>'diagnosis' != '') as has_diagnosis,
        COUNT(*) FILTER (WHERE LOWER(server_type) LIKE '%windows%') as windows_vulns,
        COUNT(*) FILTER (WHERE LOWER(vulnerability_type) LIKE '%library%') as library_vulns
      FROM vulnerability_findings
      WHERE deleted_at IS NULL
        AND status IN ('Active', 'New', 'Re-Opened')
    `;
    const countResult = await client.query(countQuery);
    const counts = countResult.rows[0];
    console.log(`Total Active Vulnerabilities: ${counts.total_vulnerabilities}`);
    console.log(`Has details JSONB: ${counts.has_details}`);
    console.log(`Has remediation_notes: ${counts.has_remediation_notes}`);
    console.log(`Has solution: ${counts.has_solution}`);
    console.log(`Has fix: ${counts.has_fix}`);
    console.log(`Has vulnerable_asset_summary: ${counts.has_vulnerable_asset_summary}`);
    console.log(`Has consequence: ${counts.has_consequence}`);
    console.log(`Has diagnosis: ${counts.has_diagnosis}`);
    console.log(`\nWindows vulnerabilities: ${counts.windows_vulns}`);
    console.log(`Library vulnerabilities: ${counts.library_vulns}`);

    // Query 4: Get all unique keys in details JSONB across all vulnerabilities
    console.log("\n### ALL UNIQUE KEYS IN DETAILS JSONB ###\n");
    const keysQuery = `
      SELECT DISTINCT jsonb_object_keys(details) as key
      FROM vulnerability_findings
      WHERE details IS NOT NULL
        AND deleted_at IS NULL
      ORDER BY key
    `;
    const keysResult = await client.query(keysQuery);
    console.log("All keys found in details column:");
    keysResult.rows.forEach(row => console.log(`  - ${row.key}`));

    // Query 5: Check Windows QIDs specifically for any remediation-related fields
    console.log("\n### WINDOWS QID DETAILS SAMPLE (top 5 different QIDs) ###\n");
    const windowsSampleQuery = `
      SELECT DISTINCT ON (vulnerability_code)
        vulnerability_code,
        summary,
        details
      FROM vulnerability_findings
      WHERE LOWER(server_type) LIKE '%windows%'
        AND deleted_at IS NULL
        AND vulnerability_code IS NOT NULL
      ORDER BY vulnerability_code
      LIMIT 5
    `;
    const windowsSampleResult = await client.query(windowsSampleQuery);
    for (const row of windowsSampleResult.rows) {
      console.log(`\n--- QID: ${row.vulnerability_code} ---`);
      console.log(`Summary: ${row.summary?.substring(0, 80)}...`);
      if (row.details) {
        console.log(`Keys: ${Object.keys(row.details).join(', ')}`);
        // Check for any field that might contain remediation info
        for (const [key, value] of Object.entries(row.details)) {
          if (typeof value === 'string' && value.length > 0 && value.length < 500) {
            console.log(`  ${key}: ${(value as string).substring(0, 100)}...`);
          }
        }
      } else {
        console.log("details: NULL");
      }
    }

  } finally {
    client.release();
    await pool.end();
  }
}

debugDetailsJsonb().catch(console.error);
