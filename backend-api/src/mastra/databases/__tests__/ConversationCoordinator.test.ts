import { describe, it, expect, beforeEach, afterAll } from 'bun:test';
import {
  getCoordinatedConversationId,
  coordinatorMetrics,
  _resetForTesting,
  _getCacheSize,
  shutdownCoordinator,
} from '../ConversationCoordinator';

describe('ConversationCoordinator', () => {
  beforeEach(() => {
    _resetForTesting();
  });

  afterAll(() => {
    shutdownCoordinator();
  });

  describe('Basic Coordination', () => {
    it('should generate new UUID when no conversation_id provided', () => {
      const result = getCoordinatedConversationId(undefined, 'sess-1', 'user@test.com', 'chat');
      expect(result.conversationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      expect(result.wasCoordinated).toBe(false);
    });

    it('should reuse conversation_id for parallel requests with same session+email', () => {
      // First request (chat API)
      const first = getCoordinatedConversationId(undefined, 'sess-1', 'user@test.com', 'chat');
      expect(first.wasCoordinated).toBe(false);

      // Second request (cards API) - within 10s
      const second = getCoordinatedConversationId(undefined, 'sess-1', 'user@test.com', 'cards');
      expect(second.wasCoordinated).toBe(true);
      expect(second.conversationId).toBe(first.conversationId);
      expect(second.coordinatedWith).toBe('chat');
    });

    it('should use provided conversation_id directly', () => {
      const result = getCoordinatedConversationId('existing-conv-id', 'sess-1', 'user@test.com', 'chat');
      expect(result.conversationId).toBe('existing-conv-id');
      expect(result.wasCoordinated).toBe(false);
    });

    it('should handle empty string conversation_id as new request', () => {
      const result = getCoordinatedConversationId('', 'sess-1', 'user@test.com', 'chat');
      expect(result.conversationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      expect(result.wasCoordinated).toBe(false);
    });

    it('should handle whitespace-only conversation_id as new request', () => {
      const result = getCoordinatedConversationId('   ', 'sess-1', 'user@test.com', 'chat');
      expect(result.conversationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      expect(result.wasCoordinated).toBe(false);
    });
  });

  describe('Bypass Modes', () => {
    it('should skip coordination for session_test session_id', () => {
      const first = getCoordinatedConversationId(undefined, 'session_test', 'user@test.com', 'chat');
      const second = getCoordinatedConversationId(undefined, 'session_test', 'user@test.com', 'cards');

      // Both should get independent UUIDs (no coordination)
      expect(first.conversationId).not.toBe(second.conversationId);
      expect(first.wasCoordinated).toBe(false);
      expect(second.wasCoordinated).toBe(false);
    });

    it('should use provided conversation_id=session_test directly (no new UUID)', () => {
      // When conversation_id is explicitly provided (even bypass values), use it directly
      // The bypass mode flag is checked separately for DB save logic, not ID generation
      const result = getCoordinatedConversationId('session_test', 'sess-1', 'user@test.com', 'chat');
      expect(result.conversationId).toBe('session_test');
      expect(result.wasCoordinated).toBe(false);
    });

    it('should use provided conversation_id=default_conversation directly (no new UUID)', () => {
      // Same as above - provided IDs are used directly
      const result = getCoordinatedConversationId('default_conversation', 'sess-1', 'user@test.com', 'chat');
      expect(result.conversationId).toBe('default_conversation');
      expect(result.wasCoordinated).toBe(false);
    });
  });

  describe('Missing Parameters', () => {
    it('should fall back to independent UUID when session_id missing', () => {
      const first = getCoordinatedConversationId(undefined, undefined, 'user@test.com', 'chat');
      const second = getCoordinatedConversationId(undefined, undefined, 'user@test.com', 'cards');

      expect(first.conversationId).not.toBe(second.conversationId);
      expect(coordinatorMetrics.fallback).toBe(2);
    });

    it('should fall back to independent UUID when user_email missing', () => {
      const first = getCoordinatedConversationId(undefined, 'sess-1', undefined, 'chat');
      const second = getCoordinatedConversationId(undefined, 'sess-1', undefined, 'cards');

      expect(first.conversationId).not.toBe(second.conversationId);
    });

    it('should fall back when user_email is empty string', () => {
      const first = getCoordinatedConversationId(undefined, 'sess-1', '', 'chat');
      expect(first.wasCoordinated).toBe(false);
    });

    it('should fall back when user_email is whitespace only', () => {
      const first = getCoordinatedConversationId(undefined, 'sess-1', '   ', 'chat');
      expect(first.wasCoordinated).toBe(false);
    });
  });

  describe('User Isolation', () => {
    it('should NOT coordinate across different users', () => {
      const userA = getCoordinatedConversationId(undefined, 'sess-1', 'userA@test.com', 'chat');
      const userB = getCoordinatedConversationId(undefined, 'sess-1', 'userB@test.com', 'cards');

      // Different users = different conversation_ids
      expect(userA.conversationId).not.toBe(userB.conversationId);
    });

    it('should NOT coordinate across different sessions', () => {
      const sess1 = getCoordinatedConversationId(undefined, 'sess-1', 'user@test.com', 'chat');
      const sess2 = getCoordinatedConversationId(undefined, 'sess-2', 'user@test.com', 'cards');

      // Different sessions = different conversation_ids
      expect(sess1.conversationId).not.toBe(sess2.conversationId);
    });

    it('should coordinate when same user opens same session from different APIs', () => {
      const chat = getCoordinatedConversationId(undefined, 'shared-sess', 'user@test.com', 'chat');
      const cards = getCoordinatedConversationId(undefined, 'shared-sess', 'user@test.com', 'cards');

      expect(chat.conversationId).toBe(cards.conversationId);
      expect(cards.wasCoordinated).toBe(true);
    });
  });

  describe('Metrics', () => {
    it('should track created metric', () => {
      getCoordinatedConversationId(undefined, 'sess-1', 'user@test.com', 'chat');
      expect(coordinatorMetrics.created).toBe(1);
    });

    it('should track reused metric', () => {
      getCoordinatedConversationId(undefined, 'sess-1', 'user@test.com', 'chat');
      getCoordinatedConversationId(undefined, 'sess-1', 'user@test.com', 'cards');
      expect(coordinatorMetrics.reused).toBe(1);
    });

    it('should track fallback metric', () => {
      getCoordinatedConversationId(undefined, undefined, 'user@test.com', 'chat');
      expect(coordinatorMetrics.fallback).toBe(1);
    });

    it('should report correct cache size', () => {
      getCoordinatedConversationId(undefined, 'sess-1', 'user1@test.com', 'chat');
      getCoordinatedConversationId(undefined, 'sess-2', 'user2@test.com', 'chat');
      getCoordinatedConversationId(undefined, 'sess-3', 'user3@test.com', 'chat');

      expect(coordinatorMetrics.cacheSize()).toBe(3);
      expect(_getCacheSize()).toBe(3);
    });
  });

  describe('Caller Tracking', () => {
    it('should track which API created the coordination entry', () => {
      const first = getCoordinatedConversationId(undefined, 'sess-1', 'user@test.com', 'chat');
      const second = getCoordinatedConversationId(undefined, 'sess-1', 'user@test.com', 'cards');

      expect(second.coordinatedWith).toBe('chat');
    });

    it('should work when cards API creates entry first', () => {
      const first = getCoordinatedConversationId(undefined, 'sess-1', 'user@test.com', 'cards');
      const second = getCoordinatedConversationId(undefined, 'sess-1', 'user@test.com', 'chat');

      expect(first.wasCoordinated).toBe(false);
      expect(second.wasCoordinated).toBe(true);
      expect(second.coordinatedWith).toBe('cards');
    });

    it('should handle unknown caller', () => {
      const first = getCoordinatedConversationId(undefined, 'sess-1', 'user@test.com', 'unknown');
      const second = getCoordinatedConversationId(undefined, 'sess-1', 'user@test.com', 'chat');

      expect(second.coordinatedWith).toBe('unknown');
    });
  });

  describe('Concurrent Access Patterns', () => {
    it('should handle multiple concurrent coordination requests for different sessions', () => {
      // Simulate multiple users making requests simultaneously
      const results = [
        getCoordinatedConversationId(undefined, 'sess-A', 'userA@test.com', 'chat'),
        getCoordinatedConversationId(undefined, 'sess-B', 'userB@test.com', 'chat'),
        getCoordinatedConversationId(undefined, 'sess-A', 'userA@test.com', 'cards'),
        getCoordinatedConversationId(undefined, 'sess-B', 'userB@test.com', 'cards'),
      ];

      // Sessions A should share same ID
      expect(results[0].conversationId).toBe(results[2].conversationId);
      // Sessions B should share same ID
      expect(results[1].conversationId).toBe(results[3].conversationId);
      // A and B should be different
      expect(results[0].conversationId).not.toBe(results[1].conversationId);
    });

    it('should handle rapid sequential requests', () => {
      const ids: string[] = [];
      for (let i = 0; i < 10; i++) {
        const result = getCoordinatedConversationId(undefined, 'sess-1', 'user@test.com', 'chat');
        ids.push(result.conversationId);
      }

      // All requests should get the same ID (first creates, rest reuse)
      expect(new Set(ids).size).toBe(1);
      expect(coordinatorMetrics.created).toBe(1);
      expect(coordinatorMetrics.reused).toBe(9);
    });
  });

  describe('Edge Cases', () => {
    it('should handle special characters in session_id', () => {
      const result = getCoordinatedConversationId(undefined, 'sess-!@#$%^&*()', 'user@test.com', 'chat');
      expect(result.conversationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    });

    it('should handle unicode in user_email', () => {
      const result = getCoordinatedConversationId(undefined, 'sess-1', 'user@テスト.com', 'chat');
      expect(result.conversationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    });

    it('should handle very long session_id and email', () => {
      const longSessionId = 'sess-' + 'a'.repeat(1000);
      const longEmail = 'user'.repeat(100) + '@test.com';
      const result = getCoordinatedConversationId(undefined, longSessionId, longEmail, 'chat');
      expect(result.conversationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    });
  });

  describe('Reset Functionality', () => {
    it('should clear all entries on reset', () => {
      getCoordinatedConversationId(undefined, 'sess-1', 'user@test.com', 'chat');
      getCoordinatedConversationId(undefined, 'sess-2', 'user2@test.com', 'chat');

      expect(_getCacheSize()).toBe(2);

      _resetForTesting();

      expect(_getCacheSize()).toBe(0);
      expect(coordinatorMetrics.created).toBe(0);
      expect(coordinatorMetrics.reused).toBe(0);
      expect(coordinatorMetrics.expired).toBe(0);
      expect(coordinatorMetrics.fallback).toBe(0);
    });
  });
});
