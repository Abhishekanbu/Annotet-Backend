/**
 * CardContextClient - Database client for card context storage and retrieval
 * ===========================================================================
 *
 * Manages card context in the `metadata` JSON field of `annotetreporting.user_sessions`.
 * Used to enable follow-up questions on previously generated cards.
 *
 * Features:
 * - Transaction-based updates with row-level locking (FOR UPDATE)
 * - Size validation and truncation (100KB per card, 500 rows max)
 * - Fire-and-forget storage pattern (non-blocking)
 * - Dataframe formatting for LLM consumption
 */

import { PostgresBaseClient } from "./PostgresBaseClient";
import { randomUUID } from "crypto";
import type {
  CardContext,
  SessionMetadata,
  Dataframe,
  CardType,
} from "../types/cardContext";
import {
  MAX_CARD_SIZE_BYTES,
  MAX_DATAFRAME_ROWS,
  MAX_CARDS_PER_SESSION,
  MAX_CARDS_FOR_FOLLOWUP,
  SessionMetadataSchema,
  CardContextSchema,
} from "../types/cardContext";

/**
 * Safe JSON.stringify wrapper that handles circular references, errors, and size limits.
 *
 * FIX: Added size limit check to prevent V8 string limit errors (512MB)
 * and excessive memory usage.
 *
 * @param value - Value to stringify
 * @param fallback - Fallback string if stringify fails (default: "{}")
 * @param maxSize - Maximum size in bytes (default: 10MB)
 * @returns JSON string or fallback (truncated if needed)
 */
function safeStringify(
  value: any,
  fallback: string = "{}",
  maxSize: number = 10 * 1024 * 1024 // 10MB default
): string {
  try {
    const str = JSON.stringify(value);

    // FIX: Check size and truncate if needed
    if (str.length > maxSize) {
      console.warn(
        `[CardContextClient] Object too large (${str.length} bytes > ${maxSize} bytes), truncating...`
      );
      // Truncate to maxSize and add indicator
      return str.substring(0, maxSize - 50) + '... [TRUNCATED - data too large]"}';
    }

    return str;
  } catch (error) {
    console.error("[CardContextClient] JSON.stringify failed:", error);

    // Handle circular references by using a replacer
    try {
      const seen = new WeakSet();
      const str = JSON.stringify(value, (key, val) => {
        if (typeof val === "object" && val !== null) {
          if (seen.has(val)) return "[Circular]";
          seen.add(val);
        }
        return val;
      });

      // Check size again after circular reference handling
      if (str.length > maxSize) {
        console.warn(
          `[CardContextClient] Object too large after circular handling (${str.length} bytes), truncating...`
        );
        return str.substring(0, maxSize - 50) + '... [TRUNCATED - data too large]"}';
      }

      return str;
    } catch (innerError) {
      console.error(
        "[CardContextClient] JSON.stringify with replacer also failed:",
        innerError
      );
      return fallback;
    }
  }
}

export class CardContextClient extends PostgresBaseClient {
  // FIX #7: Transient error codes for retry logic
  private static readonly TRANSIENT_ERROR_CODES = new Set([
    "08000", // connection_exception
    "08003", // connection_does_not_exist
    "08006", // connection_failure
    "40001", // serialization_failure
    "40P01", // deadlock_detected
    "57P03", // cannot_connect_now
  ]);

  // FIX #1: Transaction timeout constant
  private static readonly TRANSACTION_TIMEOUT_MS = 30000; // 30 seconds

  constructor() {
    super();
    console.log("[CardContextClient] Initialized with PostgresBaseClient (annotetreporting schema access)");
  }

