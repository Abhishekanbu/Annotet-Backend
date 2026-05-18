import { Pool } from "pg";
import * as dotenv from "dotenv";

dotenv.config();

async function findAsset() {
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
    // Search for assets containing 'da-lba' or similar patterns
    console.log("=== Searching for assets like 'da-lba-dp-prod' ===");
    const searchResult = await client.query(`
      SELECT name, owner, type, operating_system
      FROM assets
      WHERE LOWER(name) LIKE '%da-lba%' OR LOWER(name) LIKE '%dp-prod%'
      LIMIT 10
    `);
    console.log("Results:", searchResult.rows);

    // Search for Linux server assets (maybe the example was for Linux?)
    console.log("\n=== Sample Linux server assets ===");
    const linuxAssets = await client.query(`
      SELECT DISTINCT a.name, a.owner
      FROM assets a
      JOIN vulnerability_findings vf ON LOWER(vf.configuration_item) = LOWER(a.name)
      WHERE LOWER(vf.server_type) LIKE '%linux%'
        AND vf.deleted_at IS NULL
      LIMIT 10
    `);
    console.log(linuxAssets.rows);

    // Check what the user's example might be in vulnerability_findings
    console.log("\n=== Searching vulnerability_findings for 'da-lba' pattern ===");
    const vulnSearch = await client.query(`
      SELECT DISTINCT configuration_item, server_type
      FROM vulnerability_findings
      WHERE LOWER(configuration_item) LIKE '%da-%' OR LOWER(configuration_item) LIKE '%-prod%'
      LIMIT 15
    `);
    console.log(vulnSearch.rows);

  } finally {
    client.release();
    await pool.end();
  }
}

findAsset().catch(console.error);
