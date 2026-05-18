/**
 * Diagnostic script to check what data is actually available for LLM insights
 * Run with: npx ts-node src/scripts/diagnose-insights-data.ts
 */

import { Pool } from "pg";
import * as dotenv from "dotenv";

dotenv.config();

async function diagnoseInsightsData() {
  // ✅ FIX: Create pool inside function to ensure cleanup on early errors
  const pool = new Pool({
    host: process.env.DB_HOST,
    port: parseInt(process.env.DB_PORT || "5432"),
    database: process.env.DB_NAME,
    user: process.env.DATA_DB_USER || process.env.DB_USER,
    password: process.env.DATA_DB_PASSWORD || process.env.DB_PASSWORD,
    ssl: process.env.DB_SSL === "false" ? false : { rejectUnauthorized: false },
  });

  try {
    const client = await pool.connect();

    try {
    console.log("=".repeat(80));
    console.log("DIAGNOSTIC: Checking actual data available for LLM insights");
    console.log("=".repeat(80));

    // 1. Check total open vulnerabilities
    const totalResult = await client.query(`
      SELECT COUNT(*) as total
      FROM vulnerability_findings
      WHERE deleted_at IS NULL
        AND status IN ('Active', 'New', 'Re-Opened')
    `);
    console.log(`\n1. TOTAL OPEN VULNERABILITIES: ${totalResult.rows[0].total}`);

    // 2. Check each JSONB field used in extended insights
    console.log("\n2. JSONB FIELDS CHECK (for extended insights):");
    console.log("-".repeat(60));

    const jsonbFieldsQuery = `
      SELECT
        COUNT(*) FILTER (WHERE details->>'is_zero_day' IS NOT NULL) as has_is_zero_day,
        COUNT(*) FILTER (WHERE details->>'is_zero_day' = 'true') as is_zero_day_true,

        COUNT(*) FILTER (WHERE details->>'is_os_supported' IS NOT NULL) as has_is_os_supported,
        COUNT(*) FILTER (WHERE details->>'is_os_supported' = 'false') as is_os_supported_false,

        COUNT(*) FILTER (WHERE details->>'is_model_supported' IS NOT NULL) as has_is_model_supported,
        COUNT(*) FILTER (WHERE details->>'is_model_supported' = 'false') as is_model_supported_false,

        COUNT(*) FILTER (WHERE details->>'is_reopened' IS NOT NULL) as has_is_reopened,
        COUNT(*) FILTER (WHERE details->>'is_reopened' = 'true') as is_reopened_true,

        COUNT(*) FILTER (WHERE details->>'type' IS NOT NULL) as has_type,
        COUNT(*) FILTER (WHERE details->>'type' = 'Confirmed') as type_confirmed,
        COUNT(*) FILTER (WHERE details->>'type' = 'Potential') as type_potential,

        COUNT(*) FILTER (WHERE details->>'hosted_at' IS NOT NULL) as has_hosted_at,
        COUNT(*) FILTER (WHERE LOWER(details->>'hosted_at') = 'aws') as hosted_aws,
        COUNT(*) FILTER (WHERE LOWER(details->>'hosted_at') IN ('onprem', 'on-prem')) as hosted_onprem,

        COUNT(*) FILTER (WHERE details->>'aws_account_name' IS NOT NULL AND details->>'aws_account_name' != '') as has_aws_account,

        COUNT(*) FILTER (WHERE details->>'tracking_method' IS NOT NULL) as has_tracking_method,
        COUNT(*) FILTER (WHERE details->>'tracking_method' = 'AGENT') as tracking_agent,
        COUNT(*) FILTER (WHERE details->>'tracking_method' = 'IP') as tracking_ip,

        COUNT(*) FILTER (WHERE details->>'is_exempt_from_patch' IS NOT NULL) as has_exempt_from_patch,
        COUNT(*) FILTER (WHERE details->>'is_exempt_from_patch' = 'true') as exempt_from_patch_true,

        COUNT(*) FILTER (WHERE details->>'is_ignored' IS NOT NULL) as has_is_ignored,
        COUNT(*) FILTER (WHERE details->>'is_ignored' = 'true') as is_ignored_true,

        COUNT(*) FILTER (WHERE details->>'is_disabled' IS NOT NULL) as has_is_disabled,
        COUNT(*) FILTER (WHERE details->>'is_disabled' = 'true') as is_disabled_true
      FROM vulnerability_findings
      WHERE deleted_at IS NULL
        AND status IN ('Active', 'New', 'Re-Opened')
    `;

    const jsonbResult = await client.query(jsonbFieldsQuery);
    const row = jsonbResult.rows[0];

    console.log(`
Field                      | Has Data? | Count/Value
---------------------------|-----------|-------------
is_zero_day               | ${row.has_is_zero_day > 0 ? 'YES' : 'NO'} (${row.has_is_zero_day}) | TRUE: ${row.is_zero_day_true}
is_os_supported           | ${row.has_is_os_supported > 0 ? 'YES' : 'NO'} (${row.has_is_os_supported}) | FALSE: ${row.is_os_supported_false}
is_model_supported        | ${row.has_is_model_supported > 0 ? 'YES' : 'NO'} (${row.has_is_model_supported}) | FALSE: ${row.is_model_supported_false}
is_reopened               | ${row.has_is_reopened > 0 ? 'YES' : 'NO'} (${row.has_is_reopened}) | TRUE: ${row.is_reopened_true}
type (Confirmed/Potential)| ${row.has_type > 0 ? 'YES' : 'NO'} (${row.has_type}) | Confirmed: ${row.type_confirmed}, Potential: ${row.type_potential}
hosted_at                 | ${row.has_hosted_at > 0 ? 'YES' : 'NO'} (${row.has_hosted_at}) | AWS: ${row.hosted_aws}, OnPrem: ${row.hosted_onprem}
aws_account_name          | ${row.has_aws_account > 0 ? 'YES' : 'NO'} (${row.has_aws_account}) | -
tracking_method           | ${row.has_tracking_method > 0 ? 'YES' : 'NO'} (${row.has_tracking_method}) | AGENT: ${row.tracking_agent}, IP: ${row.tracking_ip}
is_exempt_from_patch      | ${row.has_exempt_from_patch > 0 ? 'YES' : 'NO'} (${row.has_exempt_from_patch}) | TRUE: ${row.exempt_from_patch_true}
is_ignored                | ${row.has_is_ignored > 0 ? 'YES' : 'NO'} (${row.has_is_ignored}) | TRUE: ${row.is_ignored_true}
is_disabled               | ${row.has_is_disabled > 0 ? 'YES' : 'NO'} (${row.has_is_disabled}) | TRUE: ${row.is_disabled_true}
`);

    // 3. Check what JSONB keys actually exist (sample)
    console.log("\n3. SAMPLE OF ACTUAL JSONB KEYS IN details COLUMN:");
    console.log("-".repeat(60));

    const keysQuery = `
      SELECT DISTINCT jsonb_object_keys(details) as key
      FROM vulnerability_findings
      WHERE deleted_at IS NULL
        AND details IS NOT NULL
      LIMIT 50
    `;
    const keysResult = await client.query(keysQuery);
    console.log("Keys found:", keysResult.rows.map(r => r.key).join(", "));

    // 4. Check remediation velocity data
    console.log("\n4. REMEDIATION VELOCITY DATA:");
    console.log("-".repeat(60));

    const remediationQuery = `
      SELECT
        COUNT(*) as fixed_count,
        AVG(EXTRACT(day FROM updated_at - first_found_at)) as avg_days_to_fix
      FROM vulnerability_findings
      WHERE deleted_at IS NULL
        AND status = 'Fixed'
        AND updated_at >= NOW() - INTERVAL '6 months'
    `;
    const remResult = await client.query(remediationQuery);
    console.log(`Fixed in last 6 months: ${remResult.rows[0].fixed_count}`);
    console.log(`Average days to fix: ${Math.round(remResult.rows[0].avg_days_to_fix || 0)}`);

    // 5. Check business impact data (applications)
    console.log("\n5. BUSINESS IMPACT DATA:");
    console.log("-".repeat(60));

    const bizImpactQuery = `
      SELECT
        COUNT(DISTINCT app.name) as apps_with_vulns,
        COUNT(DISTINCT app.name) FILTER (WHERE app.business_criticality = '1 - Critical') as tier1_apps,
        COUNT(DISTINCT app.name) FILTER (WHERE app.business_criticality = '2 - High') as tier2_apps
      FROM vulnerability_findings v
      JOIN assets a ON LOWER(v.configuration_item) = LOWER(a.name)
      JOIN applications app ON LOWER(a.application_name) = LOWER(app.name)
      WHERE v.deleted_at IS NULL
        AND v.status IN ('Active', 'New', 'Re-Opened')
        AND v.install_status NOT IN ('Retired', 'Disposed')
        AND a.deleted_at IS NULL
        AND app.deleted_at IS NULL
    `;
    const bizResult = await client.query(bizImpactQuery);
    console.log(`Total apps with vulnerabilities: ${bizResult.rows[0].apps_with_vulns}`);
    console.log(`Tier-1 (Critical) apps: ${bizResult.rows[0].tier1_apps}`);
    console.log(`Tier-2 (High) apps: ${bizResult.rows[0].tier2_apps}`);

    // 6. Check CVE data
    console.log("\n6. CVE DATA:");
    console.log("-".repeat(60));

    const cveQuery = `
      SELECT
        COUNT(DISTINCT vulnerability_code) FILTER (WHERE vulnerability_code LIKE 'CVE-%') as unique_cves,
        COUNT(*) FILTER (WHERE vulnerability_code LIKE 'CVE-%') as total_cve_vulns
      FROM vulnerability_findings
      WHERE deleted_at IS NULL
        AND status IN ('Active', 'New', 'Re-Opened')
    `;
    const cveResult = await client.query(cveQuery);
    console.log(`Unique CVEs: ${cveResult.rows[0].unique_cves}`);
    console.log(`Total CVE-related vulnerabilities: ${cveResult.rows[0].total_cve_vulns}`);

    console.log("\n" + "=".repeat(80));
    console.log("DIAGNOSIS COMPLETE");
    console.log("=".repeat(80));

    console.log(`
CONCLUSION:
- If most JSONB fields show 0 or "NO" for Has Data, the LLM is working with empty data
- The LLM might be HALLUCINATING percentages and statistics
- To fix: Either populate the JSONB fields in your data pipeline, or modify the
  queries to use fields that actually have data
`);

    } finally {
      client.release();
    }
  } finally {
    // ✅ FIX: ALWAYS close pool, even if error before pool.connect()
    await pool.end();
  }
}

diagnoseInsightsData().catch((err) => {
  console.error("❌ Error:", err.message);
  process.exit(1);
});
