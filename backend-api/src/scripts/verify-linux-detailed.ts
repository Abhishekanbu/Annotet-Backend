import { Pool } from 'pg';
import 'dotenv/config';

const pool = new Pool({
  host: process.env.DATA_DB_HOST || '',
  port: parseInt(process.env.DATA_DB_PORT || '5432'),
  database: process.env.DATA_DB_NAME || 'data-ingestion',
  user: process.env.DATA_DB_USER,
  password: process.env.DATA_DB_PASSWORD,
});

async function verifyDetailed() {
  const client = await pool.connect();
  try {
    console.log('=== DETAILED LINUX INSIGHTS VERIFICATION ===\n');

    // 1. Top 3 teams with top 2 assets each (new query structure)
    console.log('1. TOP 3 TEAMS WITH TOP 2 ASSETS EACH:');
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
          AND LOWER(vf.server_type) LIKE '%linux%'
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
          AND LOWER(vf.server_type) LIKE '%linux%'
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
    teamAssets.rows.forEach(row => {
      if (row.team !== currentTeam) {
        currentTeam = row.team;
        console.log(`\n   ${row.team} (${row.team_critical_total} critical):`);
      }
      console.log(`     - ${row.hostname}: ${row.critical_count} critical`);
    });

    console.log('\n   Insight shows:');
    console.log('   Digital Web Engineering Support (1019 critical): MyDemo-Jenkins-AL2 (290), CPTK-Jenkins-AL2 (166)');
    console.log('   Digital Ed Support (794 critical): da-prod-jenkins (360), MyDemo-Jenkins-AL2 (290)');
    console.log('   eCMS Support (746 critical): pmdm-jenkins-p (119), ot234-search-p (112)');

    // 2. Top CVEs across ALL Linux servers
    console.log('\n\n2. TOP CVEs ACROSS ALL LINUX SERVERS:');
    const topCVEs = await client.query(`
      WITH total_critical AS (
        SELECT COUNT(*) as total
        FROM vulnerability_findings vf
        WHERE vf.deleted_at IS NULL
          AND vf.status IN ('Active', 'New', 'Re-Opened')
          AND vf.install_status NOT IN ('Retired', 'Disposed')
          AND LOWER(vf.server_type) LIKE '%linux%'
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
        AND LOWER(vf.server_type) LIKE '%linux%'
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
    console.log('   QID-CVE-2024-45337 (422 critical, 11.86% reduction)');
    console.log('   QID-CVE-2018-19361 (403 critical, 11.33% reduction)');

    // 3. Critical >90 days
    console.log('\n\n3. CRITICAL >90 DAYS OLD:');
    const aging = await client.query(`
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
    const agingPercent = Math.round((parseInt(aging.rows[0].over_90_days) / parseInt(aging.rows[0].total_critical)) * 100);
    console.log(`   DB: ${aging.rows[0].over_90_days} of ${aging.rows[0].total_critical} (${agingPercent}%)`);
    console.log('   Insight: 89%');

    // 4. Digital Services team check
    console.log('\n\n4. DIGITAL SERVICES TEAM CHECK:');
    const digitalServices = await client.query(`
      SELECT
        COALESCE(ast.owner, a.asset_owner, 'Unassigned') as team,
        COUNT(*) as total_vulns,
        COUNT(*) FILTER (WHERE vf.status = 'Fixed' AND vf.updated_at >= NOW() - INTERVAL '6 months') as fixed_6_months
      FROM vulnerability_findings vf
      LEFT JOIN assets ast ON LOWER(vf.configuration_item) = LOWER(ast.name)
      LEFT JOIN applications a ON ast.application_name IS NOT NULL AND LOWER(ast.application_name) = LOWER(a.name)
      WHERE vf.deleted_at IS NULL
        AND vf.install_status NOT IN ('Retired', 'Disposed')
        AND LOWER(vf.server_type) LIKE '%linux%'
        AND COALESCE(ast.owner, a.asset_owner, 'Unassigned') ILIKE '%digital%'
      GROUP BY COALESCE(ast.owner, a.asset_owner, 'Unassigned')
      ORDER BY fixed_6_months ASC
    `);
    console.log('   Teams with "Digital" in name:');
    digitalServices.rows.forEach(row => {
      console.log(`   - ${row.team}: ${row.fixed_6_months} fixed in 6 months (${row.total_vulns} total)`);
    });

    console.log('\n=== VERIFICATION COMPLETE ===');

  } finally {
    client.release();
    await pool.end();
  }
}

verifyDetailed().catch(console.error);
