import { Pool } from "pg";
import * as dotenv from "dotenv";

dotenv.config();

async function checkTeams() {
  const pool = new Pool({
    host: process.env.DB_HOST,
    port: parseInt(process.env.DB_PORT || "5432"),
    database: process.env.DB_NAME,
    user: process.env.DATA_DB_USER,
    password: process.env.DATA_DB_PASSWORD,
    ssl: false,
  });

  const client = await pool.connect();
  try {
    // Check team names from assets table for Windows servers
    console.log("=== Top teams by critical vulnerabilities (Windows Server) ===");
    const teamsResult = await client.query(`
      SELECT
        COALESCE(ast.owner, a.asset_owner, 'Unassigned') as team,
        COUNT(*) FILTER (WHERE vf.severity = '5 - Critical') as critical_count,
        COUNT(*) FILTER (WHERE vf.severity = '4 - High') as high_count,
        COUNT(DISTINCT vf.configuration_item) as asset_count
      FROM vulnerability_findings vf
      LEFT JOIN assets ast ON LOWER(vf.configuration_item) = LOWER(ast.name)
      LEFT JOIN applications a ON ast.application_name IS NOT NULL AND LOWER(ast.application_name) = LOWER(a.name)
      WHERE vf.deleted_at IS NULL
        AND vf.status IN ('Active', 'New', 'Re-Opened')
        AND vf.install_status NOT IN ('Retired', 'Disposed')
        AND LOWER(vf.server_type) LIKE '%windows%'
      GROUP BY COALESCE(ast.owner, a.asset_owner, 'Unassigned')
      ORDER BY critical_count DESC
      LIMIT 15
    `);
    console.log(teamsResult.rows);

    // Check if "Digital Ed Support" exists
    console.log("\n=== Searching for 'Digital Ed Support' team ===");
    const digitalEdResult = await client.query(`
      SELECT
        COALESCE(ast.owner, a.asset_owner, 'Unassigned') as team,
        COUNT(*) FILTER (WHERE vf.severity = '5 - Critical') as critical_count,
        COUNT(DISTINCT vf.configuration_item) as asset_count
      FROM vulnerability_findings vf
      LEFT JOIN assets ast ON LOWER(vf.configuration_item) = LOWER(ast.name)
      LEFT JOIN applications a ON ast.application_name IS NOT NULL AND LOWER(ast.application_name) = LOWER(a.name)
      WHERE vf.deleted_at IS NULL
        AND vf.status IN ('Active', 'New', 'Re-Opened')
        AND LOWER(vf.server_type) LIKE '%windows%'
        AND (LOWER(ast.owner) LIKE '%digital%' OR LOWER(a.asset_owner) LIKE '%digital%')
      GROUP BY COALESCE(ast.owner, a.asset_owner, 'Unassigned')
    `);
    console.log(digitalEdResult.rows);

    // Check top 3 groups of assets by team (assets grouped by team with most critical vulns)
    console.log("\n=== Top 3 team groups with most critical vulnerabilities ===");
    const topGroupsResult = await client.query(`
      SELECT
        COALESCE(ast.owner, a.asset_owner, 'Unassigned') as team,
        COUNT(*) FILTER (WHERE vf.severity = '5 - Critical') as critical_count,
        COUNT(DISTINCT vf.configuration_item) as asset_count,
        ARRAY_AGG(DISTINCT vf.configuration_item) as assets
      FROM vulnerability_findings vf
      LEFT JOIN assets ast ON LOWER(vf.configuration_item) = LOWER(ast.name)
      LEFT JOIN applications a ON ast.application_name IS NOT NULL AND LOWER(ast.application_name) = LOWER(a.name)
      WHERE vf.deleted_at IS NULL
        AND vf.status IN ('Active', 'New', 'Re-Opened')
        AND vf.install_status NOT IN ('Retired', 'Disposed')
        AND LOWER(vf.server_type) LIKE '%windows%'
        AND vf.configuration_item IS NOT NULL
      GROUP BY COALESCE(ast.owner, a.asset_owner, 'Unassigned')
      HAVING COUNT(*) FILTER (WHERE vf.severity = '5 - Critical') > 0
      ORDER BY critical_count DESC
      LIMIT 3
    `);
    for (const row of topGroupsResult.rows) {
      console.log(`\nTeam: ${row.team}`);
      console.log(`  Critical: ${row.critical_count}, Assets: ${row.asset_count}`);
      console.log(`  Sample assets: ${row.assets.slice(0, 5).join(', ')}`);
    }

  } finally {
    client.release();
    await pool.end();
  }
}

checkTeams().catch(console.error);
