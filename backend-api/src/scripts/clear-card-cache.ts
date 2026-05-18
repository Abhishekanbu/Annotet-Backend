/**
 * Clear the card_cache table
 */

import { Pool } from "pg";
import * as dotenv from "dotenv";

dotenv.config();

async function clearCardCache() {
  console.log("=".repeat(50));
  console.log("CLEARING CARD_CACHE TABLE");
  console.log("=".repeat(50));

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
      // Check count before
      const before = await client.query("SELECT COUNT(*) as count FROM annotetreporting.card_cache");
      console.log("\nRecords before:", before.rows[0].count);

      // Clear the cache
      const result = await client.query("DELETE FROM annotetreporting.card_cache");
      console.log("Deleted rows:", result.rowCount);

      // Check count after
      const after = await client.query("SELECT COUNT(*) as count FROM annotetreporting.card_cache");
      console.log("Records after:", after.rows[0].count);

      console.log("\n✅ card_cache cleared successfully!");

    } finally {
      client.release();
    }
  } finally {
    // ✅ FIX: ALWAYS close pool, even if error before pool.connect()
    await pool.end();
  }
}

clearCardCache().catch((err) => {
  console.error("❌ Error clearing card cache:", err.message);
  process.exit(1);
});
