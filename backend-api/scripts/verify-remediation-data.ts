/**
 * Verification script for Remediation Progress Data
 *
 * Run with: npx ts-node scripts/verify-remediation-data.ts
 *
 * This script checks the data discrepancy between "last month" and "current" counts
 * specifically for Linux/OS/AWS where we see 27,250 → 411 (-98.5%)
 */

import { Pool } from 'pg';
import * as dotenv from 'dotenv';

dotenv.config();

const pool = new Pool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT) || 5432,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  ssl: process.env.DB_SSL === 'false' ? false : { rejectUnauthorized: false },
});

async function verifyData() {
  const client = await pool.connect();

  try {
    console.log('\n========================================');
    console.log('REMEDIATION DATA VERIFICATION');
    console.log('========================================\n');

    // Query 1: Current count for Linux/OS/AWS
    console.log('1. CURRENT COUNT (Linux/OS/AWS - Active vulnerabilities today):');
    const currentQuery = `
      SELECT COUNT(*) as count
      FROM vulnerability_findings
      WHERE deleted_at IS NULL
        AND status IN ('Active', 'New', 'Re-Opened')
        AND LOWER(server_type) LIKE '%linux%'
        AND (LOWER(vulnerability_type) LIKE '%os%' AND LOWER(vulnerability_type) NOT LIKE '%non%os%')
        AND LOWER(COALESCE(details->>'hosted_at', '')) LIKE '%aws%'
    `;
    const currentResult = await client.query(currentQuery);
    console.log(`   Current active: ${currentResult.rows[0].count}\n`);

    // Query 2: "Last month" count using the CURRENT query logic
    console.log('2. LAST MONTH COUNT (using current query logic):');
    const lastMonthQuery = `
      SELECT COUNT(*) as count
      FROM vulnerability_findings
      WHERE deleted_at IS NULL
        AND (status IN ('Active', 'New', 'Re-Opened') OR (status = 'Fixed' AND updated_at >= CURRENT_DATE - INTERVAL '30 days'))
        AND created_at < CURRENT_DATE - INTERVAL '30 days'
        AND LOWER(server_type) LIKE '%linux%'
        AND (LOWER(vulnerability_type) LIKE '%os%' AND LOWER(vulnerability_type) NOT LIKE '%non%os%')
        AND LOWER(COALESCE(details->>'hosted_at', '')) LIKE '%aws%'
    `;
    const lastMonthResult = await client.query(lastMonthQuery);
    console.log(`   Last month (current logic): ${lastMonthResult.rows[0].count}\n`);

    // Query 3: Check status distribution
    console.log('3. STATUS DISTRIBUTION for Linux/OS/AWS:');
    const statusQuery = `
      SELECT status, COUNT(*) as count
      FROM vulnerability_findings
      WHERE deleted_at IS NULL
        AND LOWER(server_type) LIKE '%linux%'
        AND (LOWER(vulnerability_type) LIKE '%os%' AND LOWER(vulnerability_type) NOT LIKE '%non%os%')
        AND LOWER(COALESCE(details->>'hosted_at', '')) LIKE '%aws%'
      GROUP BY status
      ORDER BY count DESC
    `;
    const statusResult = await client.query(statusQuery);
    console.log('   Status | Count');
    console.log('   -------|------');
    for (const row of statusResult.rows) {
      console.log(`   ${row.status.padEnd(15)} | ${row.count}`);
    }
    console.log('');

    // Query 4: Check recent status changes (Fixed in last 30 days)
    console.log('4. RECENTLY FIXED (Linux/OS/AWS - Fixed in last 30 days):');
    const recentlyFixedQuery = `
      SELECT COUNT(*) as count
      FROM vulnerability_findings
      WHERE deleted_at IS NULL
        AND status = 'Fixed'
        AND updated_at >= CURRENT_DATE - INTERVAL '30 days'
        AND LOWER(server_type) LIKE '%linux%'
        AND (LOWER(vulnerability_type) LIKE '%os%' AND LOWER(vulnerability_type) NOT LIKE '%non%os%')
        AND LOWER(COALESCE(details->>'hosted_at', '')) LIKE '%aws%'
    `;
    const recentlyFixedResult = await client.query(recentlyFixedQuery);
    console.log(`   Recently fixed: ${recentlyFixedResult.rows[0].count}\n`);

    // Query 5: Check if there's deleted data
    console.log('5. DELETED RECORDS (Linux/OS/AWS - soft deleted):');
    const deletedQuery = `
      SELECT COUNT(*) as count
      FROM vulnerability_findings
      WHERE deleted_at IS NOT NULL
        AND LOWER(server_type) LIKE '%linux%'
        AND (LOWER(vulnerability_type) LIKE '%os%' AND LOWER(vulnerability_type) NOT LIKE '%non%os%')
        AND LOWER(COALESCE(details->>'hosted_at', '')) LIKE '%aws%'
    `;
    const deletedResult = await client.query(deletedQuery);
    console.log(`   Soft deleted: ${deletedResult.rows[0].count}\n`);

    // Query 6: Check total ever created
    console.log('6. TOTAL RECORDS EVER (Linux/OS/AWS - including deleted):');
    const totalEverQuery = `
      SELECT COUNT(*) as count
      FROM vulnerability_findings
      WHERE LOWER(server_type) LIKE '%linux%'
        AND (LOWER(vulnerability_type) LIKE '%os%' AND LOWER(vulnerability_type) NOT LIKE '%non%os%')
        AND LOWER(COALESCE(details->>'hosted_at', '')) LIKE '%aws%'
    `;
    const totalEverResult = await client.query(totalEverQuery);
    console.log(`   Total ever: ${totalEverResult.rows[0].count}\n`);

    // Query 7: Check creation dates distribution
    console.log('7. CREATION DATE DISTRIBUTION (Linux/OS/AWS):');
    const creationDistQuery = `
      SELECT
        CASE
          WHEN created_at >= CURRENT_DATE - INTERVAL '30 days' THEN 'Last 30 days'
          WHEN created_at >= CURRENT_DATE - INTERVAL '60 days' THEN '30-60 days ago'
          WHEN created_at >= CURRENT_DATE - INTERVAL '90 days' THEN '60-90 days ago'
          ELSE 'Older than 90 days'
        END as period,
        COUNT(*) as count
      FROM vulnerability_findings
      WHERE deleted_at IS NULL
        AND LOWER(server_type) LIKE '%linux%'
        AND (LOWER(vulnerability_type) LIKE '%os%' AND LOWER(vulnerability_type) NOT LIKE '%non%os%')
        AND LOWER(COALESCE(details->>'hosted_at', '')) LIKE '%aws%'
      GROUP BY 1
      ORDER BY
        CASE
          WHEN created_at >= CURRENT_DATE - INTERVAL '30 days' THEN 1
          WHEN created_at >= CURRENT_DATE - INTERVAL '60 days' THEN 2
          WHEN created_at >= CURRENT_DATE - INTERVAL '90 days' THEN 3
          ELSE 4
        END
    `;
    const creationDistResult = await client.query(creationDistQuery);
    console.log('   Period | Count');
    console.log('   -------|------');
    for (const row of creationDistResult.rows) {
      console.log(`   ${row.period.padEnd(20)} | ${row.count}`);
    }
    console.log('');

    // Query 8: What the CORRECT "last month" should be
    console.log('8. CORRECT "LAST MONTH" CALCULATION:');
    console.log('   To find what was active 30 days ago, we need vulns that:');
    console.log('   - Are still active today AND created before 30 days ago');
    console.log('   - OR were fixed/closed in the last 30 days (meaning they were active 30 days ago)');

    const correctLastMonthQuery = `
      SELECT
        SUM(CASE WHEN status IN ('Active', 'New', 'Re-Opened') AND created_at < CURRENT_DATE - INTERVAL '30 days' THEN 1 ELSE 0 END) as still_active_old,
        SUM(CASE WHEN status = 'Fixed' AND updated_at >= CURRENT_DATE - INTERVAL '30 days' THEN 1 ELSE 0 END) as recently_fixed,
        SUM(CASE WHEN status NOT IN ('Active', 'New', 'Re-Opened', 'Fixed') AND updated_at >= CURRENT_DATE - INTERVAL '30 days' THEN 1 ELSE 0 END) as recently_other_status
      FROM vulnerability_findings
      WHERE deleted_at IS NULL
        AND LOWER(server_type) LIKE '%linux%'
        AND (LOWER(vulnerability_type) LIKE '%os%' AND LOWER(vulnerability_type) NOT LIKE '%non%os%')
        AND LOWER(COALESCE(details->>'hosted_at', '')) LIKE '%aws%'
    `;
    const correctLastMonthResult = await client.query(correctLastMonthQuery);
    const row = correctLastMonthResult.rows[0];
    console.log(`\n   Still active (created >30 days ago): ${row.still_active_old}`);
    console.log(`   Recently fixed (last 30 days): ${row.recently_fixed}`);
    console.log(`   Recently changed to other status: ${row.recently_other_status}`);
    console.log(`   ESTIMATED "Last Month" total: ${Number(row.still_active_old) + Number(row.recently_fixed) + Number(row.recently_other_status)}`);

    console.log('\n========================================');
    console.log('VERIFICATION COMPLETE');
    console.log('========================================\n');

  } finally {
    client.release();
    await pool.end();
  }
}

verifyData().catch(console.error);
