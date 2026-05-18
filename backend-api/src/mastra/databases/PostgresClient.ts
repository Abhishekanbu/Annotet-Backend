import { UserCacheSchema } from "../schema";
import { z } from "zod/v4";
import { PostgresBaseClient } from "./PostgresBaseClient";

type UserCache = z.infer<typeof UserCacheSchema>;

export class PostgresClient extends PostgresBaseClient {
  private tableName: string;

  constructor(tableName: string) {
    super();
    this.tableName = this.validateTableName(tableName);
    console.log("PostgresClient initialized for table:", this.tableName);
  }

  async addData(data: UserCache): Promise<any> {
    const {
      id,
      user_question,
      user_answer,
      cache_used,
      ts_last_used,
      ts_epoch_expired,
      ts_epoch_created,
      dt_last_used,
      dt_created,
      cache_answer_id_used,
    } = data;
    const query = `
            INSERT INTO ${this.tableName} (
                id,
                user_question,
                user_answer,
                cache_used,
                ts_last_used,
                ts_epoch_expired,
                ts_epoch_created,
                dt_last_used,
                dt_created,
                cache_answer_id_used
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
            RETURNING *;
        `;
    const values = [
      id,
      user_question,
      user_answer,
      cache_used,
      ts_last_used,
      ts_epoch_expired,
      ts_epoch_created,
      dt_last_used,
      dt_created,
      cache_answer_id_used,
    ];

    const pool = await this.getPGPool();
    const client = await pool.connect();
    try {
      const result = await client.query(query, values);
      return result.rows[0];
    } catch (error) {
      console.error("Error adding data to user_cache", error);
      throw error;
    } finally {
      client.release();
    }
  }

  async getStats(): Promise<{
    total_questions: number;
    cache_hit: number;
    cache_miss: number;
  }> {
    // FIX C1: Corrected SQL syntax - removed trailing comma, fixed subquery alias,
    // handle boolean cache_used with CASE expression
    const query = `
            SELECT total_questions, cache_hit, total_questions - cache_hit AS cache_miss
            FROM (
                SELECT
                    COUNT(DISTINCT id) AS total_questions,
                    COALESCE(SUM(CASE WHEN cache_used THEN 1 ELSE 0 END), 0) AS cache_hit
                FROM ${this.tableName}
            ) AS stats;
        `;
    const pool = await this.getPGPool();
    const client = await pool.connect();
    try {
      const result = await client.query(query);
      // FIX C2: Add bounds check before accessing result.rows[0]
      if (!result.rows || result.rows.length === 0) {
        return { total_questions: 0, cache_hit: 0, cache_miss: 0 };
      }
      const row = result.rows[0];
      return {
        total_questions: parseInt(row.total_questions, 10) || 0,
        cache_hit: parseInt(row.cache_hit, 10) || 0,
        cache_miss: parseInt(row.cache_miss, 10) || 0,
      };
    } catch (error) {
      console.error("Error getting stats from user_cache", error);
      // FIX EDGE CASE #2: Return safe default instead of throwing (prevents metrics endpoint crash)
      return { total_questions: 0, cache_hit: 0, cache_miss: 0 };
    } finally {
      client.release();
    }
  }

  async getRow(id: string): Promise<{ user_answer: string; user_question: string } | null> {
    const query = `SELECT * FROM ${this.tableName} WHERE id = $1;`;

    const pool = await this.getPGPool();
    const client = await pool.connect();
    try {
      const result = await client.query(query, [id]);
      if (result.rows.length > 0) {
        console.log("=> Data from PG: ", result.rows[0]);
        // Return both answer and question for semantic match toolData lookup
        return {
          user_answer: result.rows[0].user_answer,
          user_question: result.rows[0].user_question
        };
      }
      return null;
    } catch (error) {
      // FIX H5: Return null on error for consistency with "not found" case (line 119)
      // Callers already handle null appropriately
      console.error("Error getting row from user_cache", error);
      return null;
    } finally {
      client.release();
    }
  }

  /**
   * Get metadata for a cache entry
   * @param cacheId - Cache entry UUID from user_cache table
   * @returns Metadata object or null
   */
  async getCacheMetadata(cacheId: string): Promise<any | null> {
    try {
      const pool = await this.getPGPool();
      const client = await pool.connect();

      try {
        const result = await client.query(
          `SELECT metadata
           FROM ${this.tableName}
           WHERE id = $1`,
          [cacheId]
        );

        if (result.rows.length === 0) {
          return null;
        }

        return result.rows[0].metadata;
      } finally {
        client.release();
      }
    } catch (error) {
      console.error('[PostgresClient] Error fetching cache metadata:', error);
      return null;
    }
  }

  /**
   * Mark a cache entry as invalidated
   * @param cacheId - Cache entry UUID
   * @param reason - Invalidation reason (e.g., "User provided negative feedback")
   * @param feedbackMessageId - Reference to feedback message UUID (optional)
   * @param feedbackText - User's feedback comment (optional)
   */
  async invalidateCacheEntry(
    cacheId: string,
    reason: string,
    feedbackMessageId?: string,
    feedbackText?: string
  ): Promise<void> {
    try {
      const pool = await this.getPGPool();
      const client = await pool.connect();

      try {
        const invalidationData = {
          invalidated_at: Date.now(),
          invalidation_reason: reason,
          ...(feedbackMessageId && { feedback_message_id: feedbackMessageId }),
          ...(feedbackText && { feedback_text: feedbackText })
        };

        // Use COALESCE to handle NULL metadata (existing entries)
        await client.query(
          `UPDATE ${this.tableName}
           SET metadata = COALESCE(metadata, '{}'::jsonb) || $1::jsonb
           WHERE id = $2`,
          [JSON.stringify(invalidationData), cacheId]
        );

        console.log(`[PostgresClient] ✅ Invalidated cache entry ${cacheId}: ${reason}`);
      } finally {
        client.release();
      }
    } catch (error) {
      console.error('[PostgresClient] ❌ Error invalidating cache entry:', error);
      // Non-critical error - don't throw, just log
    }
  }
}
