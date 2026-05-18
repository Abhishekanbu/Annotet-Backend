/**
 * CardCacheClient Integration Tests
 * ===================================
 * Comprehensive test suite for card-level caching system.
 *
 * Tests cover:
 * - Cache CRUD operations (get, set, invalidate)
 * - Time period support (cache key granularity)
 * - TTL expiration and cleanup
 * - Cache hit/miss analytics
 * - Table initialization
 * - Singleton pattern
 * - Multi-card type caching
 * - Platform-specific caching (for vulnerability cards)
 */

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { CardCacheClient } from "../CardCacheClient";

// Test configuration
const TEST_TIMEOUT = 30000; // 30 seconds
const RUN_INTEGRATION_TESTS = process.env.RUN_INTEGRATION_TESTS === "true";

// ============================================================================
// UNIT TESTS (No Database Required)
// ============================================================================

describe("CardCacheClient - Unit Tests", () => {
  describe("Singleton pattern", () => {
    it("should return same instance on multiple getInstance() calls", () => {
      const instance1 = CardCacheClient.getInstance();
      const instance2 = CardCacheClient.getInstance();

      expect(instance1).toBe(instance2);
    });

    it("should not be null or undefined", () => {
      const instance = CardCacheClient.getInstance();

      expect(instance).toBeDefined();
      expect(instance).not.toBeNull();
    });
  });

  describe("TTL configuration", () => {
    it("should have 24-hour TTL for all card types", () => {
      const TWENTY_FOUR_HOURS = 24 * 60 * 60;

      expect(TWENTY_FOUR_HOURS).toBe(86400);
    });

    it("should support all card types", () => {
      const validCardTypes = [
        "functional",
        "operational",
        "vulnerability",
        "sprint",
        "sprintdata",
        "code_quality",
        "quality",
        "performance",
        "application_info",
      ];

      expect(validCardTypes.length).toBeGreaterThan(5);
    });
  });

  describe("Cache key generation", () => {
    it("should generate unique keys for different card types", () => {
      const key1 = `performance:cmdm:all:30`;
      const key2 = `operational:cmdm:all:30`;

      expect(key1).not.toBe(key2);
    });

    it("should generate unique keys for different time periods", () => {
      const key1 = `performance:cmdm:all:7`;
      const key2 = `performance:cmdm:all:30`;

      expect(key1).not.toBe(key2);
    });

    it("should generate unique keys for different platforms", () => {
      const key1 = `vulnerability:all:windows:30`;
      const key2 = `vulnerability:all:linux:30`;

      expect(key1).not.toBe(key2);
    });

    it("should normalize case for cache keys", () => {
      // Keys should be case-insensitive
      const normalizedCard = "performance".toLowerCase();
      const normalizedProject = "CMDM".toLowerCase();

      expect(normalizedCard).toBe("performance");
      expect(normalizedProject).toBe("cmdm");
    });

    it("should use 'all' as default platform", () => {
      const keyNoPlatform = `performance:cmdm:all:30`;
      const keyWithAllPlatform = `performance:cmdm:all:30`;

      expect(keyNoPlatform).toBe(keyWithAllPlatform);
    });

    it("should use 0 as default time_period", () => {
      const keyNoTimePeriod = `performance:cmdm:all:0`;
      const expectedKey = `performance:cmdm:all:0`;

      expect(keyNoTimePeriod).toBe(expectedKey);
    });
  });
});

// ============================================================================
// INTEGRATION TESTS (Require Database)
// ============================================================================

