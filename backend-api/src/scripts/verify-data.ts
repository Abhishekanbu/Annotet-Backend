import { Pool } from 'pg';
import 'dotenv/config';

const pool = new Pool({
  host: process.env.DATA_DB_HOST || '',
  port: parseInt(process.env.DATA_DB_PORT || '5432'),
  database: process.env.DATA_DB_NAME || 'data-ingestion',
  user: process.env.DATA_DB_USER,
  password: process.env.DATA_DB_PASSWORD,
});

async function verify() {
  const client = await pool.connect();
  try {
    // Check zero-day using details field
    const zeroDay = await client.query(`
      SELECT COUNT(*) as zero_day_count
      FROM vulnerability_findings vf
      WHERE vf.deleted_at IS NULL
        AND vf.status IN ('Active', 'New', 'Re-Opened')
        AND vf.install_status NOT IN ('Retired', 'Disposed')
        AND LOWER(vf.server_type) LIKE '%linux%'
        AND vf.details->>'is_zero_day' = 'true'
    `);
    console.log('Zero-day vulnerabilities:', zeroDay.rows[0].zero_day_count, '(Insight shows: 1)');

    // Team performance - fixed in last 6 months
    const teamPerf = await client.query(`
      SELECT
        COALESCE(ast.owner, a.asset_owner, 'Unassigned') as team,
        COUNT(*) as fixed_last_6_months
      FROM vulnerability_findings vf
      LEFT JOIN assets ast ON LOWER(vf.configuration_item) = LOWER(ast.name)
      LEFT JOIN applications a ON ast.application_name IS NOT NULL AND LOWER(ast.application_name) = LOWER(a.name)
      WHERE vf.deleted_at IS NULL
        AND vf.status = 'Fixed'
        AND vf.updated_at >= NOW() - INTERVAL '6 months'
        AND vf.install_status NOT IN ('Retired', 'Disposed')
        AND LOWER(vf.server_type) LIKE '%linux%'
      GROUP BY COALESCE(ast.owner, a.asset_owner, 'Unassigned')
      ORDER BY fixed_last_6_months DESC
    `);
    console.log('\nTeam Performance (Fixed in last 6 months):');
    const nonUnassigned = teamPerf.rows.filter(r => r.team !== 'Unassigned');
    console.log('Best performer:', nonUnassigned[0]?.team, '-', nonUnassigned[0]?.fixed_last_6_months, 'fixed');
    const worst = nonUnassigned[nonUnassigned.length - 1];
    console.log('Needs attention:', worst?.team, '-', worst?.fixed_last_6_months, 'fixed');
    console.log('(Insight shows: eCMS Support 164100, Digital Services 0)');

    // Show all teams
    console.log('\nAll teams performance:');
    nonUnassigned.forEach((row, i) => {
      console.log(`  ${i+1}. ${row.team}: ${row.fixed_last_6_months} fixed`);
    });

    // Top CVE using details->>'cve_id'
    const topCVEs = await client.query(`
      WITH total_critical AS (
        SELECT COUNT(*) as total
        FROM vulnerability_findings
        WHERE deleted_at IS NULL
          AND status IN ('Active', 'New', 'Re-Opened')
          AND install_status NOT IN ('Retired', 'Disposed')
          AND LOWER(server_type) LIKE '%linux%'
          AND severity = '5 - Critical'
      )
      SELECT
        vf.details->>'cve_id' as cve_id,
        COUNT(*) FILTER (WHERE vf.severity = '5 - Critical') as critical_count,
        ROUND((COUNT(*) FILTER (WHERE vf.severity = '5 - Critical')::numeric / NULLIF((SELECT total FROM total_critical), 0)) * 100, 2) as reduction_percent
      FROM vulnerability_findings vf
      WHERE vf.deleted_at IS NULL
        AND vf.status IN ('Active', 'New', 'Re-Opened')
        AND vf.install_status NOT IN ('Retired', 'Disposed')
        AND LOWER(vf.server_type) LIKE '%linux%'
        AND vf.details->>'cve_id' IS NOT NULL
      GROUP BY vf.details->>'cve_id'
      ORDER BY critical_count DESC
      LIMIT 5
    `);
    console.log('\nTop CVEs by Critical Reduction:');
    topCVEs.rows.forEach((row, i) => {
      console.log(`  ${i+1}. ${row.cve_id}: ${row.reduction_percent}% reduction (${row.critical_count} critical)`);
    });
    console.log('(Insight shows: CVE-2024-45337 11.97%, CVE-2018-19361 8.71%)');

  } finally {
    client.release();
    await pool.end();
  }
}

verify().catch(console.error);
