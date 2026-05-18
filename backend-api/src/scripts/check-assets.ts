import { Pool } from "pg";
import * as dotenv from "dotenv";

dotenv.config();

async function checkAssets() {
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
    // Check top configuration_items in vulnerability_findings for Windows
    console.log("=== Top 5 configuration_items in vulnerability_findings (Windows) ===");
    const vulnResult = await client.query(`
      SELECT vf.configuration_item, COUNT(*) as count
      FROM vulnerability_findings vf
      WHERE vf.deleted_at IS NULL
        AND vf.status IN ('Active', 'New', 'Re-Opened')
        AND LOWER(vf.server_type) LIKE '%windows%'
        AND vf.configuration_item IS NOT NULL
      GROUP BY vf.configuration_item
      ORDER BY count DESC
      LIMIT 5
    `);
    console.log(vulnResult.rows);

    // Check if these configuration_items exist in assets table
    console.log("\n=== Checking if these exist in assets table ===");
    const topItems = vulnResult.rows.map((r: any) => r.configuration_item);
    for (const item of topItems) {
      const assetResult = await client.query(`
        SELECT name, owner FROM assets WHERE LOWER(name) = LOWER($1)
      `, [item]);
      const found = assetResult.rows.length > 0;
      console.log(`${item}: ${found ? JSON.stringify(assetResult.rows[0]) : 'NOT FOUND in assets table'}`);
    }

    // Check sample assets to see what names look like
    console.log("\n=== Sample asset names from assets table ===");
    const sampleAssets = await client.query(`
      SELECT name, owner FROM assets WHERE name IS NOT NULL LIMIT 10
    `);
    console.log(sampleAssets.rows);

    // Check if there's a different relationship - maybe via a different field
    console.log("\n=== Check assets table columns ===");
    const columns = await client.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'assets' AND table_schema = 'public'
      ORDER BY ordinal_position
    `);
    console.log(columns.rows.map((r: any) => r.column_name));

  } finally {
    client.release();
    await pool.end();
  }
}

checkAssets().catch(console.error);
