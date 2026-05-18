import { Pool } from 'pg';
import 'dotenv/config';

const pool = new Pool({
  host: process.env.DATA_DB_HOST || '',
  port: parseInt(process.env.DATA_DB_PORT || '5432'),
  database: process.env.DATA_DB_NAME || 'data-ingestion',
  user: process.env.DATA_DB_USER,
  password: process.env.DATA_DB_PASSWORD,
});

async function verifyLinuxInsights() {
  const client = await pool.connect();
  try {
    console.log('=== LINUX SERVER INSIGHTS VERIFICATION ===\n');

    // 1. Zero-day count
    const zeroDayCount = await client.query(`
      SELECT COUNT(*) as total_instances, COUNT(DISTINCT vulnerability_code) as unique_count
      FROM vulnerability_findings
      WHERE deleted_at IS NULL
        AND status IN ('Active', 'New', 'Re-Opened')
        AND install_status NOT IN ('Retired', 'Disposed')
        AND LOWER(server_type) LIKE '%linux%'
        AND details->>'is_zero_day' = 'true'
    `);
    console.log('1. ZERO-DAY VULNERABILITIES:');
    console.log(`   DB: ${zeroDayCount.rows[0].total_instances} instances, ${zeroDayCount.rows[0].unique_count} unique`);
    console.log('   Insight: 1 instances, 1 unique');
    console.log(`   Match: ${zeroDayCount.rows[0].total_instances == 1 ? '✅' : '❌'}\n`);

    // 2. Zero-day details (QID-42444)
    const zeroDayDetails = await client.query(`
      SELECT
        vulnerability_code as qid,
        LEFT(summary, 60) as summary,
        COUNT(*) as instance_count
      FROM vulnerability_findings
      WHERE deleted_at IS NULL
        AND status IN ('Active', 'New', 'Re-Opened')
        AND install_status NOT IN ('Retired', 'Disposed')
        AND LOWER(server_type) LIKE '%linux%'
        AND details->>'is_zero_day' = 'true'
      GROUP BY vulnerability_code, summary
      ORDER BY instance_count DESC
    `);
    console.log('2. ZERO-DAY DETAILS:');
    zeroDayDetails.rows.forEach(row => {
      console.log(`   QID-${row.qid}: ${row.instance_count} instances - ${row.summary}`);
    });
    console.log('   Insight: QID-42444: Java Debug Wire Protocol RCE (1 instance)');
    console.log(`   Match: ${zeroDayDetails.rows[0]?.qid == '42444' ? '✅' : '❌'}\n`);

    // 3. Total critical count
    const totalCritical = await client.query(`
      SELECT COUNT(*) as critical_count
      FROM vulnerability_findings
      WHERE deleted_at IS NULL
        AND status IN ('Active', 'New', 'Re-Opened')
        AND install_status NOT IN ('Retired', 'Disposed')
        AND LOWER(server_type) LIKE '%linux%'
        AND severity = '5 - Critical'
    `);
    console.log('3. TOTAL CRITICAL:');
    console.log(`   DB: ${totalCritical.rows[0].critical_count}`);
    console.log('   Insight: 3558');
    console.log(`   Match: ${totalCritical.rows[0].critical_count == 3558 ? '✅' : '❌'}\n`);

    // 4. Top 3 assets
    const topAssets = await client.query(`
      SELECT
        COALESCE(ast.name, vf.configuration_item) as hostname,
        COUNT(*) FILTER (WHERE vf.severity = '5 - Critical') as critical_count
      FROM vulnerability_findings vf
      LEFT JOIN assets ast ON LOWER(vf.configuration_item) = LOWER(ast.name)
      WHERE vf.deleted_at IS NULL
        AND vf.status IN ('Active', 'New', 'Re-Opened')
        AND vf.install_status NOT IN ('Retired', 'Disposed')
        AND LOWER(vf.server_type) LIKE '%linux%'
      GROUP BY COALESCE(ast.name, vf.configuration_item)
      ORDER BY critical_count DESC
      LIMIT 3
    `);
    const top3CriticalAssets = topAssets.rows.reduce((sum: number, r: any) => sum + parseInt(r.critical_count), 0);
    const top3AssetPercent = Math.round((top3CriticalAssets / parseInt(totalCritical.rows[0].critical_count)) * 100);
    console.log('4. TOP 3 ASSETS:');
    topAssets.rows.forEach((row, i) => {
      console.log(`   ${i+1}. ${row.hostname}: ${row.critical_count} critical`);
    });
    console.log(`   Total critical in top 3: ${top3CriticalAssets} (${top3AssetPercent}%)`);
    console.log('   Insight: da-appconsvc-dp-prod, da-lba-dp-prod, da-prod-jenkins (1138, 32%)');
    console.log(`   Match: ${top3AssetPercent == 32 ? '✅' : '⚠️ Close'}\n`);

    // 5. Top 3 teams with critical counts
    const topTeams = await client.query(`
      SELECT
        COALESCE(ast.owner, a.asset_owner, 'Unassigned') as team,
        COUNT(*) FILTER (WHERE vf.severity = '5 - Critical') as critical_count,
        COUNT(DISTINCT vf.configuration_item) as asset_count
      FROM vulnerability_findings vf
      LEFT JOIN assets ast ON LOWER(vf.configuration_item) = LOWER(ast.name)
      LEFT JOIN applications a ON ast.application_name IS NOT NULL AND LOWER(ast.application_name) = LOWER(a.name)
      WHERE vf.deleted_at IS NULL
        AND vf.status IN ('Active', 'New', 'Re-Opened')
        AND vf.install_status NOT IN ('Retired', 'Disposed')
        AND LOWER(vf.server_type) LIKE '%linux%'
      GROUP BY COALESCE(ast.owner, a.asset_owner, 'Unassigned')
      HAVING COALESCE(ast.owner, a.asset_owner, 'Unassigned') != 'Unassigned'
      ORDER BY critical_count DESC
      LIMIT 3
    `);
    const top3TeamsCritical = topTeams.rows.reduce((sum: number, r: any) => sum + parseInt(r.critical_count), 0);
    const top3TeamsPercent = Math.round((top3TeamsCritical / parseInt(totalCritical.rows[0].critical_count)) * 100);
    console.log('5. TOP 3 TEAMS:');
    topTeams.rows.forEach((row, i) => {
      console.log(`   ${i+1}. ${row.team}: ${row.critical_count} critical across ${row.asset_count} assets`);
    });
    console.log(`   Total: ${top3TeamsCritical} critical (${top3TeamsPercent}%)`);
    console.log('   Insight: Digital Web Engineering Support (1019/45), Digital Ed Support (794/46), eCMS Support (746/75) = 2559 (72%)');
    console.log(`   Match: ${top3TeamsPercent == 72 ? '✅' : '⚠️ Close'}\n`);

    // 6. Critical >90 days old
    const criticalAging = await client.query(`
      SELECT
        COUNT(*) FILTER (WHERE created_at < NOW() - INTERVAL '90 days') as over_90_days,
        COUNT(*) as total_critical
      FROM vulnerability_findings
      WHERE deleted_at IS NULL
        AND status IN ('Active', 'New', 'Re-Opened')
        AND install_status NOT IN ('Retired', 'Disposed')
        AND LOWER(server_type) LIKE '%linux%'
        AND severity = '5 - Critical'
    `);
    const agingPercent = Math.round((parseInt(criticalAging.rows[0].over_90_days) / parseInt(criticalAging.rows[0].total_critical)) * 100);
    console.log('6. CRITICAL >90 DAYS OLD:');
    console.log(`   DB: ${criticalAging.rows[0].over_90_days} of ${criticalAging.rows[0].total_critical} (${agingPercent}%)`);
    console.log('   Insight: 89%');
    console.log(`   Match: ${agingPercent == 89 ? '✅' : '⚠️ Close'}\n`);

    // 7. Top CVEs - CVE-2024-45337 and CVE-2018-19361
    const topCVEs = await client.query(`
      SELECT
        vf.details->>'cve_id' as cve_id,
        COUNT(*) FILTER (WHERE vf.severity = '5 - Critical') as critical_count,
        ROUND((COUNT(*) FILTER (WHERE vf.severity = '5 - Critical')::numeric / 3558) * 100, 2) as reduction_percent
      FROM vulnerability_findings vf
      WHERE vf.deleted_at IS NULL
        AND vf.status IN ('Active', 'New', 'Re-Opened')
        AND vf.install_status NOT IN ('Retired', 'Disposed')
        AND LOWER(vf.server_type) LIKE '%linux%'
        AND vf.details->>'cve_id' IN ('CVE-2024-45337', 'CVE-2018-19361')
      GROUP BY vf.details->>'cve_id'
      ORDER BY critical_count DESC
    `);
    console.log('7. TOP CVEs:');
    topCVEs.rows.forEach(row => {
      console.log(`   ${row.cve_id}: ${row.critical_count} critical (${row.reduction_percent}% reduction)`);
    });
    console.log('   Insight: CVE-2024-45337 (426 critical, 11.97%), CVE-2018-19361 (310 critical, 8.71%)');
    console.log(`   Match: Check values above\n`);

    // 8. Team Performance - Best and Worst
    const teamPerformance = await client.query(`
      SELECT
        COALESCE(ast.owner, a.asset_owner, 'Unassigned') as team,
        COUNT(*) FILTER (WHERE vf.updated_at >= NOW() - INTERVAL '6 months') as fixed_last_6_months,
        COUNT(*) FILTER (WHERE vf.updated_at >= NOW() - INTERVAL '6 months' AND vf.severity = '5 - Critical') as critical_fixed,
        COUNT(*) FILTER (WHERE vf.updated_at >= NOW() - INTERVAL '6 months' AND vf.severity = '4 - High') as high_fixed
      FROM vulnerability_findings vf
      LEFT JOIN assets ast ON LOWER(vf.configuration_item) = LOWER(ast.name)
      LEFT JOIN applications a ON ast.application_name IS NOT NULL AND LOWER(ast.application_name) = LOWER(a.name)
      WHERE vf.deleted_at IS NULL
        AND vf.status = 'Fixed'
        AND vf.install_status NOT IN ('Retired', 'Disposed')
        AND LOWER(vf.server_type) LIKE '%linux%'
      GROUP BY COALESCE(ast.owner, a.asset_owner, 'Unassigned')
      HAVING COALESCE(ast.owner, a.asset_owner, 'Unassigned') != 'Unassigned'
      ORDER BY fixed_last_6_months DESC
    `);
    console.log('8. TEAM PERFORMANCE (Fixed in last 6 months):');
    console.log('   Best performers:');
    teamPerformance.rows.slice(0, 3).forEach((row, i) => {
      console.log(`   ${i+1}. ${row.team}: ${row.fixed_last_6_months} total (${row.critical_fixed} critical, ${row.high_fixed} high)`);
    });
    console.log('   Worst performers:');
    const worstTeams = teamPerformance.rows.filter((r: any) => parseInt(r.fixed_last_6_months) >= 0).slice(-3).reverse();
    worstTeams.forEach((row: any, i: number) => {
      console.log(`   ${i+1}. ${row.team}: ${row.fixed_last_6_months} total (${row.critical_fixed} critical, ${row.high_fixed} high)`);
    });
    console.log('   Insight Best: INTLSUPPT (233636 fixed: 9565 critical, 223795 high)');
    console.log('   Insight Worst: Digital Services (0 fixed: 0 critical, 0 high)');

    // Check if Digital Services exists
    const digitalServices = teamPerformance.rows.find((r: any) => r.team === 'Digital Services');
    console.log(`   Digital Services in DB: ${digitalServices ? `${digitalServices.fixed_last_6_months} fixed` : 'Not found or 0 fixed'}\n`);

    console.log('=== VERIFICATION COMPLETE ===');

  } finally {
    client.release();
    await pool.end();
  }
}

verifyLinuxInsights().catch(console.error);
