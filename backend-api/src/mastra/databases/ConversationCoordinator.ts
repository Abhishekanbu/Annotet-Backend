import { v4 as uuidv4 } from 'uuid';

/**
 * ConversationCoordinator: Ensures parallel API calls use the same conversation_id.
 *
 * When two APIs (chat + cards) are called simultaneously without a conversation_id,
 * this coordinator ensures they both get the SAME conversation_id by using
 * (session_id + user_email) as the coordination key.
 *
 * ARCHITECTURE:
 * - In-memory Map with TTL (10 seconds)
 * - First API to arrive creates entry
 * - Second API finds existing entry and reuses
 * - Entries auto-expire after 10 seconds
 * - Memory cleanup every 60 seconds
 */

interface CoordinationEntry {
  conversationId: string;
  timestamp: number;
  createdBy: 'chat' | 'cards' | 'unknown';
}

// In-memory coordination cache
// Key: `${session_id}:${user_email}`, Value: { conversationId, timestamp, createdBy }
const coordinationCache = new Map<string, CoordinationEntry>();

// Constants
const COORDINATION_TTL_MS = 10_000;   // 10 seconds - covers parallel request window
const CLEANUP_INTERVAL_MS = 60_000;   // 1 minute - periodic cleanup
const MAX_CACHE_SIZE = 10_000;        // Prevent memory exhaustion

// Metrics for monitoring
export const coordinatorMetrics = {
  created: 0,
  reused: 0,
  expired: 0,
  fallback: 0,
  cacheSize: () => coordinationCache.size,
};

/**
 * Get or create a coordinated conversation_id for parallel API calls.
 *
 * @param providedConversationId - Existing conversation_id (if any)
 * @param sessionId - Browser session ID
 * @param userEmail - User's email address
 * @param caller - Which API is calling ('chat' | 'cards')
 * @returns { conversationId, wasCoordinated, coordinatedWith }
 */
export function getCoordinatedConversationId(
  providedConversationId: string | undefined,
  sessionId: string | undefined,
  userEmail: string | undefined,
  caller: 'chat' | 'cards' | 'unknown' = 'unknown'
): {
  conversationId: string;
  wasCoordinated: boolean;
  coordinatedWith?: 'chat' | 'cards' | 'unknown';
} {
  // CASE 1: conversation_id already provided - use it directly
  // This includes bypass values like 'session_test' or 'default_conversation'
  // (The bypass flag is checked separately for DB save logic, not ID generation)
  if (providedConversationId && providedConversationId.trim() !== '') {
    return { conversationId: providedConversationId, wasCoordinated: false };
  }

  // CASE 2: Bypass modes - skip coordination when session_id is 'session_test'
  // This handles the case where no conversation_id provided but session is test mode
  if (sessionId === 'session_test') {
    return { conversationId: uuidv4(), wasCoordinated: false };
  }

  // CASE 3: Missing required parameters - cannot coordinate
  if (!sessionId || !userEmail || userEmail.trim() === '') {
    console.log(`[ConversationCoordinator] Cannot coordinate: sessionId=${!!sessionId}, userEmail=${!!userEmail}`);
    coordinatorMetrics.fallback++;
    return { conversationId: uuidv4(), wasCoordinated: false };
  }

  // CASE 4: Check cache for existing coordination
  const coordinationKey = `${sessionId}:${userEmail}`;
  const now = Date.now();

  const existing = coordinationCache.get(coordinationKey);
  if (existing && (now - existing.timestamp) < COORDINATION_TTL_MS) {
    console.log(`[ConversationCoordinator] REUSED conversation_id: ${existing.conversationId} (created by ${existing.createdBy}, reused by ${caller})`);
    coordinatorMetrics.reused++;
    return {
      conversationId: existing.conversationId,
      wasCoordinated: true,
      coordinatedWith: existing.createdBy
    };
  }

  // CASE 5: No valid entry - create new coordination
  // Check cache size to prevent memory exhaustion
  if (coordinationCache.size >= MAX_CACHE_SIZE) {
    console.warn(`[ConversationCoordinator] Cache at max size (${MAX_CACHE_SIZE}), forcing cleanup`);
    cleanupExpiredEntries();
  }

  const newConversationId = uuidv4();
  coordinationCache.set(coordinationKey, {
    conversationId: newConversationId,
    timestamp: now,
    createdBy: caller
  });

  console.log(`[ConversationCoordinator] CREATED conversation_id: ${newConversationId} for key: ${coordinationKey} (by ${caller})`);
  coordinatorMetrics.created++;

  return { conversationId: newConversationId, wasCoordinated: false };
}

/**
 * Cleanup expired coordination entries.
 * Called periodically and when cache is full.
 */
function cleanupExpiredEntries(): void {
  const now = Date.now();
  let cleaned = 0;

  for (const [key, entry] of coordinationCache.entries()) {
    if ((now - entry.timestamp) > COORDINATION_TTL_MS) {
      coordinationCache.delete(key);
      cleaned++;
    }
  }

  if (cleaned > 0) {
    coordinatorMetrics.expired += cleaned;
    console.log(`[ConversationCoordinator] Cleaned ${cleaned} expired entries (cache size: ${coordinationCache.size})`);
  }
}

// Periodic cleanup (runs in background)
const cleanupInterval = setInterval(cleanupExpiredEntries, CLEANUP_INTERVAL_MS);

// Graceful shutdown handler
export function shutdownCoordinator(): void {
  clearInterval(cleanupInterval);
  coordinationCache.clear();
  console.log('[ConversationCoordinator] Shutdown complete');
}

// For testing only
export function _resetForTesting(): void {
  coordinationCache.clear();
  coordinatorMetrics.created = 0;
  coordinatorMetrics.reused = 0;
  coordinatorMetrics.expired = 0;
  coordinatorMetrics.fallback = 0;
}

// Export for testing - get cache size
export function _getCacheSize(): number {
  return coordinationCache.size;
}
