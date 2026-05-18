import { Pool } from 'pg';
import 'dotenv/config';

const pool = new Pool({
  host: process.env.DATA_DB_HOST || '',
  port: parseInt(process.env.DATA_DB_PORT || '5432'),
  database: process.env.DATA_DB_NAME || 'data-ingestion',
  user: process.env.DATA_DB_USER,
  password: process.env.DATA_DB_PASSWORD,
});

async function checkTopCVEs() {
  const client = await pool.connect();
  try {
    console.log('=== TOP CVEs for Windows Server (ALL servers) ===\n');

    const totalCritical = await client.query(`
      SELECT COUNT(*) as total
      FROM vulnerability_findings vf
      WHERE vf.deleted_at IS NULL
        AND vf.status IN ('Active', 'New', 'Re-Opened')
        AND vf.install_status NOT IN ('Retired', 'Disposed')
        AND LOWER(vf.server_type) LIKE '%windows%'
        AND vf.severity = '5 - Critical'
    `);
    console.log('Total critical vulnerabilities:', totalCritical.rows[0].total);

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

    console.log('\nTop 5 CVEs by Critical Count:');
    topCVEs.rows.forEach((row, i) => {
      console.log(`  ${i+1}. ${row.cve_id}: ${row.critical_count} critical (${row.critical_reduction_percent}% reduction)`);
      console.log(`     ${row.summary}...`);
    });

  } finally {
    client.release();
    await pool.end();
  }
}

checkTopCVEs().catch(console.error);
