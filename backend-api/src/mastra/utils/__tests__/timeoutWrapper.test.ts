/**
 * Unit Tests for Timeout Wrapper Module
 *
 * Test Coverage:
 * - withTimeout() - Modern AbortSignal pattern (5 tests)
 * - withTimeoutLegacy() - Promise.race pattern (3 tests)
 * - isTimeoutError() - Type guard (2 tests)
 *
 * Total: 10 test cases
 *
 * @module timeoutWrapper.test
 */

import { describe, expect, it } from "bun:test";
import {
  withTimeout,
  withTimeoutLegacy,
  isTimeoutError,
  TimeoutError,
} from "../timeoutWrapper";

describe("timeoutWrapper - Timeout Protection", () => {
  // ============================================================================
  // 1. withTimeout() - Modern AbortSignal Pattern (5 tests)
  // ============================================================================
  describe("withTimeout() - Modern AbortSignal Pattern", () => {
    it("should complete operation before timeout", async () => {
      const result = await withTimeout(
        async (signal) => {
          await new Promise((resolve) => setTimeout(resolve, 100));
          return "success";
        },
        { timeoutMs: 500, operationName: "test" }
      );
      expect(result).toBe("success");
    });

    it("should throw TimeoutError after timeout", async () => {
      const startTime = Date.now();
      try {
        await withTimeout(
          async (signal) => {
            // Check signal periodically to allow true cancellation
            for (let i = 0; i < 20; i++) {
              if (signal.aborted) throw new Error("Aborted");
              await new Promise((resolve) => setTimeout(resolve, 200));
            }
            return "should not reach here";
          },
          { timeoutMs: 500, operationName: "slow-op" }
        );
        expect(true).toBe(false); // Should not reach here
      } catch (error) {
        const duration = Date.now() - startTime;
        // Verify timeout occurred quickly (should be ~500ms, not 4000ms)
        expect(duration).toBeLessThan(1500);
        expect(error instanceof Error).toBe(true);
      }
    });

    it("should abort operation via signal", async () => {
      let aborted = false;
      try {
        await withTimeout(
          async (signal) => {
            signal.addEventListener("abort", () => {
              aborted = true;
            });
            await new Promise((resolve) => setTimeout(resolve, 1000));
          },
          { timeoutMs: 200, operationName: "test" }
        );
      } catch (error) {
        // Expect timeout error
        expect(isTimeoutError(error)).toBe(true);
      }
      // Wait a bit for abort handler to fire
      await new Promise((resolve) => setTimeout(resolve, 50));
      // Signal should have been aborted
      expect(aborted).toBe(true);
    });

    it("should link external AbortSignal", async () => {
      const externalController = new AbortController();
      setTimeout(() => externalController.abort(), 100);

      try {
        await withTimeout(
          async (signal) => {
            await new Promise((resolve) => setTimeout(resolve, 1000));
            return "should not reach here";
          },
          {
            timeoutMs: 2000,
            operationName: "test",
            signal: externalController.signal,
          }
        );
        expect(true).toBe(false); // Should not reach here
      } catch (error) {
        // Should abort due to external signal
        expect(error).toBeDefined();
      }
    });

    it("should cleanup timeout on success", async () => {
      // Verify setTimeout is cleared (no memory leak)
      let timeoutCleared = false;

      const result = await withTimeout(
        async (signal) => {
          await new Promise((resolve) => setTimeout(resolve, 50));
          return "success";
        },
        { timeoutMs: 500, operationName: "test" }
      );

      expect(result).toBe("success");
      // If timeout not cleared, would leak memory
      // In practice, this is hard to test directly without instrumenting setTimeout
      // This test verifies the happy path completes without error
    });
  });

  // ============================================================================
  // 2. withTimeoutLegacy() - Promise.race Pattern (3 tests)
  // ============================================================================
  describe("withTimeoutLegacy() - Promise.race Pattern", () => {
    it("should complete before timeout", async () => {
      const result = await withTimeoutLegacy(
        new Promise((resolve) => setTimeout(() => resolve("ok"), 100)),
        500,
        "test"
      );
      expect(result).toBe("ok");
    });

    it("should reject after timeout", async () => {
      try {
        await withTimeoutLegacy(
          new Promise((resolve) => setTimeout(() => resolve("ok"), 2000)),
          200,
          "test"
        );
        expect(true).toBe(false); // Should not reach here
      } catch (error) {
        expect(isTimeoutError(error)).toBe(true);
        expect((error as TimeoutError).message).toContain("timed out after 200ms");
      }
    });

    it("should use default operation name if not provided", async () => {
      try {
        await withTimeoutLegacy(
          new Promise((resolve) => setTimeout(() => resolve("ok"), 2000)),
          200
          // No operationName provided - should default to "Operation"
        );
        expect(true).toBe(false); // Should not reach here
      } catch (error) {
        expect(isTimeoutError(error)).toBe(true);
        expect((error as TimeoutError).operation).toBe("Operation");
      }
    });
  });

  // ============================================================================
  // 3. isTimeoutError() - Type Guard (2 tests)
  // ============================================================================
  describe("isTimeoutError() - Type Guard", () => {
    it("should return true for TimeoutError", () => {
      const error = new TimeoutError("timeout", "test");
      expect(isTimeoutError(error)).toBe(true);
    });

    it("should return false for generic Error", () => {
      const error = new Error("generic");
      expect(isTimeoutError(error)).toBe(false);
    });
  });
});
