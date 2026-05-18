/**
 * Show all cache entries in card_cache table
 */

import { Pool } from "pg";
import * as dotenv from "dotenv";

dotenv.config();

async function showCache() {
  console.log("=".repeat(60));
  console.log("CARD CACHE CONTENTS");
  console.log("=".repeat(60));

  const pool = new Pool({
    host: process.env.DB_HOST,
    port: parseInt(process.env.DB_PORT || "5432"),
    database: process.env.DB_NAME,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    ssl: false,
  });

  try {
    const client = await pool.connect();

    try {
      const result = await client.query(
        "SELECT card_type, project_name, platform, created_at FROM annotetreporting.card_cache ORDER BY project_name, card_type, created_at DESC"
      );

      console.log("\nAll cache entries:");
      for (const row of result.rows) {
        console.log(`  - ${row.card_type}:${row.project_name}:${row.platform} (created: ${row.created_at})`);
      }
      console.log(`\nTotal: ${result.rows.length} entries`);

    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

showCache().catch((err) => {
  console.error("Error:", err.message);
  process.exit(1);
});
