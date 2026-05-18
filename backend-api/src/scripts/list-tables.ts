/**
 * List all tables in the database
 */

import { Pool } from "pg";
import * as dotenv from "dotenv";

dotenv.config();

async function listTables() {
  // ✅ FIX: Create pool inside function to ensure cleanup on early errors
  const pool = new Pool({
    host: process.env.DB_HOST,
    port: parseInt(process.env.DB_PORT || "5432"),
    database: process.env.DB_NAME,
    user: process.env.DATA_DB_USER || process.env.VULN_DB_USER,
    password: process.env.DATA_DB_PASSWORD || process.env.VULN_DB_PASSWORD,
    ssl: false,
  });

  try {
    const client = await pool.connect();

    try {
    const result = await client.query(`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public'
      ORDER BY table_name
    `);

    console.log("Tables in database:");
    result.rows.forEach((r: any) => {
      console.log(`  - ${r.table_name}`);
    });

    // Also check for cache-related tables
    console.log("\nCache-related tables:");
    const cacheResult = await client.query(`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public'
        AND table_name LIKE '%cache%'
      ORDER BY table_name
    `);

    if (cacheResult.rows.length > 0) {
      cacheResult.rows.forEach((r: any) => {
        console.log(`  - ${r.table_name}`);
      });
    } else {
      console.log("  No cache tables found");
    }

    } finally {
      client.release();
    }
  } finally {
    // ✅ FIX: ALWAYS close pool, even if error before pool.connect()
    await pool.end();
  }
}

listTables().catch((err) => {
  console.error("❌ Error listing tables:", err.message);
  process.exit(1);
});