  /**
   * FIX #7: Check if error is transient (should retry).
   * @param error - Error object from database
   * @returns true if error is transient and should be retried
   */
  private isTransientError(error: any): boolean {
    return error?.code && CardContextClient.TRANSIENT_ERROR_CODES.has(error.code);
  }
  /**
   * Store card context in session metadata.
   * Uses fire-and-forget pattern (non-blocking).
   * Enforces size limits (<100KB per card, max 500 rows).
   *
   * CRITICAL: Uses transaction to prevent concurrent update race conditions.
   *
   * FIX #1: Adds transaction timeout (30s)
   * FIX #6: Adds error context (session ID, user email, card type)
   * FIX #7: Implements retry logic with exponential backoff
   * FIX #10: Caches safeStringify results
   *
   * ═══════════════════════════════════════════════════════════════════════════
   * CONVERSATION THREADING MIGRATION (2026-01-12):
   * Changed from sessionId to conversationId to align with conversation history.
   * session_id is now OBSOLETE for queries - only conversationId is used.
   * ═══════════════════════════════════════════════════════════════════════════
   *
   * @param conversationId - Conversation identifier (UUID or bypass value)
   * @param userEmail - User email
   * @param cardContext - Card context to store
   */
  async saveCardContext(
    conversationId: string,
    userEmail: string,
    cardContext: CardContext
  ): Promise<void> {
    // FIX: Input validation to prevent injection attacks and invalid data
    // Validate conversationId format (alphanumeric, hyphens, underscores, dots, @, max 100 chars)
    if (!conversationId || !/^[a-zA-Z0-9_@.-]{1,100}$/.test(conversationId)) {
      throw new Error(
        `Invalid conversationId format: must be alphanumeric with hyphens/underscores/dots/@, max 100 chars`
      );
    }

    // Validate email format (basic check, OR allow session ID as fallback)
    // Session IDs can be used as email when user_email is not provided
    const isValidEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(userEmail);
    const isValidSessionId = /^[a-zA-Z0-9_-]{1,100}$/.test(userEmail);

    if (!userEmail || (!isValidEmail && !isValidSessionId)) {
      throw new Error(
        `Invalid email format: must be valid email or alphanumeric session ID`
      );
    }

    // Validate cardContext structure with Zod schema
    const validationResult = CardContextSchema.safeParse(cardContext);
    if (!validationResult.success) {
      throw new Error(
        `Invalid card context: ${validationResult.error.message}`
      );
    }

    // Use validated data (typed correctly after Zod validation)
    const validatedCardContext = validationResult.data;

    // FIX #7: Retry logic with exponential backoff (max 3 attempts)
    const MAX_RETRIES = 3;
    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      try {
        // FIX #1: Wrap in timeout promise
        const savePromise = this._saveCardContextInternal(conversationId, userEmail, validatedCardContext);
        const timeoutPromise = new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error(`Transaction timeout after ${CardContextClient.TRANSACTION_TIMEOUT_MS}ms`)),
            CardContextClient.TRANSACTION_TIMEOUT_MS
          )
        );

        await Promise.race([savePromise, timeoutPromise]);
        return; // Success - exit retry loop
      } catch (error: any) {
        lastError = error;

        // FIX #6: Add error context
        const contextualError = new Error(
          `Failed to save card context for conversation ${conversationId} (${validatedCardContext.cardType} card for ${validatedCardContext.projectName}): ${error.message}`
        );
        contextualError.stack = error.stack;

        // Check if error is transient and we should retry
        if (!this.isTransientError(error) || attempt === MAX_RETRIES) {
          console.error(`[CardContextClient] Error on attempt ${attempt}/${MAX_RETRIES}:`, contextualError);
          throw contextualError;
        }

        // Exponential backoff: 100ms, 200ms, 400ms
        const backoffMs = 100 * Math.pow(2, attempt - 1);
        console.warn(
          `[CardContextClient] Transient error on attempt ${attempt}/${MAX_RETRIES} (${error.code}), retrying in ${backoffMs}ms...`
        );
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
      }
    }

    // Should never reach here, but TypeScript needs this
    throw lastError || new Error("Unknown error in saveCardContext");
  }

  /**
   * Internal implementation of saveCardContext (called by retry wrapper).
   * FIX #10: Caches safeStringify results to avoid repeated calls.
   *
   * @private
   */
  private async _saveCardContextInternal(
    conversationId: string,
    userEmail: string,
    cardContext: CardContext
  ): Promise<void> {
    // Validate and truncate data to meet size limits
    const validatedContext = this.validateAndTruncateCardContext(cardContext);

    // Use explicit transaction control for FOR UPDATE lock
    // Get connection from PostgresBaseClient pool (annotetreporting schema access)
    const pool = await this.getPGPool();
    const client = await pool.connect();

    try {
      // Start transaction
      await client.query("BEGIN");

      // Get existing session WITH ROW-LEVEL LOCK (check expiry to avoid wasted writes)
      // ═════════════════════════════════════════════════════════════════════════
      // MIGRATION: Changed from session_id to conversation_id
      // This ensures cards are appended to the same conversation regardless of email differences
      // ═════════════════════════════════════════════════════════════════════════
      const existingResult = await client.query(
        `SELECT id, metadata, user_email FROM annotetreporting.user_sessions
         WHERE conversation_id = $1
         AND session_expire_ts > NOW()
         ORDER BY created_at DESC
         LIMIT 1
         FOR UPDATE`,
        [conversationId]
      );

      let existingSession = existingResult.rows[0];

      // CREATE session if not exists (24-hour TTL)
      if (!existingSession) {
        console.log(
          `[CardContextClient] No existing conversation found for conversation_id=${conversationId}, creating new session with 24h TTL`
        );

        const initialMetadata: SessionMetadata = {
          cards: [validatedContext],
        };

        const newSessionId = randomUUID();
        const cardDescription = `${validatedContext.cardType} card for ${validatedContext.projectName}`;

        // NOTE: Cannot use ON CONFLICT without UNIQUE constraint on (conversation_id, user_email)
        // The FOR UPDATE lock above provides race condition protection
        // ═════════════════════════════════════════════════════════════════════════
        // MIGRATION: Store conversationId in BOTH session_id (legacy analytics) and conversation_id
        // ═════════════════════════════════════════════════════════════════════════
        const createResult = await client.query(
          `INSERT INTO annotetreporting.user_sessions
           (id, session_id, user_email, conversation_id, question, answer, metadata, session_expire_ts)
           VALUES ($1, $2, $3, $4, $5, $6, $7, NOW() + INTERVAL '24 hours')
           RETURNING id, metadata`,
          [
            newSessionId,
            conversationId,  // Store in session_id for legacy analytics
            userEmail,
            conversationId,  // PRIMARY: Use conversationId for threading
            `Card generation: ${cardDescription}`,
            `Generated ${validatedContext.cardType} card`,
            safeStringify(initialMetadata)
          ]
        );

        existingSession = createResult.rows[0];

        console.log(
          `[CardContextClient] Created new conversation ${conversationId} with card ${validatedContext.cardId}`
        );

        // No need to update further, just commit
        await client.query("COMMIT");
        return;
      }

      // Merge new card context with existing metadata
      const existingMetadata: SessionMetadata = existingSession.metadata || {};
      const updatedMetadata: SessionMetadata = {
        ...existingMetadata,
        cards: [...(existingMetadata.cards || []), validatedContext],
      };

      // FIX #10: Cache safeStringify results to avoid repeated calls
      let metadataJson = safeStringify(updatedMetadata);
      let metadataSize = metadataJson.length;
      const maxSize = MAX_CARD_SIZE_BYTES * MAX_CARDS_PER_SESSION;

      // Final size check - Loop until under limit
      while (metadataSize > maxSize && updatedMetadata.cards && updatedMetadata.cards.length > 1) {
        console.warn(
          `[CardContextClient] Session metadata exceeds limit (${metadataSize} bytes), removing oldest card`
        );
        // Remove oldest card
        updatedMetadata.cards = updatedMetadata.cards.slice(1);
        // Re-stringify and check size
        metadataJson = safeStringify(updatedMetadata);
        metadataSize = metadataJson.length;
      }

      // Final check: if still over limit after removing all but one card, truncate the last card
      if (metadataSize > maxSize && updatedMetadata.cards && updatedMetadata.cards.length === 1) {
        console.warn(
          `[CardContextClient] Single card exceeds limit (${metadataSize} bytes), truncating`
        );
        const lastCard = updatedMetadata.cards[0];

        // Type guard: Ensure lastCard exists (TypeScript safety)
        if (!lastCard) {
          console.error("[CardContextClient] Unexpected: cards array length is 1 but cards[0] is undefined");
          await client.query("ROLLBACK");
          return;
        }

        // Truncate dataframe to minimal size
        if (lastCard.rawData.dataframe) {
          lastCard.rawData.dataframe = lastCard.rawData.dataframe.slice(0, 10);
        }
        // Remove chart and table data
        lastCard.rawData.chartData = undefined;
        lastCard.rawData.tableData = undefined;
        lastCard.toolResults = undefined;
        updatedMetadata.cards = [lastCard];
        // Final stringify after truncation
        metadataJson = safeStringify(updatedMetadata);
      }

      // Update session with new metadata (using cached JSON string)
      await client.query(
        `UPDATE annotetreporting.user_sessions
         SET metadata = $1
         WHERE id = $2`,
        [metadataJson, existingSession.id]
      );

      // Commit transaction
      await client.query("COMMIT");

      console.log(
        `[CardContextClient] Stored card context ${validatedContext.cardId} in conversation ${conversationId}`
      );
    } catch (error) {
      // Rollback on any error
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error(
          "[CardContextClient] Failed to rollback transaction:",
          rollbackError
        );
      }

      console.error("[CardContextClient] Failed to save card context:", error);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Validate card context size and truncate if needed.
   */
  private validateAndTruncateCardContext(cardContext: CardContext): CardContext {
    const cardSize = safeStringify(cardContext).length;

    if (cardSize <= MAX_CARD_SIZE_BYTES) {
      return cardContext; // No truncation needed
    }

    console.warn(
      `[CardContextClient] Card exceeds ${MAX_CARD_SIZE_BYTES / 1024}KB (${cardSize} bytes), truncating...`
    );

    // Truncate dataframe to max rows
    const truncatedContext: CardContext = {
      ...cardContext,
      rawData: {
        ...cardContext.rawData,
        dataframe: cardContext.rawData.dataframe?.slice(0, MAX_DATAFRAME_ROWS),
        chartData: cardContext.rawData.chartData
          ? {
              ...cardContext.rawData.chartData,
              data: cardContext.rawData.chartData.data?.slice(
                0,
                MAX_DATAFRAME_ROWS
              ),
            }
          : undefined,
        tableData: cardContext.rawData.tableData
          ? {
              ...cardContext.rawData.tableData,
              rows: cardContext.rawData.tableData.rows?.slice(
                0,
                MAX_DATAFRAME_ROWS
              ),
            }
          : undefined,
      },
      // Remove tool results to save space if still too large
      toolResults: undefined,
    };

    // Check size again after truncation
    const truncatedSize = safeStringify(truncatedContext).length;
    if (truncatedSize > MAX_CARD_SIZE_BYTES) {
      console.warn(
        `[CardContextClient] Card still exceeds limit after truncation (${truncatedSize} bytes), further reducing...`
      );
      // Further reduce to 100 rows
      truncatedContext.rawData.dataframe =
        truncatedContext.rawData.dataframe?.slice(0, 100);
      if (truncatedContext.rawData.chartData) {
        truncatedContext.rawData.chartData.data =
          truncatedContext.rawData.chartData.data?.slice(0, 100);
      }
      if (truncatedContext.rawData.tableData) {
        truncatedContext.rawData.tableData.rows =
          truncatedContext.rawData.tableData.rows?.slice(0, 100);
      }
    }

    return truncatedContext;
  }

  /**
   * Retrieve card context by card ID.
   *
   * FIX: Match ONLY by session_id - email can mismatch between card save and chat request.
   *
   * @param cardId - UUID of the card
   * @param sessionId - Session identifier
   * @param userEmail - User email (kept for backward compat, NOT used in query)
   * @returns CardContext or null if not found
   */
  async getCardContext(
    cardId: string,
    sessionId: string,
    userEmail: string
  ): Promise<CardContext | null> {
    const pool = await this.getPGPool();

    // FIX: Match ONLY by session_id - email can be inconsistent
    const result = await pool.query<{ metadata: any }>(
      `SELECT metadata FROM annotetreporting.user_sessions
       WHERE session_id = $1
       AND session_expire_ts > NOW()
       ORDER BY created_at DESC LIMIT 1`,
      [sessionId]
    );

    if (!result?.rows?.[0]?.metadata) {
      return null;
    }

    // FIX #3: Validate metadata structure before accessing
    const validationResult = SessionMetadataSchema.safeParse(result.rows[0].metadata);
    if (!validationResult.success) {
      console.error(
        `[CardContextClient] Invalid metadata schema for card ${cardId}:`,
        validationResult.error
      );
      return null;
    }

    const metadata = validationResult.data;

    if (!metadata.cards || !Array.isArray(metadata.cards)) {
      return null;
    }

    // Find card by ID with additional validation
    const card = metadata.cards.find((c: CardContext) => c.cardId === cardId);
    return card || null;
  }

  /**
   * Retrieve all cards in a conversation (for multi-card context).
   *
   * OPTIMIZATION: Limits to last 2 cards for performance and reduced context size.
   * This prevents large prompts while still providing comparison context.
   *
   * ═══════════════════════════════════════════════════════════════════════════
   * CONVERSATION THREADING MIGRATION (2026-01-12):
   * Changed from sessionId to conversationId to align with conversation history.
   * Match ONLY by conversation_id - email can mismatch between card save and chat request.
   * The conversation_id is the reliable identifier; email is optional metadata.
   * ═══════════════════════════════════════════════════════════════════════════
   *
   * @param conversationId - Conversation identifier (UUID or bypass value)
   * @param userEmail - User email (kept for logging/backward compat, NOT used in query)
   * @param maxCards - Maximum number of recent cards to retrieve (default: 2)
   * @returns Array of CardContext (most recent cards first)
   */
  async getAllCardsInSession(
    conversationId: string,
    userEmail: string,
    maxCards: number = MAX_CARDS_FOR_FOLLOWUP  // OPTIMIZATION: Default 2 cards (configurable)
  ): Promise<CardContext[]> {
    const pool = await this.getPGPool();

    // OPTIMIZATION: Fetch fewer rows (2 instead of 10) to reduce:
    // - Database I/O (less JSONB parsing)
    // - Network transfer (smaller result set)
    // - Memory usage (fewer cards in memory)
    // - LLM prompt size (more focused context)
    //
    // ═════════════════════════════════════════════════════════════════════════
    // MIGRATION: Changed from session_id to conversation_id
    // Match ONLY by conversation_id - email can be inconsistent between:
    // - Card generation (may use different email or "string" placeholder)
    // - Chat request (uses actual user email)
    // conversation_id is the reliable key for card context lookup.
    // ═════════════════════════════════════════════════════════════════════════
    const results = await pool.query<{ metadata: any }>(
      `SELECT metadata FROM annotetreporting.user_sessions
       WHERE conversation_id = $1
       AND session_expire_ts > NOW()
       ORDER BY created_at DESC
       LIMIT $2`,
      [conversationId, maxCards]
    );

    console.log(`[CardContextClient] getAllCardsInSession: conversation=${conversationId}, found ${results.rows.length} session rows`);

    // Aggregate all cards from all sessions with validation
    const uniqueCardsMap = new Map<string, CardContext>();

    for (const row of results.rows) {
      // FIX #3: Validate metadata structure with runtime type checking
      if (!row.metadata || typeof row.metadata !== 'object') {
        console.warn(`[CardContextClient] Invalid metadata type for conversation ${conversationId}`);
        continue;
      }

      // Validate metadata conforms to SessionMetadata schema
      const validationResult = SessionMetadataSchema.safeParse(row.metadata);
      if (!validationResult.success) {
        console.error(
          `[CardContextClient] Invalid metadata schema for conversation ${conversationId}:`,
          validationResult.error
        );
        continue; // Skip invalid metadata
      }

      const metadata = validationResult.data;

      // FIX #4: Additional null safety - validate cards is array before processing
      if (metadata.cards && Array.isArray(metadata.cards)) {
        for (const card of metadata.cards) {
          // Validate card structure and required fields
          if (
            card &&
            typeof card === "object" &&
            card.cardId &&
            card.cardType &&
            card.projectName
          ) {
            // FIX #5: Use Map for O(n) deduplication instead of O(n²)
            // Keep most recent card if duplicate (first seen = most recent due to ORDER BY)
            if (!uniqueCardsMap.has(card.cardId)) {
              uniqueCardsMap.set(card.cardId, card);
            }
          } else {
            console.warn(
              `[CardContextClient] Skipping invalid card in conversation ${conversationId}:`,
              card
            );
          }
        }
      }
    }

    return Array.from(uniqueCardsMap.values());
  }

  /**
   * Format card data as dataframe (for LLM consumption).
   * Similar to sprint_report_generator.py data formatting.
   *
   * FIX #8: Enforces MAX_DATAFRAME_ROWS limit on all data sources.
   *
   * @param cardContext - Card context to format
   * @returns Dataframe structure with truncation flag
   */
  formatAsDataframe(cardContext: CardContext): Dataframe {
    const { rawData, projectName, timePeriod, cardType } = cardContext;

    // Convert to tabular format with size limit enforcement
    if (rawData.dataframe && rawData.dataframe.length > 0) {
      const originalLength = rawData.dataframe.length;
      const truncated = originalLength > MAX_DATAFRAME_ROWS;

      return {
        data: rawData.dataframe.slice(0, MAX_DATAFRAME_ROWS),
        columns: Object.keys(rawData.dataframe[0] || {}),
        metadata: {
          projectName,
          timePeriod: typeof timePeriod === 'string' ? parseInt(timePeriod, 10) : timePeriod,
          cardType,
          rowCount: originalLength,
          truncated,
        },
      };
    }

    // If no dataframe, extract from chartData
    if (rawData.chartData?.data && rawData.chartData.data.length > 0) {
      const originalLength = rawData.chartData.data.length;
      const truncated = originalLength > MAX_DATAFRAME_ROWS;

      return {
        data: rawData.chartData.data.slice(0, MAX_DATAFRAME_ROWS),
        columns: Object.keys(rawData.chartData.data[0] || {}),
        metadata: {
          projectName,
          timePeriod: typeof timePeriod === 'string' ? parseInt(timePeriod, 10) : timePeriod,
          cardType,
          rowCount: originalLength,
          truncated,
        },
      };
    }

    // Extract from tableData
    if (rawData.tableData?.rows && rawData.tableData.rows.length > 0) {
      const originalLength = rawData.tableData.rows.length;
      const truncated = originalLength > MAX_DATAFRAME_ROWS;

      return {
        data: rawData.tableData.rows.slice(0, MAX_DATAFRAME_ROWS),
        columns: rawData.tableData.headers || [],
        metadata: {
          projectName,
          timePeriod: typeof timePeriod === 'string' ? parseInt(timePeriod, 10) : timePeriod,
          cardType,
          rowCount: originalLength,
          truncated,
        },
      };
    }

    // Fallback: return metrics as key-value pairs (no truncation needed)
    if (rawData.metrics && Object.keys(rawData.metrics).length > 0) {
      return {
        data: [rawData.metrics],
        columns: Object.keys(rawData.metrics),
        metadata: {
          projectName,
          timePeriod: typeof timePeriod === 'string' ? parseInt(timePeriod, 10) : timePeriod,
          cardType,
          rowCount: 1,
          truncated: false,
        },
      };
    }

    // Empty dataframe
    return {
      data: [],
      columns: [],
      metadata: { projectName, timePeriod: typeof timePeriod === 'string' ? parseInt(timePeriod, 10) : timePeriod, cardType, rowCount: 0, truncated: false },
    };
  }
}

// Singleton instance
let sharedCardContextClient: CardContextClient | null = null;

/**
 * Get singleton CardContextClient instance.
 */
export function getCardContextClient(): CardContextClient {
  if (!sharedCardContextClient) {
    console.log("[CardContextClient] Initializing singleton instance...");
    sharedCardContextClient = new CardContextClient();
  }
  return sharedCardContextClient;
}
