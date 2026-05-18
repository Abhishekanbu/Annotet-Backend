/**
 * Clear insights cache entries from card_cache table
 */

import { Pool } from "pg";
import * as dotenv from "dotenv";

dotenv.config();

async function clearInsightsCache() {
  console.log("=".repeat(50));
  console.log("CLEARING INSIGHTS CACHE");
  console.log("=".repeat(50));

  const pool = new Pool({
    host: process.env.DB_HOST,
    port: parseInt(process.env.DB_PORT || "5432"),
    database: process.env.DB_NAME,
    user: process.env.DB_USER, // Use annotetrepuser which has write access
    password: process.env.DB_PASSWORD,
    ssl: false,
  });

  try {
    const client = await pool.connect();

    try {
      // Show what's in the insights cache
      const before = await client.query(
        "SELECT card_type, project_name, platform, created_at FROM annotetreporting.card_cache WHERE card_type = 'insights'"
      );
      console.log("\nInsights cache entries before:");
      for (const row of before.rows) {
        console.log(`  - ${row.card_type}:${row.project_name}:${row.platform} (created: ${row.created_at})`);
      }
      console.log(`Total: ${before.rows.length} entries`);

      // Delete all insights entries
      const result = await client.query("DELETE FROM annotetreporting.card_cache WHERE card_type = 'insights'");
      console.log(`\nDeleted: ${result.rowCount} rows`);

      // Verify
      const after = await client.query(
        "SELECT COUNT(*) as count FROM annotetreporting.card_cache WHERE card_type = 'insights'"
      );
      console.log(`Remaining insights entries: ${after.rows[0].count}`);

      console.log("\n✅ Insights cache cleared successfully!");

    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

clearInsightsCache().catch((err) => {
  console.error("❌ Error clearing insights cache:", err.message);
  process.exit(1);
});