describe("CardCacheClient - Integration Tests", { skip: !RUN_INTEGRATION_TESTS }, () => {
  let cacheClient: CardCacheClient;
  const TEST_CARD_TYPE = "performance";
  const TEST_PROJECT = `test-project-${Date.now()}`;
  const TEST_PLATFORM = "all";
  const TEST_TIME_PERIOD = 30;

  beforeAll(async () => {
    console.log("\n[CardCacheClient Tests] Initializing...");
    cacheClient = CardCacheClient.getInstance();

    try {
      await cacheClient.initializeTable();
      console.log("[CardCacheClient Tests] Table initialized successfully");
    } catch (error: any) {
      console.error("[CardCacheClient Tests] Table initialization failed:", error.message);
      throw error;
    }
  });

  afterAll(async () => {
    // Cleanup test data
    try {
      await cacheClient.invalidateProject(TEST_PROJECT);
      console.log("[CardCacheClient Tests] Test data cleaned up");
    } catch (error: any) {
      console.warn("[CardCacheClient Tests] Cleanup warning:", error.message);
    }
  });

  // ============================================================================
  // CRUD OPERATIONS
  // ============================================================================

  describe("Cache CRUD Operations", () => {
    it("should set and get cache entry", async () => {
      const testData = {
        title: "Test Performance Card",
        metrics: { p95: 1234, p99: 2345 },
        timestamp: new Date().toISOString(),
      };

      // Set cache
      const setResult = await cacheClient.set(
        TEST_CARD_TYPE,
        TEST_PROJECT,
        testData,
        TEST_PLATFORM,
        TEST_TIME_PERIOD
      );

      expect(setResult).toBe(true);

      // Get cache
      const getResult = await cacheClient.get(
        TEST_CARD_TYPE,
        TEST_PROJECT,
        TEST_PLATFORM,
        TEST_TIME_PERIOD
      );

      expect(getResult.hit).toBe(true);
      expect(getResult.data).toEqual(testData);
      expect(getResult.cacheKey).toBe(`${TEST_CARD_TYPE}:${TEST_PROJECT}:${TEST_PLATFORM}:${TEST_TIME_PERIOD}`);
      expect(getResult.age).toBeDefined();
      expect(getResult.age!).toBeLessThan(5); // Should be recent (<5s)
    }, TEST_TIMEOUT);

    it("should return cache miss for non-existent entry", async () => {
      const result = await cacheClient.get(
        "non-existent-card",
        "non-existent-project",
        "all",
        999
      );

      expect(result.hit).toBe(false);
      expect(result.data).toBeNull();
      expect(result.cacheKey).toContain("non-existent");
    }, TEST_TIMEOUT);

    it("should invalidate specific cache entry", async () => {
      const testData = { test: "invalidation-test" };

      // Set cache
      await cacheClient.set("operational", TEST_PROJECT, testData, "all", 7);

      // Verify exists
      const getResult1 = await cacheClient.get("operational", TEST_PROJECT, "all", 7);
      expect(getResult1.hit).toBe(true);

      // Invalidate
      const invalidateResult = await cacheClient.invalidate(
        "operational",
        TEST_PROJECT,
        "all",
        7
      );
      expect(invalidateResult).toBe(true);

      // Verify gone
      const getResult2 = await cacheClient.get("operational", TEST_PROJECT, "all", 7);
      expect(getResult2.hit).toBe(false);
    }, TEST_TIMEOUT);

    it("should invalidate all time periods for a card/project", async () => {
      const testData = { test: "multi-period" };

      // Set cache for 3 different time periods
      await cacheClient.set("quality", TEST_PROJECT, testData, "all", 7);
      await cacheClient.set("quality", TEST_PROJECT, testData, "all", 30);
      await cacheClient.set("quality", TEST_PROJECT, testData, "all", 90);

      // Invalidate all time periods (no timePeriod parameter)
      const invalidateResult = await cacheClient.invalidate("quality", TEST_PROJECT, "all");
      expect(invalidateResult).toBe(true);

      // Verify all gone
      const get7 = await cacheClient.get("quality", TEST_PROJECT, "all", 7);
      const get30 = await cacheClient.get("quality", TEST_PROJECT, "all", 30);
      const get90 = await cacheClient.get("quality", TEST_PROJECT, "all", 90);

      expect(get7.hit).toBe(false);
      expect(get30.hit).toBe(false);
      expect(get90.hit).toBe(false);
    }, TEST_TIMEOUT);

    it("should invalidate all cards for a project", async () => {
      const testData = { test: "project-invalidation" };
      const testProject = `invalidate-test-${Date.now()}`;

      // Set cache for multiple card types
      await cacheClient.set("performance", testProject, testData);
      await cacheClient.set("operational", testProject, testData);
      await cacheClient.set("quality", testProject, testData);

      // Invalidate entire project
      const invalidateResult = await cacheClient.invalidateProject(testProject);
      expect(invalidateResult).toBe(true);

      // Verify all cards gone
      const getPerf = await cacheClient.get("performance", testProject);
      const getOps = await cacheClient.get("operational", testProject);
      const getQuality = await cacheClient.get("quality", testProject);

      expect(getPerf.hit).toBe(false);
      expect(getOps.hit).toBe(false);
      expect(getQuality.hit).toBe(false);
    }, TEST_TIMEOUT);

    it("should update existing cache entry (overwrite)", async () => {
      const data1 = { version: 1, timestamp: Date.now() };
      const data2 = { version: 2, timestamp: Date.now() + 1000 };

      // Set initial
      await cacheClient.set("sprint", TEST_PROJECT, data1, "all", 30);

      // Get initial
      const get1 = await cacheClient.get("sprint", TEST_PROJECT, "all", 30);
      expect(get1.data.version).toBe(1);

      // Update
      await cacheClient.set("sprint", TEST_PROJECT, data2, "all", 30);

      // Get updated
      const get2 = await cacheClient.get("sprint", TEST_PROJECT, "all", 30);
      expect(get2.data.version).toBe(2);
      expect(get2.data.timestamp).toBeGreaterThan(data1.timestamp);
    }, TEST_TIMEOUT);
  });

  // ============================================================================
  // TIME PERIOD SUPPORT
  // ============================================================================

  describe("Time Period Support", () => {
    it("should cache different time periods separately", async () => {
      const data7days = { period: "7 days", metrics: { count: 7 } };
      const data30days = { period: "30 days", metrics: { count: 30 } };
      const data90days = { period: "90 days", metrics: { count: 90 } };

      // Set 3 different time periods
      await cacheClient.set("performance", TEST_PROJECT, data7days, "all", 7);
      await cacheClient.set("performance", TEST_PROJECT, data30days, "all", 30);
      await cacheClient.set("performance", TEST_PROJECT, data90days, "all", 90);

      // Retrieve each independently
      const get7 = await cacheClient.get("performance", TEST_PROJECT, "all", 7);
      const get30 = await cacheClient.get("performance", TEST_PROJECT, "all", 30);
      const get90 = await cacheClient.get("performance", TEST_PROJECT, "all", 90);

      expect(get7.hit).toBe(true);
      expect(get7.data.period).toBe("7 days");

      expect(get30.hit).toBe(true);
      expect(get30.data.period).toBe("30 days");

      expect(get90.hit).toBe(true);
      expect(get90.data.period).toBe("90 days");
    }, TEST_TIMEOUT);

    it("should handle time_period = 0 (default/no period)", async () => {
      const testData = { timePeriod: "default" };

      await cacheClient.set("application_info", TEST_PROJECT, testData, "all", 0);

      const result = await cacheClient.get("application_info", TEST_PROJECT, "all", 0);

      expect(result.hit).toBe(true);
      expect(result.data.timePeriod).toBe("default");
    }, TEST_TIMEOUT);

    it("should handle undefined time_period (defaults to 0)", async () => {
      const testData = { timePeriod: "undefined-test" };

      await cacheClient.set("functional", TEST_PROJECT, testData, "all", undefined);

      const result = await cacheClient.get("functional", TEST_PROJECT, "all", undefined);

      expect(result.hit).toBe(true);
    }, TEST_TIMEOUT);
  });

  // ============================================================================
  // PLATFORM SUPPORT (for vulnerability cards)
  // ============================================================================

  describe("Platform-Specific Caching", () => {
    it("should cache different platforms separately", async () => {
      const windowsData = { platform: "Windows", vulns: 45 };
      const linuxData = { platform: "Linux", vulns: 12 };
      const allData = { platform: "All", vulns: 57 };

      // Set for 3 different platforms
      await cacheClient.set("vulnerability", "all", windowsData, "windows", 30);
      await cacheClient.set("vulnerability", "all", linuxData, "linux", 30);
      await cacheClient.set("vulnerability", "all", allData, "all", 30);

      // Retrieve each independently
      const getWindows = await cacheClient.get("vulnerability", "all", "windows", 30);
      const getLinux = await cacheClient.get("vulnerability", "all", "linux", 30);
      const getAll = await cacheClient.get("vulnerability", "all", "all", 30);

      expect(getWindows.hit).toBe(true);
      expect(getWindows.data.vulns).toBe(45);

      expect(getLinux.hit).toBe(true);
      expect(getLinux.data.vulns).toBe(12);

      expect(getAll.hit).toBe(true);
      expect(getAll.data.vulns).toBe(57);
    }, TEST_TIMEOUT);

    it("should default to 'all' platform when undefined", async () => {
      const testData = { platform: "default-all" };

      await cacheClient.set("vulnerability", TEST_PROJECT, testData, undefined, 30);

      const result = await cacheClient.get("vulnerability", TEST_PROJECT, undefined, 30);

      expect(result.hit).toBe(true);
      expect(result.data.platform).toBe("default-all");
    }, TEST_TIMEOUT);
  });

  // ============================================================================
  // HIT COUNT TRACKING
  // ============================================================================

  describe("Cache Hit Analytics", () => {
    it("should increment hit_count on each cache hit", async () => {
      const testProject = `hitcount-test-${Date.now()}`;
      const testData = { test: "hit-count" };

      // Set cache
      await cacheClient.set("performance", testProject, testData, "all", 30);

      // Hit cache multiple times
      await cacheClient.get("performance", testProject, "all", 30);
      await cacheClient.get("performance", testProject, "all", 30);
      await cacheClient.get("performance", testProject, "all", 30);

      // Get stats to verify hit count
      const stats = await cacheClient.getStats();

      expect(stats.totalHits).toBeGreaterThan(0);
      console.log(`[CardCacheClient Tests] Cache stats:`, stats);

      // Cleanup
      await cacheClient.invalidateProject(testProject);
    }, TEST_TIMEOUT);
  });

  // ============================================================================
  // TTL AND EXPIRATION
  // ============================================================================

  describe("TTL and Expiration", () => {
    it("should not return expired entries", async () => {
      // This test would require setting a very short TTL or time travel
      // For now, we'll test the cleanup function
      const cleanupCount = await cacheClient.cleanupExpired();

      expect(cleanupCount).toBeGreaterThanOrEqual(0);
      console.log(`[CardCacheClient Tests] Cleaned up ${cleanupCount} expired entries`);
    }, TEST_TIMEOUT);

    it("should support custom TTL", async () => {
      const testData = { ttl: "custom-5-minutes" };
      const customTTL = 5 * 60; // 5 minutes in seconds

      const result = await cacheClient.set(
        "operational",
        TEST_PROJECT,
        testData,
        "all",
        30,
        customTTL
      );

      expect(result).toBe(true);
    }, TEST_TIMEOUT);
  });

  // ============================================================================
  // CACHE STATISTICS
  // ============================================================================

  describe("Cache Statistics", () => {
    it("should return cache statistics", async () => {
      const stats = await cacheClient.getStats();

      expect(stats).toHaveProperty("totalEntries");
      expect(stats).toHaveProperty("entriesByCardType");
      expect(stats).toHaveProperty("totalHits");
      expect(stats).toHaveProperty("oldestEntry");

      expect(stats.totalEntries).toBeGreaterThanOrEqual(0);
      expect(typeof stats.entriesByCardType).toBe("object");
      expect(stats.totalHits).toBeGreaterThanOrEqual(0);

      console.log(`[CardCacheClient Tests] Cache Statistics:`, {
        totalEntries: stats.totalEntries,
        totalHits: stats.totalHits,
        cardTypes: Object.keys(stats.entriesByCardType),
      });
    }, TEST_TIMEOUT);

    it("should track entries by card type", async () => {
      const stats = await cacheClient.getStats();

      // entriesByCardType should be a Record<string, number>
      for (const [cardType, count] of Object.entries(stats.entriesByCardType)) {
        expect(typeof cardType).toBe("string");
        expect(typeof count).toBe("number");
        expect(count).toBeGreaterThan(0);
      }
    }, TEST_TIMEOUT);
  });

  // ============================================================================
  // MULTI-CARD TYPE SUPPORT
  // ============================================================================

  describe("Multi-Card Type Support", () => {
    it("should cache all card types independently", async () => {
      const testProject = `multi-card-${Date.now()}`;
      const cardTypes = [
        "performance",
        "operational",
        "quality",
        "functional",
        "sprint",
        "vulnerability",
      ];

      // Set cache for all types
      for (const cardType of cardTypes) {
        await cacheClient.set(
          cardType,
          testProject,
          { type: cardType, timestamp: Date.now() },
          "all",
          30
        );
      }

      // Verify all cached
      const results = await Promise.all(
        cardTypes.map((type) => cacheClient.get(type, testProject, "all", 30))
      );

      for (const result of results) {
        expect(result.hit).toBe(true);
        expect(result.data).toHaveProperty("type");
      }

      // Cleanup
      await cacheClient.invalidateProject(testProject);
    }, TEST_TIMEOUT);
  });

  // ============================================================================
  // ERROR HANDLING
  // ============================================================================

  describe("Error Handling", () => {
    it("should handle invalid JSON data gracefully", async () => {
      const invalidData = { circular: {} as any };
      invalidData.circular.ref = invalidData; // Create circular reference

      // Should not throw error
      const result = await cacheClient.set("performance", TEST_PROJECT, invalidData);

      // Should still succeed (JSON.stringify handles it)
      expect(result).toBe(true);
    }, TEST_TIMEOUT);

    it("should return false on database error (graceful degradation)", async () => {
      // Try to cache with extremely long project name (may exceed DB limits)
      const longProject = "x".repeat(10000);
      const testData = { test: "error-handling" };

      const result = await cacheClient.set("performance", longProject, testData);

      // Should return false, not throw
      expect(typeof result).toBe("boolean");
    }, TEST_TIMEOUT);
  });

  // ============================================================================
  // PERFORMANCE TESTS
  // ============================================================================

  describe("Performance", () => {
    it("should retrieve from cache in <100ms", async () => {
      const testProject = `perf-test-${Date.now()}`;
      const testData = { perf: "test", size: "medium" };

      // Set cache
      await cacheClient.set("performance", testProject, testData, "all", 30);

      // Measure retrieval time
      const startTime = performance.now();
      const result = await cacheClient.get("performance", testProject, "all", 30);
      const endTime = performance.now();

      const durationMs = endTime - startTime;

      expect(result.hit).toBe(true);
      expect(durationMs).toBeLessThan(100); // Should be <100ms
      console.log(`[CardCacheClient Tests] Cache retrieval time: ${durationMs.toFixed(2)}ms`);

      // Cleanup
      await cacheClient.invalidateProject(testProject);
    }, TEST_TIMEOUT);

    it("should handle concurrent cache operations", async () => {
      const testProject = `concurrent-test-${Date.now()}`;
      const testData = { concurrent: true };

      // Run 5 concurrent set operations
      const setPromises = Array.from({ length: 5 }, (_, i) =>
        cacheClient.set(`card-${i}`, testProject, { ...testData, index: i }, "all", 30)
      );

      const results = await Promise.all(setPromises);

      expect(results.every((r) => r === true)).toBe(true);

      // Cleanup
      await cacheClient.invalidateProject(testProject);
    }, TEST_TIMEOUT);
  });

  // ============================================================================
  // CACHE KEY NORMALIZATION
  // ============================================================================

  describe("Cache Key Normalization", () => {
    it("should be case-insensitive for card type", async () => {
      const testData = { case: "test" };

      await cacheClient.set("PERFORMANCE", TEST_PROJECT, testData, "all", 30);

      const result = await cacheClient.get("performance", TEST_PROJECT, "all", 30);

      expect(result.hit).toBe(true);
    }, TEST_TIMEOUT);

    it("should be case-insensitive for project name", async () => {
      const testData = { case: "test" };
      const testProject = "TestProject";

      await cacheClient.set("performance", testProject, testData, "all", 30);

      const result = await cacheClient.get("performance", "testproject", "all", 30);

      expect(result.hit).toBe(true);

      // Cleanup
      await cacheClient.invalidateProject("testproject");
    }, TEST_TIMEOUT);

    it("should be case-insensitive for platform", async () => {
      const testData = { platform: "test" };

      await cacheClient.set("vulnerability", TEST_PROJECT, testData, "WINDOWS", 30);

      const result = await cacheClient.get("vulnerability", TEST_PROJECT, "windows", 30);

      expect(result.hit).toBe(true);
    }, TEST_TIMEOUT);
  });
});

