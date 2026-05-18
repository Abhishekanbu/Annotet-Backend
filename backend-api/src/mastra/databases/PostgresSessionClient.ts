import { Pool, type PoolClient } from "pg";
import { PostgresBaseClient } from "./PostgresBaseClient";
import type { DatabaseFeedback, FeedbackData, FeedbackAnalytics } from "./types/feedback.types";
import {
  encodeFeedback,
  decodeFeedback,
  createFeedback,
  sanitizeFeedbackText,
} from "./utils/feedback.utils";
import {
  calculateCombinedSimilarity,
  initializeSemanticSimilarity,
} from "../utils/semantic-similarity";

export interface SingleUserSession {
  id: string;
  session_id: string;
  user_email: string;
  conversation_id: string;
  question: string;
  answer?: string;
  created_at?: Date;
  feedback?: DatabaseFeedback;  // Changed from number to support JSON
  processing_time_ms?: number;
  session_expire_ts: Date;
  metadata?: any;
}

/**
 * Cross-session semantic feedback match result
 * Used for finding similar feedback across ALL users
 *
 * Privacy: user_email and created_at are STRIPPED before passing to LLM
 * Only {question, answer, feedback_text, similarity_score, feedback_type} reach the workflow
 */
export interface SemanticFeedbackMatch {
  question: string;
  answer: string;
  feedback_text: string | null;
  user_email: string;
  created_at: Date;
  similarity_score: number;
  feedback_type: 'positive' | 'negative';  // Distinguish polarity for separate prompt sections
}

/**
 * Lightweight conversation list item (no messages)
 * Used for sidebar/list view - fetches only metadata
 */
export interface ConversationListItem {
  conversation_id: string;
  name: string;
  message_count: number;
  first_activity: Date;
  last_activity: Date;
}

export class PostgresSessionClient extends PostgresBaseClient {
  private tableName: string;

  constructor(tableName: string) {
    super();
    this.tableName = this.validateTableName(tableName);
    console.log("PostgresSessionClient initialized for table:", this.tableName);
  }

  async insertSession(data: SingleUserSession): Promise<SingleUserSession> {
    // BYPASS MODE 1: Special conversation_id values skip storage
    // User requirement: "session_test" AND "default_conversation" are both bypass modes
    if (data.conversation_id === "session_test" || data.conversation_id === "default_conversation") {
      console.log(`[insertSession] Bypass mode (conversation_id: ${data.conversation_id}) - skipping storage`);
      return data;  // Return data without saving to database
    }

    // BYPASS MODE 2: Special session_id also skips (legacy compatibility)
    // Keep this for backward compatibility with code that checks session_id
    if (data.session_id === "session_test") {
      console.log(`[insertSession] Bypass mode (session_id: ${data.session_id}) - skipping storage`);
      return data;  // Return data without saving to database
    }

    const query = `
            INSERT INTO ${this.tableName} (
                id,
                session_id,
                user_email,
                conversation_id,
                question,
                answer,
                feedback,
                session_expire_ts,
                metadata
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
            RETURNING *;
        `;
    const values = [
      data.id,
      data.session_id,
      data.user_email,
      data.conversation_id,
      data.question,
      data.answer,
      data.feedback,
      data.session_expire_ts,
      data.metadata,
    ];

    const pool = await this.getPGPool();
    const client = await pool.connect();
    try {
      const result = await client.query(query, values);
      return result.rows[0];
    } catch (error) {
      console.error("Error inserting session data", error);
      throw error;
    } finally {
      client.release();
    }
  }

