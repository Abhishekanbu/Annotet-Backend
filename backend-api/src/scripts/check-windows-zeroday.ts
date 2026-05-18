import { Pool } from 'pg';
import 'dotenv/config';

const pool = new Pool({
  host: process.env.DATA_DB_HOST || '',
  port: parseInt(process.env.DATA_DB_PORT || '5432'),
  database: process.env.DATA_DB_NAME || 'data-ingestion',
  user: process.env.DATA_DB_USER,
  password: process.env.DATA_DB_PASSWORD,
});

async function checkWindowsZeroDays() {
  const client = await pool.connect();
  try {
    console.log('=== Windows Server Zero-Day Vulnerabilities ===\n');

    // Count unique zero-day vulnerabilities (by QID)
    const uniqueQuery = await client.query(`
      SELECT COUNT(DISTINCT vulnerability_code) as unique_zero_days
      FROM vulnerability_findings
      WHERE deleted_at IS NULL
        AND status IN ('Active', 'New', 'Re-Opened')
        AND install_status NOT IN ('Retired', 'Disposed')
        AND LOWER(server_type) LIKE '%windows%'
        AND details->>'is_zero_day' = 'true'
    `);

    // Count total instances (same vuln on multiple servers)
    const instancesQuery = await client.query(`
      SELECT COUNT(*) as total_instances
      FROM vulnerability_findings
      WHERE deleted_at IS NULL
        AND status IN ('Active', 'New', 'Re-Opened')
        AND install_status NOT IN ('Retired', 'Disposed')
        AND LOWER(server_type) LIKE '%windows%'
        AND details->>'is_zero_day' = 'true'
    `);

    // List all unique zero-days with their instance counts
    const listQuery = await client.query(`
      SELECT
        COALESCE(NULLIF(details->>'cve_id', ''), 'QID-' || vulnerability_code) as identifier,
        vulnerability_code as qid,
        LEFT(summary, 70) as summary,
        COUNT(*) as instance_count,
        COUNT(DISTINCT configuration_item) as servers_affected
      FROM vulnerability_findings
      WHERE deleted_at IS NULL
        AND status IN ('Active', 'New', 'Re-Opened')
        AND install_status NOT IN ('Retired', 'Disposed')
        AND LOWER(server_type) LIKE '%windows%'
        AND details->>'is_zero_day' = 'true'
      GROUP BY details->>'cve_id', vulnerability_code, summary
      ORDER BY instance_count DESC
    `);

    console.log('Summary:');
    console.log('-'.repeat(50));
    console.log(`Unique zero-day vulnerabilities: ${uniqueQuery.rows[0].unique_zero_days}`);
    console.log(`Total instances (findings): ${instancesQuery.rows[0].total_instances}`);
    console.log('');
    console.log('Breakdown by vulnerability:');
    console.log('='.repeat(90));
    listQuery.rows.forEach((row, i) => {
      console.log(`${i+1}. ${row.identifier} (QID: ${row.qid})`);
      console.log(`   Instances: ${row.instance_count} | Servers affected: ${row.servers_affected}`);
      console.log(`   ${row.summary}...`);
      console.log('');
    });

  } finally {
    client.release();
    await pool.end();
  }
}

checkWindowsZeroDays().catch(console.error);