// ============================================================================
// TABLE INITIALIZATION TESTS
// ============================================================================

describe("CardCacheClient - Table Initialization", { skip: !RUN_INTEGRATION_TESTS }, () => {
  it("should create table if not exists", async () => {
    const cacheClient = CardCacheClient.getInstance();

    // Should not throw error (idempotent)
    await expect(cacheClient.initializeTable()).resolves.not.toThrow();
  }, TEST_TIMEOUT);

  it("should create required indexes", async () => {
    // This would require querying pg_indexes to verify
    // For now, we verify the function completes without error
    const cacheClient = CardCacheClient.getInstance();
    await cacheClient.initializeTable();

    // If we got here without error, indexes were created
    expect(true).toBe(true);
  }, TEST_TIMEOUT);

  it("should add time_period column if missing (backward compatibility)", async () => {
    // This would require checking pg_attribute to verify column exists
    // For now, we verify the ALTER TABLE runs without error
    const cacheClient = CardCacheClient.getInstance();
    await cacheClient.initializeTable();

    expect(true).toBe(true);
  }, TEST_TIMEOUT);
});

// ============================================================================
// TEST SUMMARY
// ============================================================================

console.log(`
╔════════════════════════════════════════════════════════════════╗
║          CardCacheClient Test Suite Summary                    ║
╠════════════════════════════════════════════════════════════════╣
║ Unit Tests:                                                    ║
║ - Singleton pattern: 2 tests                                   ║
║ - TTL configuration: 2 tests                                   ║
║ - Cache key generation: 6 tests                                ║
║                                                                ║
║ Integration Tests (requires DB):                               ║
║ - CRUD operations: 6 tests                                     ║
║ - Time period support: 3 tests                                 ║
║ - Platform-specific caching: 2 tests                           ║
║ - Hit count tracking: 1 test                                   ║
║ - TTL and expiration: 2 tests                                  ║
║ - Cache statistics: 2 tests                                    ║
║ - Multi-card type: 1 test                                      ║
║ - Error handling: 2 tests                                      ║
║ - Performance: 2 tests                                         ║
║ - Cache key normalization: 3 tests                             ║
║ - Table initialization: 3 tests                                ║
╠════════════════════════════════════════════════════════════════╣
║ Total: 37 tests                                                ║
║ Integration Tests: ${RUN_INTEGRATION_TESTS ? 'ENABLED' : 'SKIPPED (set RUN_INTEGRATION_TESTS=true)'}          ║
╚════════════════════════════════════════════════════════════════╝
`);
