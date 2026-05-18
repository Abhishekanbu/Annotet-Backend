import { Pool } from 'pg';
import 'dotenv/config';

const pool = new Pool({
  host: process.env.DATA_DB_HOST || '',
  port: parseInt(process.env.DATA_DB_PORT || '5432'),
  database: process.env.DATA_DB_NAME || 'data-ingestion',
  user: process.env.DATA_DB_USER,
  password: process.env.DATA_DB_PASSWORD,
});

async function verifyWindowsDetailed() {
  const client = await pool.connect();
  try {
    console.log('=== DETAILED WINDOWS SERVER INSIGHTS VERIFICATION ===\n');

    // 1. Zero-day count
    console.log('1. ZERO-DAY VULNERABILITIES:');
    const zeroDayCount = await client.query(`
      SELECT COUNT(*) as total_instances, COUNT(DISTINCT vulnerability_code) as unique_count
      FROM vulnerability_findings
      WHERE deleted_at IS NULL
        AND status IN ('Active', 'New', 'Re-Opened')
        AND install_status NOT IN ('Retired', 'Disposed')
        AND LOWER(server_type) LIKE '%windows%'
        AND details->>'is_zero_day' = 'true'
    `);
    console.log(`   DB: ${zeroDayCount.rows[0].total_instances} instances, ${zeroDayCount.rows[0].unique_count} unique`);
    console.log('   Insight: 17 instances, 4 unique');
    console.log(`   Match: ${zeroDayCount.rows[0].total_instances == 17 && zeroDayCount.rows[0].unique_count == 4 ? '✅' : '❌'}\n`);

    // 2. Zero-day details - top one
    console.log('2. TOP ZERO-DAY:');
    const zeroDayDetails = await client.query(`
      SELECT
        vulnerability_code as qid,
        LEFT(summary, 50) as summary,
        COUNT(*) as instance_count
      FROM vulnerability_findings
      WHERE deleted_at IS NULL
        AND status IN ('Active', 'New', 'Re-Opened')
        AND install_status NOT IN ('Retired', 'Disposed')
        AND LOWER(server_type) LIKE '%windows%'
        AND details->>'is_zero_day' = 'true'
      GROUP BY vulnerability_code, summary
      ORDER BY instance_count DESC
      LIMIT 1
    `);
    console.log(`   DB: QID-${zeroDayDetails.rows[0].qid}: ${zeroDayDetails.rows[0].instance_count} instances`);
    console.log('   Insight: QID-372294: 13 of 17 instances');
    console.log(`   Match: ${zeroDayDetails.rows[0].qid == '372294' ? '✅' : '❌'}\n`);

    // 3. Total critical
    console.log('3. TOTAL CRITICAL:');
    const totalCritical = await client.query(`
      SELECT COUNT(*) as critical_count
      FROM vulnerability_findings
      WHERE deleted_at IS NULL
        AND status IN ('Active', 'New', 'Re-Opened')
        AND install_status NOT IN ('Retired', 'Disposed')
        AND LOWER(server_type) LIKE '%windows%'
        AND severity = '5 - Critical'
    `);
    console.log(`   DB: ${totalCritical.rows[0].critical_count}`);
    console.log('   Insight: 1656');
    console.log(`   Match: ${totalCritical.rows[0].critical_count == 1656 ? '✅' : '❌'}\n`);

    // 4. Top 3 teams with top 2 assets each
    console.log('4. TOP 3 TEAMS WITH TOP 2 ASSETS EACH:');
    const teamAssets = await client.query(`
      WITH team_totals AS (
        SELECT
          COALESCE(ast.owner, a.asset_owner, 'Unassigned') as team,
          SUM(CASE WHEN vf.severity = '5 - Critical' THEN 1 ELSE 0 END) as team_critical_total
        FROM vulnerability_findings vf
        LEFT JOIN assets ast ON LOWER(vf.configuration_item) = LOWER(ast.name)
        LEFT JOIN applications a ON ast.application_name IS NOT NULL AND LOWER(ast.application_name) = LOWER(a.name)
        WHERE vf.deleted_at IS NULL
          AND vf.status IN ('Active', 'New', 'Re-Opened')
          AND vf.install_status NOT IN ('Retired', 'Disposed')
          AND LOWER(vf.server_type) LIKE '%windows%'
        GROUP BY COALESCE(ast.owner, a.asset_owner, 'Unassigned')
        HAVING COALESCE(ast.owner, a.asset_owner, 'Unassigned') != 'Unassigned'
        ORDER BY team_critical_total DESC
        LIMIT 3
      ),
      team_assets AS (
        SELECT
          COALESCE(ast.owner, a.asset_owner, 'Unassigned') as team,
          COALESCE(ast.name, vf.configuration_item) as hostname,
          COUNT(*) FILTER (WHERE vf.severity = '5 - Critical') as critical_count
        FROM vulnerability_findings vf
        LEFT JOIN assets ast ON LOWER(vf.configuration_item) = LOWER(ast.name)
        LEFT JOIN applications a ON ast.application_name IS NOT NULL AND LOWER(ast.application_name) = LOWER(a.name)
        WHERE vf.deleted_at IS NULL
          AND vf.status IN ('Active', 'New', 'Re-Opened')
          AND vf.install_status NOT IN ('Retired', 'Disposed')
          AND LOWER(vf.server_type) LIKE '%windows%'
        GROUP BY COALESCE(ast.owner, a.asset_owner, 'Unassigned'), COALESCE(ast.name, vf.configuration_item)
      ),
      ranked_assets AS (
        SELECT
          ta.team, ta.hostname, ta.critical_count,
          tt.team_critical_total,
          ROW_NUMBER() OVER (PARTITION BY ta.team ORDER BY ta.critical_count DESC) as rank
        FROM team_assets ta
        JOIN team_totals tt ON ta.team = tt.team
      )
      SELECT team, hostname, critical_count, team_critical_total
      FROM ranked_assets
      WHERE rank <= 2
      ORDER BY team_critical_total DESC, critical_count DESC
    `);

    let currentTeam = '';
    let top3Total = 0;
    const teamTotals = new Set<string>();
    teamAssets.rows.forEach(row => {
      if (row.team !== currentTeam) {
        currentTeam = row.team;
        if (!teamTotals.has(row.team)) {
          top3Total += parseInt(row.team_critical_total);
          teamTotals.add(row.team);
        }
        console.log(`\n   ${row.team} (${row.team_critical_total} critical):`);
      }
      console.log(`     - ${row.hostname}: ${row.critical_count} critical`);
    });
    const percentOfTotal = Math.round((top3Total / parseInt(totalCritical.rows[0].critical_count)) * 100);
    console.log(`\n   Top 3 teams total: ${top3Total} critical (${percentOfTotal}%)`);
    console.log('   Insight: 1513 critical (91%)');

    console.log('\n   Insight shows:');
    console.log('   Systems Engineering (812 critical): JCDEMATICSDAPP (79), JCDEMATICSDDB (78)');
    console.log('   INTLSUPPT (444 critical): AUSPALM02 (57), SCAUJUMPBOX1 (35)');
    console.log('   NSO Reporting Service (257 critical): ALGDEMATICPDAPP (83), 120074-VIZ (80)');

    // 5. Top CVEs across ALL Windows servers
    console.log('\n\n5. TOP CVEs ACROSS ALL WINDOWS SERVERS:');
    const topCVEs = await client.query(`
      WITH total_critical AS (
        SELECT COUNT(*) as total
        FROM vulnerability_findings vf
        WHERE vf.deleted_at IS NULL
          AND vf.status IN ('Active', 'New', 'Re-Opened')
          AND vf.install_status NOT IN ('Retired', 'Disposed')
          AND LOWER(vf.server_type) LIKE '%windows%'
          AND vf.severity = '5 - Critical'
      )
      SELECT
        COALESCE(NULLIF(vf.details->>'cve_id', ''), 'QID-' || vf.vulnerability_code) as cve_id,
        LEFT(vf.summary, 50) as summary,
        COUNT(*) FILTER (WHERE vf.severity = '5 - Critical') as critical_count,
        ROUND((COUNT(*) FILTER (WHERE vf.severity = '5 - Critical')::numeric / NULLIF((SELECT total FROM total_critical), 0)) * 100, 2) as critical_reduction_percent
      FROM vulnerability_findings vf
      WHERE vf.deleted_at IS NULL
        AND vf.status IN ('Active', 'New', 'Re-Opened')
        AND vf.install_status NOT IN ('Retired', 'Disposed')
        AND LOWER(vf.server_type) LIKE '%windows%'
      GROUP BY COALESCE(NULLIF(vf.details->>'cve_id', ''), 'QID-' || vf.vulnerability_code), vf.summary
      HAVING COUNT(*) FILTER (WHERE vf.severity = '5 - Critical') > 0
      ORDER BY critical_count DESC
      LIMIT 5
    `);

    console.log('   DB Results:');
    topCVEs.rows.forEach((row, i) => {
      console.log(`   ${i+1}. ${row.cve_id}: ${row.critical_count} critical (${row.critical_reduction_percent}% reduction)`);
    });
    console.log('\n   Insight shows:');
    console.log('   QID-92311 (291 critical, 17.57% reduction)');
    console.log('   QID-106302 (80 critical, 4.83% reduction)');

    // 6. Critical >90 days
    console.log('\n\n6. CRITICAL >90 DAYS OLD:');
    const aging = await client.query(`
      SELECT
        COUNT(*) FILTER (WHERE created_at < NOW() - INTERVAL '90 days') as over_90_days,
        COUNT(*) as total_critical
      FROM vulnerability_findings
      WHERE deleted_at IS NULL
        AND status IN ('Active', 'New', 'Re-Opened')
        AND install_status NOT IN ('Retired', 'Disposed')
        AND LOWER(server_type) LIKE '%windows%'
        AND severity = '5 - Critical'
    `);
    const agingPercent = Math.round((parseInt(aging.rows[0].over_90_days) / parseInt(aging.rows[0].total_critical)) * 100);
    console.log(`   DB: ${aging.rows[0].over_90_days} of ${aging.rows[0].total_critical} (${agingPercent}%)`);
    console.log('   Insight: 80%');
    console.log(`   Match: ${agingPercent == 80 ? '✅' : '⚠️ Close'}\n`);

    // 7. Team Performance
    console.log('7. TEAM PERFORMANCE (Fixed in last 6 months):');
    const teamPerf = await client.query(`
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
        AND LOWER(vf.server_type) LIKE '%windows%'
      GROUP BY COALESCE(ast.owner, a.asset_owner, 'Unassigned')
      HAVING COALESCE(ast.owner, a.asset_owner, 'Unassigned') != 'Unassigned'
      ORDER BY fixed_last_6_months DESC
    `);

    console.log('   Best performer (DB):');
    const best = teamPerf.rows[0];
    console.log(`   ${best.team}: ${best.fixed_last_6_months} fixed (${best.critical_fixed} critical, ${best.high_fixed} high)`);
    console.log('   Insight: Systems Engineering (49131 fixed: 8835 critical, 27193 high)');

    console.log('\n   Worst performer (DB):');
    const worst = teamPerf.rows[teamPerf.rows.length - 1];
    console.log(`   ${worst.team}: ${worst.fixed_last_6_months} fixed (${worst.critical_fixed} critical, ${worst.high_fixed} high)`);
    console.log('   Insight: SDC Analytics (1 fixed: 1 critical, 0 high)');

    console.log('\n=== VERIFICATION COMPLETE ===');

  } finally {
    client.release();
    await pool.end();
  }
}

verifyWindowsDetailed().catch(console.error);
