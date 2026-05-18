import { Pool } from "pg";
import * as dotenv from "dotenv";
dotenv.config();

async function check() {
  // ✅ FIX: Create pool inside function to ensure cleanup on early errors
  const pool = new Pool({
    host: process.env.DB_HOST,
    port: parseInt(process.env.DB_PORT || "5432"),
    database: process.env.DB_NAME,
    user: process.env.DATA_DB_USER,
    password: process.env.DATA_DB_PASSWORD,
    ssl: false
  });

  try {
    const client = await pool.connect();

    try {
      const result = await client.query(`
        SELECT column_name
        FROM information_schema.columns
        WHERE table_name = 'vulnerability_findings'
        ORDER BY ordinal_position
      `);
      console.log("Columns in vulnerability_findings table:");
      result.rows.forEach((r: any) => console.log("  - " + r.column_name));
    } finally {
      client.release();
    }
  } finally {
    // ✅ FIX: ALWAYS close pool, even if error before pool.connect()
    await pool.end();
  }
}

check().catch((err) => {
  console.error("❌ Error:", err.message);
  process.exit(1);
});