  async getConversations(
    user_email: string,
    conversation_id: string,
    limit: number = 4,
  ): Promise<SingleUserSession[] | null> {
    // BYPASS MODE: Special conversation_id values skip retrieval
    // User requirement: Both "session_test" AND "default_conversation" are bypass modes
    if (conversation_id === "session_test" || conversation_id === "default_conversation") {
      console.log(`[getConversations] Bypass mode (${conversation_id}) - returning empty history`);
      return null;  // No history for bypass modes
    }

    const query = `
            SELECT * FROM ${this.tableName}
            WHERE user_email = $1 AND conversation_id = $2
            ORDER BY created_at DESC
            LIMIT $3;
        `;
    const values = [user_email, conversation_id, limit];

    const pool = await this.getPGPool();
    const client = await pool.connect();
    try {
      const result = await client.query(query, values);
      if (result.rows.length === 0) {
        return null;
      }
      //console.log("=> Type of Tool Data: ", typeof result.rows[0].metadata)
      //console.log("=> Retrieved conversations:", JSON.stringify(result.rows[0].metadata, null, 2));

      // Decode feedback from metadata.feedback (JSONB) or fallback to feedback column (smallint)
      return result.rows.map((row) => {
        // Priority 1: Check metadata.feedback (new format with full details)
        if (row.metadata && row.metadata.feedback) {
          return {
            ...row,
            feedback: row.metadata.feedback,  // Already a FeedbackData object
          };
        }

        // Priority 2: Fallback to feedback column (legacy integer or null)
        const validatedFeedback = decodeFeedback(row.feedback);
        return {
          ...row,
          feedback: validatedFeedback.isValid ? validatedFeedback.data : undefined,
        };
      });
    } catch (error) {
      console.error("Error retrieving conversations", error);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Update feedback for a specific message
   *
   * IMPLEMENTATION: Stores feedback in metadata.feedback (JSONB)
   * Also updates feedback column (smallint) with score for quick filtering
   *
   * @param messageId - UUID of the message
   * @param score - Feedback score (-1, 0, 1)
   * @param text - Optional feedback text
   * @param userEmail - Optional user email
   * @returns Updated session data
   */
  async updateFeedback(
    messageId: string,
    score: number,
    text?: string,
    userEmail?: string
  ): Promise<SingleUserSession> {
    try {
      // Validate and create feedback object
      const feedbackData = createFeedback(
        score,
        text ? sanitizeFeedbackText(text) : undefined,
        userEmail
      );

      // Get existing row to preserve metadata
      const pool = await this.getPGPool();
      const client = await pool.connect();
      try {
        // START TRANSACTION (prevents race conditions)
        await client.query('BEGIN');

        // SELECT FOR UPDATE (locks row until transaction completes)
        const selectQuery = `SELECT metadata, question FROM ${this.tableName} WHERE id = $1 FOR UPDATE`;
        const selectResult = await client.query(selectQuery, [messageId]);

        if (selectResult.rows.length === 0) {
          await client.query('ROLLBACK');
          throw new Error(`Message ID ${messageId} not found`);
        }

        const currentMetadata = selectResult.rows[0].metadata || {};
        const userQuestion = selectResult.rows[0].question || "";

        // OPTIMIZATION: Reuse metadata from session if already extracted (Issue #4)
        // Only extract if metadata doesn't exist (backward compatibility for old sessions)
        let projects = currentMetadata.projects;
        let time_period = currentMetadata.time_period;

        if (!projects || !time_period) {
          // Metadata not cached in session - extract fresh (10-50ms overhead)
          // BUG #7 FIX: Add timeout to metadata extraction to prevent long lock holds
          console.log("[PostgresSessionClient] Metadata not cached, extracting from question (FOR UPDATE lock held)");
          try {
            const { extractMetadataFromQuestion } = await import("../utils/semantic-similarity");

            // BUG #7 FIX: Wrap extraction in timeout to prevent indefinite lock hold
            let timeoutId: NodeJS.Timeout | null = null;
            const extractionPromise = extractMetadataFromQuestion(userQuestion);  // Auto-detects path with multi-path fallback
            const timeoutPromise = new Promise<never>((_, reject) => {
              timeoutId = setTimeout(() => reject(new Error("Metadata extraction timeout (5s)")), 5000);
            });

            const metadata = await Promise.race([extractionPromise, timeoutPromise]);

            // BUG #7 FIX: Clear timeout to prevent memory leak
            if (timeoutId) clearTimeout(timeoutId);

            projects = metadata.projects;
            time_period = metadata.time_period;
            console.log("[PostgresSessionClient] Metadata extraction completed within timeout");
          } catch (error) {
            console.error("[PostgresSessionClient] Failed to extract metadata for feedback (fallback to empty):", error);
            // BUG #7 FIX: Fallback to empty metadata on timeout/error (prevents transaction abort)
            projects = [];
            time_period = "NA";
          }
        } else {
          // Reused cached metadata (0ms - optimal path!)
          console.log(`[PostgresSessionClient] Reused cached metadata: projects=${JSON.stringify(projects)}, time=${time_period}`);
        }

        // Enrich feedback data with context metadata
        const enrichedFeedbackData = {
          ...feedbackData,
          projects: projects,       // Reused or freshly extracted
          time_period: time_period, // Reused or freshly extracted
        };

        // Update metadata with enriched feedback
        const updatedMetadata = {
          ...currentMetadata,
          feedback: enrichedFeedbackData
        };

        // Update both feedback column (smallint) and metadata (JSONB)
        const updateQuery = `
          UPDATE ${this.tableName}
          SET feedback = $1,
              metadata = $2
          WHERE id = $3
          RETURNING *;
        `;

        const result = await client.query(updateQuery, [
          score,  // Store score in smallint column
          updatedMetadata,  // Store full data in metadata.feedback (pg driver handles JSONB conversion)
          messageId
        ]);

        // SYNC VALIDATION: Verify feedback column matches metadata.feedback_score
        const storedScore = result.rows[0].feedback;
        const metadataScore = result.rows[0].metadata?.feedback?.feedback_score;

        if (storedScore !== metadataScore) {
          console.error(`[PostgresSessionClient] SYNC ERROR: column=${storedScore}, metadata=${metadataScore}`);

          // Auto-heal: use metadata as source of truth
          await client.query(
            `UPDATE ${this.tableName} SET feedback = $1 WHERE id = $2`,
            [metadataScore, messageId]
          );

          result.rows[0].feedback = metadataScore; // Fix return value
          console.log(`[PostgresSessionClient] Healed sync issue for message ${messageId}`);
        }

        // COMMIT TRANSACTION
        await client.query('COMMIT');

        console.log(`[PostgresSessionClient] Feedback updated: ${messageId} (score: ${score})`);
        return result.rows[0];
      } catch (error) {
        // ROLLBACK on any error
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    } catch (error) {
      const err = error as any;
      console.error("[PostgresSessionClient] Error updating feedback:", {
        error: err?.message?.replace(/annotetreporting\.\w+/g, '[TABLE]')?.substring(0, 200),
        type: err?.constructor?.name
      });
      throw error;
    }
  }

  /**
   * Get all feedback records for a user
   *
   * @param userEmail - User email
   * @param limit - Maximum number of records (default: 50)
   * @returns Array of sessions with feedback
   */
  async getFeedbackByUser(
    userEmail: string,
    limit: number = 50
  ): Promise<SingleUserSession[]> {
    const query = `
      SELECT id, session_id, user_email, question, answer, feedback, created_at, metadata
      FROM ${this.tableName}
      WHERE user_email = $1
        AND feedback IS NOT NULL
      ORDER BY created_at DESC
      LIMIT $2;
    `;

    const pool = await this.getPGPool();
    const client = await pool.connect();
    try {
      const result = await client.query(query, [userEmail, limit]);

      // Decode feedback from metadata.feedback (JSONB) or fallback to feedback column (smallint)
      return result.rows.map((row) => {
        // Priority 1: Check metadata.feedback (new format with text)
        if (row.metadata && row.metadata.feedback) {
          return {
            ...row,
            feedback: row.metadata.feedback,
          };
        }

        // Priority 2: Fallback to feedback column (legacy integer)
        const validatedFeedback = decodeFeedback(row.feedback);
        return {
          ...row,
          feedback: validatedFeedback.isValid ? validatedFeedback.data : row.feedback,
        };
      });
    } catch (error) {
      const err = error as any;
      console.error("[PostgresSessionClient] Error retrieving user feedback:", {
        error: err?.message?.replace(/annotetreporting\.\w+/g, '[TABLE]')?.substring(0, 200),
        type: err?.constructor?.name
      });
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Get feedback analytics for a time period
   *
   * Uses hybrid storage: feedback column (smallint) for scores, metadata for text
   *
   * @param days - Number of days to analyze (default: 30)
   * @returns Aggregated feedback statistics
   */
  async getFeedbackAnalytics(days: number = 30): Promise<FeedbackAnalytics> {
    /**
     * Analytics Query Scope:
     * - Only counts messages with feedback (excludes feedback=NULL)
     * - feedback=NULL represents legacy data from before feedback feature
     * - feedback=0 represents "no feedback yet" for new messages
     * - Time range based on created_at (message creation time)
     */
    const query = `
      SELECT
        COUNT(*) as total_count,
        COUNT(*) FILTER (WHERE feedback = 1 OR (metadata->'feedback'->>'feedback_score')::int = 1) as positive_count,
        COUNT(*) FILTER (WHERE feedback = -1 OR (metadata->'feedback'->>'feedback_score')::int = -1) as negative_count,
        COUNT(*) FILTER (WHERE feedback = 0 OR (metadata->'feedback'->>'feedback_score')::int = 0) as neutral_count,
        COUNT(*) FILTER (WHERE metadata->'feedback'->>'feedback_text' IS NOT NULL) as with_text_count,
        MIN(created_at) as date_range_start,
        MAX(created_at) as date_range_end
      FROM ${this.tableName}
      WHERE created_at >= NOW() - make_interval(days => $1)
        AND (feedback IS NOT NULL OR metadata->'feedback' IS NOT NULL);
    `;

    const pool = await this.getPGPool();
    const client = await pool.connect();
    try {
      const result = await client.query(query, [days]);
      const row = result.rows[0] || {
        total_count: 0,
        positive_count: 0,
        negative_count: 0,
        neutral_count: 0,
        with_text_count: 0,
      };

      const totalCount = parseInt(row.total_count) || 0;
      const positiveCount = parseInt(row.positive_count) || 0;
      const negativeCount = parseInt(row.negative_count) || 0;

      return {
        total_count: totalCount,
        positive_count: positiveCount,
        negative_count: negativeCount,
        neutral_count: parseInt(row.neutral_count) || 0,
        positive_percentage: totalCount > 0 ? (positiveCount / totalCount) * 100 : 0,
        negative_percentage: totalCount > 0 ? (negativeCount / totalCount) * 100 : 0,
        with_text_count: parseInt(row.with_text_count) || 0,
        date_range_start: row.date_range_start,
        date_range_end: row.date_range_end,
      };
    } catch (error) {
      const err = error as any;
      console.error("[PostgresSessionClient] Error fetching feedback analytics:", {
        error: err?.message?.replace(/annotetreporting\.\w+/g, '[TABLE]')?.substring(0, 200),
        type: err?.constructor?.name
      });
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Get the most recent negative feedback in a session
   *
   * OPTIMIZED: Single SQL query with WHERE filter (fetches only 1 row)
   * Checks both feedback column (smallint) and metadata.feedback (JSONB) for negative scores
   *
   * @param sessionId - Session ID
   * @param userEmail - User email
   * @returns Most recent negative feedback record, or null if none
   */
  async getLastNegativeFeedbackInSession(
    sessionId: string,
    userEmail: string
  ): Promise<SingleUserSession | null> {
    // OPTIMIZED: Single query with WHERE filter instead of fetching 20 rows + JS filtering
    const query = `
      SELECT *
      FROM ${this.tableName}
      WHERE session_id = $1
        AND user_email = $2
        AND (
          feedback = -1
          OR (metadata->'feedback'->>'feedback_score')::int = -1
        )
      ORDER BY created_at DESC
      LIMIT 1;
    `;

    const pool = await this.getPGPool();
    const client = await pool.connect();
    try {
      const result = await client.query(query, [sessionId, userEmail]);

      if (result.rows.length === 0) {
        return null;
      }

      const row = result.rows[0];

      // Parse feedback from metadata first (priority), fallback to column
      if (row.metadata && row.metadata.feedback) {
        return {
          ...row,
          feedback: row.metadata.feedback,
        };
      }

      const validatedFeedback = decodeFeedback(row.feedback);
      return {
        ...row,
        feedback: validatedFeedback.isValid ? validatedFeedback.data : row.feedback,
      };
    } catch (error) {
      const err = error as any;
      console.error("[PostgresSessionClient] Error fetching last negative feedback:", {
        error: err?.message?.replace(/annotetreporting\.\w+/g, '[TABLE]')?.substring(0, 200),
        type: err?.constructor?.name
      });
      return null;
    } finally {
      client.release();
    }
  }

  /**
   * Get a single session message by ID (including metadata)
   * Used for retrieving cache_entry_id during feedback invalidation
   * @param messageId - Message UUID from user_sessions.id
   * @returns Session message data with metadata
   */
  async getSessionMessage(messageId: string): Promise<{
    id: string;
    question: string;
    answer: string | null;
    session_id: string;
    metadata: any;
  } | null> {
    try {
      const pool = await this.getPGPool();
      const client = await pool.connect();

      try {
        const result = await client.query(
          `SELECT id, question, answer, session_id, metadata
           FROM ${this.tableName}
           WHERE id = $1`,
          [messageId]
        );

        if (result.rows.length === 0) {
          return null;
        }

        return result.rows[0];
      } finally {
        client.release();
      }
    } catch (error) {
      console.error('[PostgresSessionClient] Error fetching session message:', error);
      return null;
    }
  }

  /**
   * Get all negative feedback for clustering and analytics
   * Used by bad-reviews API and quality-metrics API
   *
   * @param days - Time window in days (default: 30)
   * @returns Array of negative feedback records
   */
  async getNegativeFeedback(days: number = 30): Promise<Array<{
    id: string;
    question: string;
    answer: string;
    feedback_text: string | null;
    created_at: Date;
    user_email: string;
    project_names?: string[];  // OPTIMIZATION: Reuse cached project names from chat request
    time_period?: string;       // OPTIMIZATION: Reuse cached time period from chat request
  }>> {
    const query = `
      SELECT id, question, answer, feedback, metadata, created_at, user_email
      FROM ${this.tableName}
      WHERE (feedback = -1 OR (metadata->'feedback'->>'feedback_score')::int = -1)
        AND created_at >= NOW() - make_interval(days => $1)
      ORDER BY created_at DESC;
    `;

    const pool = await this.getPGPool();
    const client = await pool.connect();
    try {
      const result = await client.query(query, [days]);

      return result.rows.map((row) => ({
        id: row.id,
        question: row.question,
        answer: row.answer || "",
        feedback_text: row.metadata?.feedback?.feedback_text || null,
        created_at: row.created_at,
        user_email: row.user_email,
        // OPTIMIZATION: Reuse cached metadata from chat request (avoids redundant extraction)
        project_names: row.metadata?.project_names || undefined,
        time_period: row.metadata?.time_period || undefined,
      }));
    } catch (error) {
      const err = error as any;
      console.error("[PostgresSessionClient] Error fetching negative feedback:", {
        error: err?.message?.replace(/annotetreporting\.\w+/g, '[TABLE]')?.substring(0, 200),
        type: err?.constructor?.name
      });
      return [];
    } finally {
      client.release();
    }
  }

  /**
   * Get feedback statistics for a time period
   * Returns counts of positive and negative feedback
   *
   * @param days - Time window in days (default: 30)
   * @returns Object with positive and negative feedback counts
   */
  async getFeedbackStats(days: number = 30): Promise<{
    positive: number;
    negative: number;
  }> {
    const query = `
      SELECT
        COUNT(*) FILTER (WHERE feedback = 1 OR (metadata->'feedback'->>'feedback_score')::int = 1) as positive,
        COUNT(*) FILTER (WHERE feedback = -1 OR (metadata->'feedback'->>'feedback_score')::int = -1) as negative
      FROM ${this.tableName}
      WHERE created_at >= NOW() - make_interval(days => $1)
        AND (feedback IS NOT NULL OR metadata->'feedback'->>'feedback_score' IS NOT NULL);
    `;

    const pool = await this.getPGPool();
    const client = await pool.connect();
    try {
      const result = await client.query(query, [days]);

      const row = result.rows[0];
      return {
        positive: parseInt(row?.positive || '0', 10),
        negative: parseInt(row?.negative || '0', 10),
      };
    } catch (error) {
      const err = error as any;
      console.error("[PostgresSessionClient] Error fetching feedback stats:", {
        error: err?.message?.replace(/annotetreporting\.\w+/g, '[TABLE]')?.substring(0, 200),
        type: err?.constructor?.name
      });
      return { positive: 0, negative: 0 };
    } finally {
      client.release();
    }
  }

  /**
   * Get semantically similar negative feedback from ALL users in last N days
   *
   * CROSS-SESSION: Ignores session_id and user_email boundaries
   * SEMANTIC: Uses word-based similarity (calculateCombinedSimilarity) not exact match
   *
   * Use Case: When User B asks "CMDM latency", find User A's thumbs-down on
   * "CMDM performance" from weeks ago and learn from that mistake.
   *
   * @param currentQuestion - User's current question
   * @param options.days - Time window (default: 30)
   * @param options.limit - Max results (default: 2)
   * @param options.minSimilarity - Threshold (default: 0.35)
   * @returns Array of similar negative feedbacks sorted by similarity
   */
  async getSemanticNegativeFeedback(
    currentQuestion: string,
    options?: {
      days?: number;
      limit?: number;
      minSimilarity?: number;
      projectNames?: string[];  // BUG #8 FIX: Add project scoping
    }
  ): Promise<SemanticFeedbackMatch[]> {
    const { days = 30, limit = 2, minSimilarity = 0.25, projectNames = [] } = options || {};

    try {
      // Initialize semantic similarity (loads project mapping if not loaded)
      await initializeSemanticSimilarity();

      // Step 1: Query negative feedback from last N days
      // BUG #8 FIX: Add project filtering to prevent cross-project pollution
      let query: string;
      let queryParams: any[];

      if (projectNames.length > 0) {
        // Project-scoped query: Only get feedback from same project(s)
        query = `
          SELECT id, question, answer, feedback, metadata, created_at, user_email
          FROM ${this.tableName}
          WHERE (feedback = -1 OR (metadata->'feedback'->>'feedback_score')::int = -1)
            AND created_at >= NOW() - make_interval(days => $1)
            AND answer IS NOT NULL
            AND answer != ''
            AND metadata->'project_names' ?| $2
          ORDER BY created_at DESC
          LIMIT 100;
        `;
        queryParams = [days, projectNames];
        console.log(`[SemanticFeedback] BUG #8 FIX: Filtering negative feedback by projects: [${projectNames.join(', ')}]`);
      } else {
        // Generic query (no projects specified): Get all negative feedback
        // This maintains backward compatibility for generic questions
        query = `
          SELECT id, question, answer, feedback, metadata, created_at, user_email
          FROM ${this.tableName}
          WHERE (feedback = -1 OR (metadata->'feedback'->>'feedback_score')::int = -1)
            AND created_at >= NOW() - make_interval(days => $1)
            AND answer IS NOT NULL
            AND answer != ''
          ORDER BY created_at DESC
          LIMIT 100;
        `;
        queryParams = [days];
        console.log(`[SemanticFeedback] No project filter - retrieving all negative feedback (generic query)`);
      }

      const pool = await this.getPGPool();
      const client = await pool.connect();

      try {
        const result = await client.query(query, queryParams);

        if (result.rows.length === 0) {
          return [];
        }

        console.log(`[SemanticFeedback] Found ${result.rows.length} negative feedbacks in last ${days} days`);

        // Step 2: Calculate similarity for each candidate
        const matches: SemanticFeedbackMatch[] = [];

        for (const row of result.rows) {
          const similarity = calculateCombinedSimilarity(
            currentQuestion,
            row.question
          );

          if (similarity.score >= minSimilarity) {
            matches.push({
              question: row.question,
              answer: row.answer || "",
              feedback_text: row.metadata?.feedback?.feedback_text || null,
              user_email: row.user_email,
              created_at: row.created_at,
              similarity_score: similarity.score,
              feedback_type: 'negative',  // Mark as negative feedback
            });
          }
        }

        // Step 3: Sort by similarity (highest first) and limit
        const sortedMatches = matches
          .sort((a, b) => b.similarity_score - a.similarity_score)
          .slice(0, limit);

        if (sortedMatches.length > 0) {
          console.log(`[SemanticFeedback] Found ${sortedMatches.length} similar negative feedbacks (threshold: ${minSimilarity})`);
          sortedMatches.forEach((m, i) => {
            console.log(`  ${i + 1}. "${m.question.substring(0, 50)}..." (score: ${(m.similarity_score * 100).toFixed(1)}%)`);
          });
        }

        return sortedMatches;
      } finally {
        client.release();
      }
    } catch (error) {
      const err = error as any;
      console.error("[PostgresSessionClient] Error in getSemanticNegativeFeedback:", {
        error: err?.message?.substring(0, 200),
        type: err?.constructor?.name
      });
      return [];
    }
  }

  /**
   * Get negative feedback using Milvus vector search (FASTER PATH)
   *
   * Uses pre-computed embedding from cache check to find similar
   * cached questions in Milvus, then looks up their feedback via cache_entry_id.
   *
   * Performance: O(log n) Milvus search + O(k) PostgreSQL lookup
   * vs O(n) word-based similarity in getSemanticNegativeFeedback()
   *
   * Falls back to word-based similarity for:
   * - Questions not in Milvus cache
   * - When Milvus client is unavailable
   * - On any Milvus error (fail-safe)
   *
   * @param currentQuestion - User's question (for fallback)
   * @param questionEmbedding - Pre-computed embedding from cache check
   * @param milvusClient - Milvus client for vector search
   * @param options - Search options (days, limit, minSimilarity)
   * @returns Array of negative feedbacks for similar cached questions
   */
  async getSemanticNegativeFeedbackViaMilvus(
    currentQuestion: string,
    questionEmbedding: number[] | null,
    milvusClient: any,  // MilvusCacherClient (avoid circular import)
    options?: {
      days?: number;
      limit?: number;
      minSimilarity?: number;
      projectNames?: string[];  // BUG #8 FIX: Add project scoping
    }
  ): Promise<SemanticFeedbackMatch[]> {
    const { days = 30, limit = 2, minSimilarity = 0.25, projectNames = [] } = options || {};

    // PATH 1: If we have embedding + Milvus, use vector search for speed
    if (questionEmbedding && milvusClient?.client && milvusClient?.collectionName) {
      try {
        console.log(`[SemanticFeedback] Using Milvus path for feedback lookup`);

        // Search Milvus for similar cached questions
        const searchResults = await milvusClient.client.search({
          collection_name: milvusClient.collectionName,
          vector: questionEmbedding,
          top_k: 20,  // Get more candidates for filtering
          output_fields: ["id", "user_question"],
        });

        // Get IDs that scored above threshold
        const similarCacheIds = searchResults.results
          .filter((r: any) => r.score >= minSimilarity)
          .map((r: any) => r.id);

        if (similarCacheIds.length > 0) {
          // Query PostgreSQL for feedbacks linked to these cache entries
          // BUG #8 FIX: Add project filtering to Milvus path as well
          let query: string;
          let queryParams: any[];

          if (projectNames.length > 0) {
            query = `
              SELECT id, question, answer, feedback, metadata, created_at, user_email
              FROM ${this.tableName}
              WHERE metadata->>'cache_entry_id' = ANY($1)
                AND (feedback = -1 OR (metadata->'feedback'->>'feedback_score')::int = -1)
                AND created_at >= NOW() - make_interval(days => $2)
                AND metadata->'project_names' ?| $3
              ORDER BY created_at DESC
              LIMIT $4;
            `;
            queryParams = [similarCacheIds, days, projectNames, limit];
          } else {
            query = `
              SELECT id, question, answer, feedback, metadata, created_at, user_email
              FROM ${this.tableName}
              WHERE metadata->>'cache_entry_id' = ANY($1)
                AND (feedback = -1 OR (metadata->'feedback'->>'feedback_score')::int = -1)
                AND created_at >= NOW() - make_interval(days => $2)
              ORDER BY created_at DESC
              LIMIT $3;
            `;
            queryParams = [similarCacheIds, days, limit];
          }

          const pool = await this.getPGPool();
          const client = await pool.connect();
          try {
            const result = await client.query(query, queryParams);

            if (result.rows.length > 0) {
              console.log(`[SemanticFeedback] Milvus path: Found ${result.rows.length} negative feedbacks via cache_entry_id`);
              return result.rows.map(row => ({
                question: row.question,
                answer: row.answer || "",
                feedback_text: row.metadata?.feedback?.feedback_text || null,
                user_email: row.user_email,
                created_at: row.created_at,
                similarity_score: 1.0,  // Already filtered by Milvus similarity
                feedback_type: 'negative' as const,
              }));
            }
          } finally {
            client.release();
          }
        }

        // If Milvus found similar questions but no feedback, still try word-based
        // (there might be feedback for questions not linked to cache)
        console.log(`[SemanticFeedback] Milvus path: No cached feedback found, falling back to word-based`);
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        console.warn(`[SemanticFeedback] Milvus lookup failed (${errorMsg}), falling back to word-based`);
        // Fall through to word-based (fail-safe)
      }
    } else {
      console.log(`[SemanticFeedback] No embedding or Milvus client, using word-based fallback`);
    }

    // PATH 2: Fallback to existing word-based similarity
    // BUG #8 FIX: Pass projectNames to fallback for project scoping
    return this.getSemanticNegativeFeedback(currentQuestion, { days, limit, minSimilarity, projectNames });
  }

  /**
   * Get semantically similar POSITIVE feedback from last N days
   *
   * PROJECT-SCOPED: Only matches feedback from same project(s)
   * This ensures CMDM positive feedback only helps CMDM queries.
   *
   * Use Case: When User B asks "CMDM latency", find User A's thumbs-up on
   * "CMDM performance" from weeks ago and reinforce that answer pattern.
   *
   * @param currentQuestion - User's current question
   * @param options.days - Time window (default: 30)
   * @param options.limit - Max results (default: 1 for 2:1 negative:positive ratio)
   * @param options.minSimilarity - Threshold (default: 0.25 - standardized with negative)
   * @param options.projectNames - Required: Project names for scoping
   * @returns Array of similar positive feedbacks sorted by similarity
   */
  async getSemanticPositiveFeedback(
    currentQuestion: string,
    options?: {
      days?: number;
      limit?: number;
      minSimilarity?: number;
      projectNames?: string[];
    }
  ): Promise<SemanticFeedbackMatch[]> {
    const { days = 30, limit = 1, minSimilarity = 0.25, projectNames = [] } = options || {};  // Standardized to 0.25

    // Project scoping required for positive feedback (prevents cross-project pollution)
    if (projectNames.length === 0) {
      console.log(`[SemanticFeedback] No project names provided, skipping positive feedback lookup`);
      return [];
    }

    try {
      // Initialize semantic similarity (loads project mapping if not loaded)
      await initializeSemanticSimilarity();

      // Step 1: Query POSITIVE feedback from last N days with project scope
      // Uses JSONB contains operator to check if any project_name matches
      const query = `
        SELECT id, question, answer, feedback, metadata, created_at, user_email
        FROM ${this.tableName}
        WHERE (feedback = 1 OR (metadata->'feedback'->>'feedback_score')::int = 1)
          AND created_at >= NOW() - make_interval(days => $1)
          AND answer IS NOT NULL
          AND answer != ''
          AND metadata->'project_names' ?| $2
        ORDER BY created_at DESC
        LIMIT 100;
      `;

      const pool = await this.getPGPool();
      const client = await pool.connect();

      try {
        const result = await client.query(query, [days, projectNames]);

        if (result.rows.length === 0) {
          console.log(`[SemanticFeedback] No positive feedbacks found for projects: ${projectNames.join(', ')}`);
          return [];
        }

        console.log(`[SemanticFeedback] Found ${result.rows.length} positive feedbacks in last ${days} days for projects: ${projectNames.join(', ')}`);

        // Step 2: Calculate similarity for each candidate
        const matches: SemanticFeedbackMatch[] = [];

        for (const row of result.rows) {
          const similarity = calculateCombinedSimilarity(
            currentQuestion,
            row.question
          );

          if (similarity.score >= minSimilarity) {
            matches.push({
              question: row.question,
              answer: row.answer || "",
              feedback_text: row.metadata?.feedback?.feedback_text || null,
              user_email: row.user_email,
              created_at: row.created_at,
              similarity_score: similarity.score,
              feedback_type: 'positive',  // Mark as positive feedback
            });
          }
        }

        // Step 3: Sort by similarity (highest first) and limit
        const sortedMatches = matches
          .sort((a, b) => b.similarity_score - a.similarity_score)
          .slice(0, limit);

        if (sortedMatches.length > 0) {
          console.log(`[SemanticFeedback] Found ${sortedMatches.length} similar positive feedbacks (threshold: ${minSimilarity})`);
          sortedMatches.forEach((m, i) => {
            console.log(`  ${i + 1}. "${m.question.substring(0, 50)}..." (score: ${(m.similarity_score * 100).toFixed(1)}%)`);
          });
        }

        return sortedMatches;
      } finally {
        client.release();
      }
    } catch (error) {
      const err = error as any;
      console.error("[PostgresSessionClient] Error in getSemanticPositiveFeedback:", {
        error: err?.message?.substring(0, 200),
        type: err?.constructor?.name
      });
      return [];
    }
  }

  /**
   * Get lightweight conversation list (Phase 1: List Mode)
   *
   * Fetches conversation metadata + first question in a SINGLE query (no N+1 problem)
   * Used for sidebar/list view - does NOT fetch message bodies
   *
   * @param userEmail - User's email address
   * @param limit - Maximum conversations to return (default: 20, max: 200)
   * @param cursor - Base64 encoded timestamp for cursor-based pagination
   * @returns Conversations with pagination info, or null on error
   */
  async getConversationListLightweight(
    userEmail: string,
    limit: number = 20,
    cursor?: string
  ): Promise<{
    conversations: Array<{
      conversation_id: string;
      name: string;
      message_count: number;
      first_activity: Date;
      last_activity: Date;
    }>;
    next_cursor: string | null;
    has_more: boolean;
  } | null> {
    // Validate inputs
    if (!userEmail || userEmail.trim() === '') {
      console.error('[getConversationListLightweight] user_email is required');
      return null;
    }

    // Enforce limits
    const safeLimit = Math.min(Math.max(limit, 1), 200);

    // Decode cursor if provided (base64 encoded ISO timestamp)
    let cursorTimestamp: string | null = null;
    if (cursor) {
      try {
        cursorTimestamp = Buffer.from(cursor, 'base64').toString('utf-8');
        // Validate it's a valid ISO timestamp
        if (isNaN(Date.parse(cursorTimestamp))) {
          console.warn('[getConversationListLightweight] Invalid cursor format, ignoring');
          cursorTimestamp = null;
        }
      } catch (e) {
        console.warn('[getConversationListLightweight] Failed to decode cursor, ignoring');
        cursorTimestamp = null;
      }
    }

    try {
      const pool = await this.getPGPool();
      const client = await pool.connect();

      try {
        // Optimized single query using window functions
        // Gets: conversation_id, counts, timestamps, and first real question
        const query = `
          WITH ranked_messages AS (
            SELECT
              conversation_id,
              question,
              metadata,
              created_at,
              -- Rank questions to find the first non-card question
              ROW_NUMBER() OVER (
                PARTITION BY conversation_id
                ORDER BY created_at ASC
              ) as rn,
              -- Aggregate counts and timestamps
              COUNT(*) OVER (PARTITION BY conversation_id) as message_count,
              MIN(created_at) OVER (PARTITION BY conversation_id) as first_activity,
              MAX(created_at) OVER (PARTITION BY conversation_id) as last_activity
            FROM ${this.tableName}
            WHERE user_email = $1
              AND conversation_id NOT IN ('session_test', 'default_conversation')
          ),
          conversation_summary AS (
            SELECT DISTINCT ON (conversation_id)
              conversation_id,
              message_count,
              first_activity,
              last_activity,
              -- Get first non-placeholder question as name
              CASE
                WHEN question NOT LIKE 'Card generation:%' AND LENGTH(TRIM(question)) >= 3
                THEN question
                ELSE NULL
              END as first_question,
              -- Fallback: extract from card metadata
              metadata->'cards'->0 as first_card
            FROM ranked_messages
            WHERE rn = 1
          ),
          named_conversations AS (
            SELECT
              conversation_id,
              message_count,
              first_activity,
              last_activity,
              COALESCE(
                first_question,
                CASE
                  WHEN first_card IS NOT NULL AND first_card->>'cardType' IS NOT NULL
                  THEN CONCAT(first_card->>'cardType', ' metrics for ', COALESCE(first_card->>'projectName', 'project'))
                  ELSE conversation_id
                END
              ) as conversation_name
            FROM conversation_summary
            ${cursorTimestamp ? 'WHERE last_activity < $3' : ''}
            ORDER BY last_activity DESC
            LIMIT $2
          )
          SELECT * FROM named_conversations;
        `;

        const params = cursorTimestamp
          ? [userEmail, safeLimit + 1, cursorTimestamp]  // +1 to check if has_more
          : [userEmail, safeLimit + 1];

        const result = await client.query(query, params);

        // Check if there are more results
        const hasMore = result.rows.length > safeLimit;
        const conversations = hasMore ? result.rows.slice(0, safeLimit) : result.rows;

        // Generate next_cursor from last item's last_activity
        let nextCursor: string | null = null;
        if (hasMore && conversations.length > 0) {
          const lastActivity = conversations[conversations.length - 1].last_activity;
          if (lastActivity instanceof Date) {
            nextCursor = Buffer.from(lastActivity.toISOString()).toString('base64');
          } else if (typeof lastActivity === 'string') {
            nextCursor = Buffer.from(lastActivity).toString('base64');
          }
        }

        // Map to response format with name truncation
        const formattedConversations = conversations.map((row: any) => ({
          conversation_id: row.conversation_id,
          name: row.conversation_name && row.conversation_name.length > 100
            ? row.conversation_name.substring(0, 97) + '...'
            : row.conversation_name || row.conversation_id,
          message_count: parseInt(row.message_count) || 0,
          first_activity: row.first_activity instanceof Date ? row.first_activity : new Date(row.first_activity),
          last_activity: row.last_activity instanceof Date ? row.last_activity : new Date(row.last_activity),
        }));

        console.log(`[getConversationListLightweight] Returning ${formattedConversations.length} conversations for user: ${userEmail}, has_more: ${hasMore}`);

        return {
          conversations: formattedConversations,
          next_cursor: nextCursor,
          has_more: hasMore,
        };
      } finally {
        client.release();
      }
    } catch (error) {
      const err = error as any;
      console.error('[getConversationListLightweight] Error:', {
        error: err?.message?.substring(0, 200),
        type: err?.constructor?.name,
        userEmail
      });
      return null;
    }
  }

  /**
   * Get all conversations for a user with pagination
   * Returns conversations grouped by conversation_id with last N messages per conversation
   *
   * @param userEmail - User's email address
   * @param limitPerConversation - Maximum messages to return per conversation (default: 10, max: 50)
   * @returns Array of conversations with metadata and messages, or null on error
   */
  async getAllConversationsForUser(
    userEmail: string,
    limitPerConversation: number = 10
  ): Promise<{
    conversations: Array<{
      conversation_id: string;
      message_count: number;
      first_activity: Date;
      last_activity: Date;
      messages: SingleUserSession[];
    }>;
  } | null> {
    // Validate inputs
    if (!userEmail || userEmail.trim() === '') {
      console.error('[getAllConversationsForUser] user_email is required');
      return null;
    }

    // Enforce max limit
    const safeLimit = Math.min(Math.max(limitPerConversation, 1), 50);

    try {
      const pool = await this.getPGPool();
      const client = await pool.connect();

      try {
        // Step 1: Get all conversation IDs for user with aggregates
        // Filter out bypass mode conversations and expired sessions
        const aggregateQuery = `
          SELECT
            conversation_id,
            COUNT(*) as message_count,
            MIN(created_at) as first_activity,
            MAX(created_at) as last_activity
          FROM ${this.tableName}
          WHERE user_email = $1
            AND conversation_id NOT IN ('session_test', 'default_conversation')
            AND session_expire_ts > NOW()
          GROUP BY conversation_id
          ORDER BY last_activity DESC
        `;

        const aggregateResult = await client.query(aggregateQuery, [userEmail]);

        if (aggregateResult.rows.length === 0) {
          console.log(`[getAllConversationsForUser] No conversations found for user: ${userEmail}`);
          return { conversations: [] };
        }

        console.log(`[getAllConversationsForUser] Found ${aggregateResult.rows.length} conversations for user: ${userEmail}`);

        // Step 2: For each conversation, get last N messages
        const conversations = [];

        for (const row of aggregateResult.rows) {
          const conversationId = row.conversation_id;
          const messageCount = parseInt(row.message_count);
          const firstActivity = row.first_activity;
          const lastActivity = row.last_activity;

          // Reuse existing getConversations() method
          const messages = await this.getConversations(
            userEmail,
            conversationId,
            safeLimit
          );

          if (messages && messages.length > 0) {
            conversations.push({
              conversation_id: conversationId,
              message_count: messageCount,
              first_activity: firstActivity,
              last_activity: lastActivity,
              messages: messages
            });
          }
        }

        console.log(`[getAllConversationsForUser] Returning ${conversations.length} conversations with messages`);

        return { conversations };

      } finally {
        client.release();
      }
    } catch (error) {
      const err = error as any;
      console.error('[getAllConversationsForUser] Error:', {
        error: err?.message?.substring(0, 200),
        type: err?.constructor?.name,
        userEmail
      });
      return null;
    }
  }
}

// Singleton instance for session management
let postgresSessionClientInstance: PostgresSessionClient | null = null;

/**
 * Get the singleton PostgresSessionClient instance
 * Creates the instance on first call, returns cached instance on subsequent calls
 */
export function getPostgresSessionClient(): PostgresSessionClient {
  if (!postgresSessionClientInstance) {
    postgresSessionClientInstance = new PostgresSessionClient("annotetreporting.user_sessions");
  }
  return postgresSessionClientInstance;
}
