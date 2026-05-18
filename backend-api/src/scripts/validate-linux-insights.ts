/**
 * Validation Script: Verify Linux Server Insights Data
 *
 * Run with: bun run src/scripts/validate-linux-insights.ts
 *
 * This script runs the exact same queries used to generate insights
 * and displays the raw data so you can compare against LLM output.
 */

import { Pool } from 'pg';
import 'dotenv/config';

const pool = new Pool({
  host: process.env.DATA_DB_HOST || '',
  port: parseInt(process.env.DATA_DB_PORT || '5432'),
  database: process.env.DATA_DB_NAME || 'data-ingestion',
  user: process.env.DATA_DB_USER,
  password: process.env.DATA_DB_PASSWORD,
});

async function validateLinuxInsights() {
  const client = await pool.connect();

  console.log("\n" + "=".repeat(80));
  console.log("LINUX SERVER INSIGHTS VALIDATION");
  console.log("=".repeat(80));

  try {
    // =========================================================================
    // 1. VALIDATE: Top OS Assets (Risk Score)
    // =========================================================================
    console.log("\n\n>>> 1. TOP OS VULNERABILITY ASSETS (sorted by Risk Score)");
    console.log("-".repeat(60));

    const osAssetsQuery = `
      WITH total_os AS (
        SELECT COUNT(*) as total FROM vulnerability_findings vf
        WHERE vf.deleted_at IS NULL AND vf.status IN ('Active', 'New', 'Re-Opened') AND vf.install_status NOT IN ('Retired', 'Disposed')
          AND LOWER(vf.server_type) LIKE '%linux%' AND (vf.vulnerability_type = 'OS' OR vf.vulnerability_type = 'PACKAGE OS')
      ),
      vuln_scores AS (
        SELECT
          vf.id as vuln_id,
          COALESCE(ast.name, vf.configuration_item) as server_name,
          COALESCE(NULLIF(ast.hosted_at, ''), NULLIF(a.data_hosting_location, ''), 'On-Prem') as hosting_location,
          CASE WHEN vf.created_at < NOW() - INTERVAL '90 days' THEN 3 WHEN vf.created_at < NOW() - INTERVAL '60 days' THEN 2 ELSE 1 END as age_score,
          CASE WHEN vf.severity = '5 - Critical' THEN 4 WHEN vf.severity = '4 - High' THEN 3 WHEN vf.severity = '3 - Medium' THEN 2 ELSE 1 END as severity_score,
          CASE WHEN a.data_classification = 'Highly Confidential' THEN 4 WHEN a.data_classification = 'Confidential/Internal' THEN 3 WHEN a.data_classification = 'Public' THEN 2 ELSE 1 END as data_class_score
        FROM vulnerability_findings vf
        LEFT JOIN assets ast ON LOWER(vf.configuration_item) = LOWER(ast.name)
        LEFT JOIN applications a ON ast.application_name IS NOT NULL AND LOWER(ast.application_name) = LOWER(a.name)
        WHERE vf.deleted_at IS NULL AND vf.status IN ('Active', 'New', 'Re-Opened') AND vf.install_status NOT IN ('Retired', 'Disposed')
          AND LOWER(vf.server_type) LIKE '%linux%' AND (vf.vulnerability_type = 'OS' OR vf.vulnerability_type = 'PACKAGE OS')
      ),
      deduped AS (SELECT DISTINCT ON (vuln_id) * FROM vuln_scores)
      SELECT server_name, hosting_location, 'OS' as vuln_category, COUNT(*) as vuln_count,
        COUNT(*) FILTER (WHERE severity_score = 4) as critical_count, COUNT(*) FILTER (WHERE severity_score = 3) as high_count,
        SUM(age_score * 0.3 + severity_score * 0.5 + data_class_score * 0.2) as total_risk_score,
        ROUND(AVG(age_score * 0.3 + severity_score * 0.5 + data_class_score * 0.2)::numeric, 2) as avg_risk_score,
        (SELECT total FROM total_os) as total_category_vulns
      FROM deduped GROUP BY server_name, hosting_location ORDER BY total_risk_score DESC LIMIT 3
    `;

    const osAssets = await client.query(osAssetsQuery);
    console.log("\nLLM should mention these OS assets:");
    osAssets.rows.forEach((row, i) => {
      console.log(`  ${i+1}. ${row.server_name} at ${row.hosting_location}`);
      console.log(`     Risk Score: ${parseFloat(row.total_risk_score).toFixed(1)}`);
      console.log(`     Critical: ${row.critical_count}, High: ${row.high_count}, Total: ${row.vuln_count}`);
    });

    // =========================================================================
    // 2. VALIDATE: Top Non-OS Assets (Risk Score)
    // =========================================================================
    console.log("\n\n>>> 2. TOP NON-OS VULNERABILITY ASSETS (sorted by Risk Score)");
    console.log("-".repeat(60));

    const nonOsAssetsQuery = `
      WITH total_non_os AS (
        SELECT COUNT(*) as total FROM vulnerability_findings vf
        WHERE vf.deleted_at IS NULL AND vf.status IN ('Active', 'New', 'Re-Opened') AND vf.install_status NOT IN ('Retired', 'Disposed')
          AND LOWER(vf.server_type) LIKE '%linux%' AND (vf.vulnerability_type IN ('LIBRARY', 'FILE_PATH') OR vf.vulnerability_type IS NULL OR vf.vulnerability_type NOT IN ('OS', 'PACKAGE OS'))
      ),
      vuln_scores AS (
        SELECT
          vf.id as vuln_id,
          COALESCE(ast.name, vf.configuration_item) as server_name,
          COALESCE(NULLIF(ast.hosted_at, ''), NULLIF(a.data_hosting_location, ''), 'On-Prem') as hosting_location,
          CASE WHEN vf.created_at < NOW() - INTERVAL '90 days' THEN 3 WHEN vf.created_at < NOW() - INTERVAL '60 days' THEN 2 ELSE 1 END as age_score,
          CASE WHEN vf.severity = '5 - Critical' THEN 4 WHEN vf.severity = '4 - High' THEN 3 WHEN vf.severity = '3 - Medium' THEN 2 ELSE 1 END as severity_score,
          CASE WHEN a.data_classification = 'Highly Confidential' THEN 4 WHEN a.data_classification = 'Confidential/Internal' THEN 3 WHEN a.data_classification = 'Public' THEN 2 ELSE 1 END as data_class_score
        FROM vulnerability_findings vf
        LEFT JOIN assets ast ON LOWER(vf.configuration_item) = LOWER(ast.name)
        LEFT JOIN applications a ON ast.application_name IS NOT NULL AND LOWER(ast.application_name) = LOWER(a.name)
        WHERE vf.deleted_at IS NULL AND vf.status IN ('Active', 'New', 'Re-Opened') AND vf.install_status NOT IN ('Retired', 'Disposed')
          AND LOWER(vf.server_type) LIKE '%linux%' AND (vf.vulnerability_type IN ('LIBRARY', 'FILE_PATH') OR vf.vulnerability_type IS NULL OR vf.vulnerability_type NOT IN ('OS', 'PACKAGE OS'))
      ),
      deduped AS (SELECT DISTINCT ON (vuln_id) * FROM vuln_scores)
      SELECT server_name, hosting_location, 'Non-OS' as vuln_category, COUNT(*) as vuln_count,
        COUNT(*) FILTER (WHERE severity_score = 4) as critical_count, COUNT(*) FILTER (WHERE severity_score = 3) as high_count,
        SUM(age_score * 0.3 + severity_score * 0.5 + data_class_score * 0.2) as total_risk_score,
        ROUND(AVG(age_score * 0.3 + severity_score * 0.5 + data_class_score * 0.2)::numeric, 2) as avg_risk_score,
        (SELECT total FROM total_non_os) as total_category_vulns
      FROM deduped GROUP BY server_name, hosting_location ORDER BY total_risk_score DESC LIMIT 3
    `;

    const nonOsAssets = await client.query(nonOsAssetsQuery);
    console.log("\nLLM should mention these Non-OS assets:");
    nonOsAssets.rows.forEach((row, i) => {
      console.log(`  ${i+1}. ${row.server_name} at ${row.hosting_location}`);
      console.log(`     Risk Score: ${parseFloat(row.total_risk_score).toFixed(1)}`);
      console.log(`     Critical: ${row.critical_count}, High: ${row.high_count}, Total: ${row.vuln_count}`);
    });

    // =========================================================================
    // 3. VALIDATE: Zero-Day Vulnerabilities
    // =========================================================================
    console.log("\n\n>>> 3. ZERO-DAY VULNERABILITIES");
    console.log("-".repeat(60));

    const zeroDayQuery = `
      SELECT
        COALESCE(NULLIF(vf.details->>'cve_id', ''), 'QID-' || vf.vulnerability_code || ': ' || LEFT(vf.summary, 50)) as cve_id,
        vf.summary as cve_title,
        COUNT(*) as instance_count,
        MAX(vf.details->>'remediation_notes') as remediation_notes
      FROM vulnerability_findings vf
      LEFT JOIN assets ast ON LOWER(vf.configuration_item) = LOWER(ast.name)
      WHERE vf.deleted_at IS NULL
        AND vf.status IN ('Active', 'New', 'Re-Opened')
        AND vf.install_status NOT IN ('Retired', 'Disposed')
        AND LOWER(vf.server_type) LIKE '%linux%'
        AND vf.details->>'is_zero_day' = 'true'
      GROUP BY vf.details->>'cve_id', vf.vulnerability_code, vf.summary
      ORDER BY instance_count DESC
      LIMIT 5
    `;

    const zeroDays = await client.query(zeroDayQuery);
    if (zeroDays.rows.length === 0) {
      console.log("\n  No zero-day vulnerabilities found (LLM should NOT mention zero-days)");
    } else {
      console.log("\nLLM should mention these zero-days FIRST:");
      zeroDays.rows.forEach((row, i) => {
        console.log(`  ${i+1}. ${row.cve_id}: ${row.instance_count} instances`);
        console.log(`     Remediation: ${row.remediation_notes || 'Apply vendor patch immediately'}`);
      });
    }

    // =========================================================================
    // 4. VALIDATE: Backlog Velocity
    // =========================================================================
    console.log("\n\n>>> 4. BACKLOG VELOCITY");
    console.log("-".repeat(60));

    const backlogQuery = `
      WITH current_backlog AS (
        SELECT
          CASE WHEN vf.vulnerability_type IN ('OS', 'PACKAGE OS') THEN 'OS'
               ELSE 'Non-OS' END as category,
          COALESCE(NULLIF(ast.hosted_at, ''), 'On-Prem') as hosting_location,
          COUNT(DISTINCT vf.id) as backlog_count,
          COUNT(DISTINCT vf.id) FILTER (WHERE vf.severity = '5 - Critical') as critical_count,
          COUNT(DISTINCT vf.id) FILTER (WHERE vf.created_at < NOW() - INTERVAL '90 days') as over_90_days
        FROM vulnerability_findings vf
        LEFT JOIN assets ast ON LOWER(vf.configuration_item) = LOWER(ast.name)
        WHERE vf.deleted_at IS NULL AND vf.status IN ('Active', 'New', 'Re-Opened') AND vf.install_status NOT IN ('Retired', 'Disposed') AND LOWER(vf.server_type) LIKE '%linux%'
        GROUP BY 1, 2 HAVING COUNT(DISTINCT vf.id) > 50
      ),
      fixed_6mo AS (
        SELECT
          CASE WHEN vf.vulnerability_type IN ('OS', 'PACKAGE OS') THEN 'OS'
               ELSE 'Non-OS' END as category,
          COALESCE(NULLIF(ast.hosted_at, ''), 'On-Prem') as hosting_location, COUNT(DISTINCT vf.id) as fixed_count
        FROM vulnerability_findings vf
        LEFT JOIN assets ast ON LOWER(vf.configuration_item) = LOWER(ast.name)
        WHERE vf.deleted_at IS NULL AND vf.status IN ('Fixed', 'Closed') AND vf.updated_at >= NOW() - INTERVAL '6 months' AND vf.install_status NOT IN ('Retired', 'Disposed') AND LOWER(vf.server_type) LIKE '%linux%'
        GROUP BY 1, 2
      ),
      new_vulns_6mo AS (
        SELECT
          CASE WHEN vf.vulnerability_type IN ('OS', 'PACKAGE OS') THEN 'OS'
               ELSE 'Non-OS' END as category,
          COALESCE(NULLIF(ast.hosted_at, ''), 'On-Prem') as hosting_location, COUNT(DISTINCT vf.id) as new_count
        FROM vulnerability_findings vf
        LEFT JOIN assets ast ON LOWER(vf.configuration_item) = LOWER(ast.name)
        WHERE vf.deleted_at IS NULL AND vf.created_at >= NOW() - INTERVAL '6 months' AND vf.install_status NOT IN ('Retired', 'Disposed') AND LOWER(vf.server_type) LIKE '%linux%'
        GROUP BY 1, 2
      )
      SELECT cb.category, cb.hosting_location, cb.backlog_count, cb.critical_count, cb.over_90_days,
        COALESCE(f.fixed_count, 0) as fixed_last_6_months, ROUND(COALESCE(f.fixed_count, 0)::numeric / 6, 1) as avg_fixed_per_month,
        ROUND(COALESCE(f.fixed_count, 0)::numeric / 26, 1) as avg_fixed_per_week,
        COALESCE(n.new_count, 0) as new_last_6_months, ROUND(COALESCE(n.new_count, 0)::numeric / 6, 1) as avg_new_per_month,
        ROUND((COALESCE(f.fixed_count, 0) - COALESCE(n.new_count, 0))::numeric / 6, 1) as net_reduction_per_month,
        CASE WHEN (COALESCE(f.fixed_count, 0) - COALESCE(n.new_count, 0)) > 0 THEN ROUND(cb.backlog_count::numeric / ((COALESCE(f.fixed_count, 0) - COALESCE(n.new_count, 0))::numeric / 6), 1) ELSE 9999 END as months_to_clear
      FROM current_backlog cb
      LEFT JOIN fixed_6mo f ON cb.category = f.category AND cb.hosting_location = f.hosting_location
      LEFT JOIN new_vulns_6mo n ON cb.category = n.category AND cb.hosting_location = n.hosting_location
      ORDER BY backlog_count DESC LIMIT 5
    `;

    const backlog = await client.query(backlogQuery);
    console.log("\nLLM should mention these backlog stats:");
    backlog.rows.forEach((row, i) => {
      const pct90 = row.backlog_count > 0 ? Math.round((row.over_90_days / row.backlog_count) * 100) : 0;
      const status = row.net_reduction_per_month > 0 ? 'SHRINKING' : row.net_reduction_per_month < 0 ? 'GROWING' : 'STAGNANT';
      console.log(`  ${i+1}. ${row.category} at ${row.hosting_location}: ${status}`);
      console.log(`     Backlog: ${row.backlog_count} open (${row.critical_count} critical)`);
      console.log(`     Over 90 days: ${pct90}%`);
      console.log(`     Fix rate: ${row.avg_fixed_per_week}/week, New: ${row.avg_new_per_month}/month`);
      console.log(`     Time to clear: ${row.months_to_clear >= 9999 ? 'Never at current rate' : row.months_to_clear + ' months'}`);
    });

    // =========================================================================
    // 5. VALIDATE: Applications at Risk
    // =========================================================================
    console.log("\n\n>>> 5. APPLICATIONS AT RISK");
    console.log("-".repeat(60));

    const appVulnQuery = `
      WITH app_vulns AS (
        SELECT a.name as app_name, COALESCE(ast.owner, a.asset_owner, 'Unassigned') as team, a.data_classification,
          COUNT(*) FILTER (WHERE vf.status IN ('Active', 'New', 'Re-Opened')) as open_vulns,
          COUNT(*) FILTER (WHERE vf.status IN ('Active', 'New', 'Re-Opened') AND vf.severity = '5 - Critical') as critical_count,
          COUNT(*) FILTER (WHERE vf.status IN ('Active', 'New', 'Re-Opened') AND vf.severity = '4 - High') as high_count,
          COUNT(*) FILTER (WHERE vf.status IN ('Fixed', 'Closed') AND vf.updated_at >= NOW() - INTERVAL '6 months') as fixed_last_6_months
        FROM vulnerability_findings vf
        LEFT JOIN assets ast ON LOWER(vf.configuration_item) = LOWER(ast.name)
        LEFT JOIN applications a ON ast.application_name IS NOT NULL AND LOWER(ast.application_name) = LOWER(a.name)
        WHERE vf.deleted_at IS NULL AND vf.install_status NOT IN ('Retired', 'Disposed') AND LOWER(vf.server_type) LIKE '%linux%' AND a.name IS NOT NULL
        GROUP BY a.name, COALESCE(ast.owner, a.asset_owner, 'Unassigned'), a.data_classification
        HAVING COUNT(*) FILTER (WHERE vf.status IN ('Active', 'New', 'Re-Opened')) > 30
      )
      SELECT app_name, team, data_classification, open_vulns, critical_count, high_count, fixed_last_6_months,
        CASE WHEN fixed_last_6_months > 0 THEN ROUND(open_vulns::numeric / fixed_last_6_months, 2) ELSE 9999 END as vuln_to_fix_ratio
      FROM app_vulns ORDER BY vuln_to_fix_ratio DESC, open_vulns DESC LIMIT 5
    `;

    const appVulns = await client.query(appVulnQuery);
    console.log("\nLLM should mention these applications:");
    appVulns.rows.forEach((row, i) => {
      const ratio = row.vuln_to_fix_ratio >= 9999 ? 'No fixes in 6 months' : `${row.vuln_to_fix_ratio}:1 ratio`;
      const dataRisk = row.data_classification?.includes('Conf') ? ' [CONFIDENTIAL DATA]' : '';
      console.log(`  ${i+1}. ${row.app_name} (${row.team})`);
      console.log(`     Open: ${row.open_vulns} (${row.critical_count} critical, ${row.high_count} high)`);
      console.log(`     Fixed last 6mo: ${row.fixed_last_6_months}, ${ratio}${dataRisk}`);
    });

    // =========================================================================
    // SUMMARY
    // =========================================================================
    console.log("\n\n" + "=".repeat(80));
    console.log("VALIDATION COMPLETE");
    console.log("=".repeat(80));
    console.log("\nCompare the above data with the LLM-generated insights.");
    console.log("The LLM should use these EXACT numbers and server names.");
    console.log("If there are discrepancies, the LLM may have hallucinated.\n");

  } catch (error: any) {
    console.error("Error:", error.message);
  } finally {
    client.release();
    await pool.end();
  }
}

validateLinuxInsights();
