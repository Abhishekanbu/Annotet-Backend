import { Pool } from 'pg';
import 'dotenv/config';

const pool = new Pool({
  host: process.env.DATA_DB_HOST || '',
  port: parseInt(process.env.DATA_DB_PORT || '5432'),
  database: process.env.DATA_DB_NAME || 'data-ingestion',
  user: process.env.DATA_DB_USER,
  password: process.env.DATA_DB_PASSWORD,
});

async function investigate() {
  const client = await pool.connect();
  try {
    console.log('=== TOP 3 TEAMS WITH THEIR TOP ASSETS ===\n');

    // Get top 3 teams with their top assets
    const query = await client.query(`
      WITH team_assets AS (
        SELECT
          COALESCE(ast.owner, a.asset_owner, 'Unassigned') as team,
          COALESCE(ast.name, vf.configuration_item) as asset_name,
          COUNT(*) FILTER (WHERE vf.severity = '5 - Critical') as critical_count,
          COUNT(*) FILTER (WHERE vf.severity = '4 - High') as high_count,
          COUNT(*) as total_count
        FROM vulnerability_findings vf
        LEFT JOIN assets ast ON LOWER(vf.configuration_item) = LOWER(ast.name)
        LEFT JOIN applications a ON ast.application_name IS NOT NULL AND LOWER(ast.application_name) = LOWER(a.name)
        WHERE vf.deleted_at IS NULL
          AND vf.status IN ('Active', 'New', 'Re-Opened')
          AND vf.install_status NOT IN ('Retired', 'Disposed')
          AND LOWER(vf.server_type) LIKE '%linux%'
        GROUP BY COALESCE(ast.owner, a.asset_owner, 'Unassigned'), COALESCE(ast.name, vf.configuration_item)
      ),
      team_totals AS (
        SELECT team, SUM(critical_count) as team_critical_total
        FROM team_assets
        WHERE team != 'Unassigned'
        GROUP BY team
        ORDER BY team_critical_total DESC
        LIMIT 3
      )
      SELECT
        ta.team,
        ta.asset_name,
        ta.critical_count,
        ta.high_count,
        tt.team_critical_total
      FROM team_assets ta
      JOIN team_totals tt ON ta.team = tt.team
      WHERE ta.critical_count > 0
      ORDER BY tt.team_critical_total DESC, ta.critical_count DESC
    `);

    let currentTeam = '';
    let teamCount = 0;
    let assetCount = 0;
    query.rows.forEach((row) => {
      if (row.team !== currentTeam) {
        currentTeam = row.team;
        teamCount++;
        assetCount = 0;
        console.log(`\n${teamCount}. ${row.team} (Total: ${row.team_critical_total} critical)`);
        console.log('   Top assets to fix:');
      }
      assetCount++;
      if (assetCount <= 5) {
        console.log(`     - ${row.asset_name}: ${row.critical_count} critical, ${row.high_count} high`);
      }
    });

    // Total critical
    const total = await client.query(`
      SELECT COUNT(*) as total FROM vulnerability_findings
      WHERE deleted_at IS NULL AND status IN ('Active', 'New', 'Re-Opened')
        AND install_status NOT IN ('Retired', 'Disposed')
        AND LOWER(server_type) LIKE '%linux%' AND severity = '5 - Critical'
    `);
    console.log(`\n\nTotal critical vulnerabilities: ${total.rows[0].total}`);

  } finally {
    client.release();
    await pool.end();
  }
}

investigate().catch(console.error);
