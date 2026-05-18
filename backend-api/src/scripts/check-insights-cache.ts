/**
 * Check insights cache entries in card_cache table
 * Debug script to verify caching is working correctly
 */

import { Pool } from "pg";
import * as dotenv from "dotenv";

dotenv.config();

async function checkInsightsCache() {
  console.log("=".repeat(60));
  console.log("CHECKING INSIGHTS CACHE");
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
      // Check all insights cache entries
      const result = await client.query(`
        SELECT card_type, project_name, platform, time_period,
               created_at, expires_at, hit_count,
               LENGTH(cache_data::text) as data_size,
               CASE WHEN expires_at > NOW() THEN 'VALID' ELSE 'EXPIRED' END as status
        FROM annotetreporting.card_cache
        WHERE card_type = 'insights'
        ORDER BY created_at DESC
        LIMIT 20
      `);

      console.log("\n=== INSIGHTS CACHE ENTRIES ===");
      if (result.rows.length === 0) {
        console.log("❌ No insights cache entries found!");
        console.log("\nPossible reasons:");
        console.log("  1. Cache set is failing (check server logs for errors)");
        console.log("  2. Cache was cleared recently");
        console.log("  3. No /v1/insights requests have been made");
      } else {
        for (const row of result.rows) {
          const isExpired = row.status === 'EXPIRED';
          const statusIcon = isExpired ? '⚠️' : '✅';
          console.log(`\n${statusIcon} Entry: ${row.card_type}:${row.project_name}:${row.platform}:${row.time_period}`);
          console.log(`   Created: ${row.created_at}`);
          console.log(`   Expires: ${row.expires_at} ${isExpired ? '(EXPIRED)' : ''}`);
          console.log(`   Hits: ${row.hit_count}`);
          console.log(`   Data size: ${row.data_size} bytes`);
        }
      }
      console.log(`\nTotal entries: ${result.rows.length}`);

      // Check for valid (non-expired) entries
      const validResult = await client.query(`
        SELECT COUNT(*) as count
        FROM annotetreporting.card_cache
        WHERE card_type = 'insights' AND expires_at > NOW()
      `);
      console.log(`Valid (non-expired) entries: ${validResult.rows[0].count}`);

      // Show cache stats by project
      const statsResult = await client.query(`
        SELECT project_name, COUNT(*) as entries, SUM(hit_count) as total_hits
        FROM annotetreporting.card_cache
        WHERE card_type = 'insights' AND expires_at > NOW()
        GROUP BY project_name
        ORDER BY entries DESC
      `);
      if (statsResult.rows.length > 0) {
        console.log("\n=== CACHE STATS BY PROJECT ===");
        for (const row of statsResult.rows) {
          console.log(`  ${row.project_name}: ${row.entries} entries, ${row.total_hits} hits`);
        }
      }

      console.log("\n" + "=".repeat(60));

    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

checkInsightsCache().catch((err) => {
  console.error("❌ Error checking insights cache:", err.message);
  process.exit(1);
});
