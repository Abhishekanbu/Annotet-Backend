import { describe, it, expect, beforeEach, mock, spyOn } from "bun:test";
import { LatencyTracker } from "./LatencyTracker";
import type { StepName, LatencyMetrics } from "./types";

describe("LatencyTracker", () => {
  let tracker: LatencyTracker;

  beforeEach(() => {
    tracker = new LatencyTracker();
  });

  describe("initialization", () => {
    it("should create a new instance with default values", () => {
      const breakdown = tracker.getBreakdown();

      expect(breakdown.requestReceived).toBe(0);
      expect(breakdown.requestComplete).toBe(0);
      expect(breakdown.cacheHit).toBe(false);
      expect(breakdown.cacheCheckStart).toBeUndefined();
      expect(breakdown.cacheCheckEnd).toBeUndefined();
      expect(breakdown.workflowStart).toBeUndefined();
      expect(breakdown.firstChunkSent).toBeUndefined();
      expect(breakdown.lastChunkSent).toBeUndefined();
    });

    it("should initialize all step timings to zero", () => {
      const breakdown = tracker.getBreakdown();
      const steps: StepName[] = [
        "questClassify",
        "questDecompose",
        "toolSelectionAndCall",
        "individualResponse",
        "finalAnswer",
      ];

      steps.forEach((stepName) => {
        expect(breakdown.steps[stepName].stepStart).toBe(0);
        expect(breakdown.steps[stepName].stepEnd).toBe(0);
        expect(breakdown.steps[stepName].durationMs).toBe(0);
      });
    });
  });

  describe("request lifecycle timing", () => {
    it("should mark request received with current timestamp", () => {
      const beforeTime = Date.now();
      tracker.markRequestReceived();
      const afterTime = Date.now();

      const breakdown = tracker.getBreakdown();
      expect(breakdown.requestReceived).toBeGreaterThanOrEqual(beforeTime);
      expect(breakdown.requestReceived).toBeLessThanOrEqual(afterTime);
    });

    it("should mark request complete with current timestamp", () => {
      tracker.markRequestReceived();
      const beforeTime = Date.now();
      tracker.markRequestComplete();
      const afterTime = Date.now();

      const breakdown = tracker.getBreakdown();
      expect(breakdown.requestComplete).toBeGreaterThanOrEqual(beforeTime);
      expect(breakdown.requestComplete).toBeLessThanOrEqual(afterTime);
    });

    it("should calculate total latency correctly", async () => {
      tracker.markRequestReceived();
      // Simulate some processing time
      await new Promise((resolve) => setTimeout(resolve, 10));
      tracker.markRequestComplete();

      const metrics = tracker.getMetrics();
      expect(metrics.totalLatencyMs).toBeGreaterThanOrEqual(10);
    });
  });

  describe("cache timing", () => {
    it("should track cache check start and end", () => {
      tracker.markRequestReceived();
      const cacheStart = Date.now();
      tracker.markCacheCheckStart();

      const breakdownAfterStart = tracker.getBreakdown();
      expect(breakdownAfterStart.cacheCheckStart).toBeGreaterThanOrEqual(
        cacheStart
      );

      tracker.markCacheCheckEnd(false);
      const breakdownAfterEnd = tracker.getBreakdown();
      expect(breakdownAfterEnd.cacheCheckEnd).toBeGreaterThanOrEqual(
        breakdownAfterEnd.cacheCheckStart!
      );
      expect(breakdownAfterEnd.cacheHit).toBe(false);
    });

    it("should record cache hit correctly", () => {
      tracker.markCacheCheckStart();
      tracker.markCacheCheckEnd(true);

      const breakdown = tracker.getBreakdown();
      expect(breakdown.cacheHit).toBe(true);
    });

    it("should record cache miss correctly", () => {
      tracker.markCacheCheckStart();
      tracker.markCacheCheckEnd(false);

      const breakdown = tracker.getBreakdown();
      expect(breakdown.cacheHit).toBe(false);
    });

    it("should calculate cache latency in metrics", async () => {
      tracker.markRequestReceived();
      tracker.markCacheCheckStart();
      await new Promise((resolve) => setTimeout(resolve, 5));
      tracker.markCacheCheckEnd(false);
      tracker.markRequestComplete();

      const metrics = tracker.getMetrics();
      expect(metrics.cacheLatencyMs).not.toBeNull();
      expect(metrics.cacheLatencyMs!).toBeGreaterThanOrEqual(5);
    });

    it("should return null cache latency when cache check not performed", () => {
      tracker.markRequestReceived();
      tracker.markRequestComplete();

      const metrics = tracker.getMetrics();
      expect(metrics.cacheLatencyMs).toBeNull();
    });
  });

  describe("workflow timing", () => {
    it("should mark workflow start", () => {
      tracker.markRequestReceived();
      const beforeTime = Date.now();
      tracker.markWorkflowStart();
      const afterTime = Date.now();

      const breakdown = tracker.getBreakdown();
      expect(breakdown.workflowStart).toBeGreaterThanOrEqual(beforeTime);
      expect(breakdown.workflowStart).toBeLessThanOrEqual(afterTime);
    });

    it("should calculate workflow latency correctly", async () => {
      tracker.markRequestReceived();
      tracker.markWorkflowStart();
      await new Promise((resolve) => setTimeout(resolve, 10));
      tracker.markRequestComplete();

      const metrics = tracker.getMetrics();
      expect(metrics.workflowLatencyMs).not.toBeNull();
      expect(metrics.workflowLatencyMs!).toBeGreaterThanOrEqual(10);
    });

    it("should return null workflow latency when workflow not started", () => {
      tracker.markRequestReceived();
      tracker.markRequestComplete();

      const metrics = tracker.getMetrics();
      expect(metrics.workflowLatencyMs).toBeNull();
    });

    it("should mark workflow end", () => {
      tracker.markRequestReceived();
      const beforeTime = Date.now();
      tracker.markWorkflowStart();
      tracker.markWorkflowEnd();
      const afterTime = Date.now();

      const breakdown = tracker.getBreakdown();
      expect(breakdown.workflowEnd).toBeGreaterThanOrEqual(beforeTime);
      expect(breakdown.workflowEnd).toBeLessThanOrEqual(afterTime);
    });

    it("should prefer workflowEnd over firstChunkSent for workflowLatencyMs", async () => {
      tracker.markRequestReceived();
      tracker.markWorkflowStart();
      await new Promise((resolve) => setTimeout(resolve, 5));
      tracker.markWorkflowEnd();
      await new Promise((resolve) => setTimeout(resolve, 10)); // Delay before first chunk
      tracker.markFirstChunkSent();
      tracker.markRequestComplete();

      const metrics = tracker.getMetrics();
      // Should use workflowEnd (~5ms), not firstChunkSent (~15ms)
      expect(metrics.workflowLatencyMs).toBeGreaterThanOrEqual(5);
      expect(metrics.workflowLatencyMs).toBeLessThan(15);
    });
  });

  describe("streaming timing", () => {
    it("should mark first chunk sent only once (idempotent)", () => {
      tracker.markRequestReceived();
      tracker.markFirstChunkSent();
      const firstTimestamp = tracker.getBreakdown().firstChunkSent;
      expect(firstTimestamp).toBeDefined();

      // Wait a bit and try to mark again
      tracker.markFirstChunkSent();
      const secondTimestamp = tracker.getBreakdown().firstChunkSent;
      expect(secondTimestamp).toBeDefined();

      // Both should be the same (idempotent)
      expect(firstTimestamp!).toBe(secondTimestamp!);
    });

    it("should mark last chunk sent (not idempotent)", () => {
      tracker.markRequestReceived();
      tracker.markLastChunkSent();
      const firstTimestamp = tracker.getBreakdown().lastChunkSent;
      expect(firstTimestamp).toBeDefined();

      // This SHOULD update (different from firstChunkSent)
      tracker.markLastChunkSent();
      const secondTimestamp = tracker.getBreakdown().lastChunkSent;
      expect(secondTimestamp).toBeDefined();

      expect(secondTimestamp!).toBeGreaterThanOrEqual(firstTimestamp!);
    });

    it("should calculate time to first byte (TTFB)", async () => {
      tracker.markRequestReceived();
      await new Promise((resolve) => setTimeout(resolve, 5));
      tracker.markFirstChunkSent();
      tracker.markRequestComplete();

      const metrics = tracker.getMetrics();
      expect(metrics.timeToFirstByteMs).not.toBeNull();
      expect(metrics.timeToFirstByteMs!).toBeGreaterThanOrEqual(5);
    });

    it("should calculate streaming duration", async () => {
      tracker.markRequestReceived();
      tracker.markFirstChunkSent();
      await new Promise((resolve) => setTimeout(resolve, 10));
      tracker.markLastChunkSent();
      tracker.markRequestComplete();

      const metrics = tracker.getMetrics();
      expect(metrics.streamingDurationMs).not.toBeNull();
      expect(metrics.streamingDurationMs!).toBeGreaterThanOrEqual(10);
    });

    it("should return null TTFB when first chunk not sent", () => {
      tracker.markRequestReceived();
      tracker.markRequestComplete();

      const metrics = tracker.getMetrics();
      expect(metrics.timeToFirstByteMs).toBeNull();
    });

    it("should return null streaming duration when chunks not tracked", () => {
      tracker.markRequestReceived();
      tracker.markRequestComplete();

      const metrics = tracker.getMetrics();
      expect(metrics.streamingDurationMs).toBeNull();
    });
  });

  describe("step timing", () => {
    const allSteps: StepName[] = [
      "questClassify",
      "questDecompose",
      "toolSelectionAndCall",
      "individualResponse",
      "finalAnswer",
    ];

    allSteps.forEach((stepName) => {
      describe(`${stepName} step`, () => {
        it("should mark step start correctly", () => {
          const beforeTime = Date.now();
          tracker.markStepStart(stepName);
          const afterTime = Date.now();

          const breakdown = tracker.getBreakdown();
          expect(breakdown.steps[stepName].stepStart).toBeGreaterThanOrEqual(
            beforeTime
          );
          expect(breakdown.steps[stepName].stepStart).toBeLessThanOrEqual(
            afterTime
          );
        });

        it("should mark step end and calculate duration", async () => {
          tracker.markStepStart(stepName);
          await new Promise((resolve) => setTimeout(resolve, 5));
          tracker.markStepEnd(stepName);

          const breakdown = tracker.getBreakdown();
          expect(breakdown.steps[stepName].stepEnd).toBeGreaterThan(
            breakdown.steps[stepName].stepStart
          );
          expect(breakdown.steps[stepName].durationMs).toBeGreaterThanOrEqual(
            5
          );
        });
      });
    });

    it("should track multiple steps independently", async () => {
      // Simulate workflow execution
      tracker.markStepStart("questClassify");
      await new Promise((resolve) => setTimeout(resolve, 3));
      tracker.markStepEnd("questClassify");

      tracker.markStepStart("questDecompose");
      await new Promise((resolve) => setTimeout(resolve, 5));
      tracker.markStepEnd("questDecompose");

      const breakdown = tracker.getBreakdown();

      // Each step should have independent timing
      expect(breakdown.steps.questClassify.durationMs).toBeGreaterThanOrEqual(
        3
      );
      expect(breakdown.steps.questDecompose.durationMs).toBeGreaterThanOrEqual(
        5
      );

      // questDecompose should start after questClassify ends
      expect(breakdown.steps.questDecompose.stepStart).toBeGreaterThanOrEqual(
        breakdown.steps.questClassify.stepEnd
      );
    });
  });

  describe("getMetrics", () => {
    it("should return all metrics in correct structure", () => {
      tracker.markRequestReceived();
      tracker.markCacheCheckStart();
      tracker.markCacheCheckEnd(false);
      tracker.markWorkflowStart();
      tracker.markFirstChunkSent();
      tracker.markLastChunkSent();
      tracker.markRequestComplete();

      const metrics = tracker.getMetrics();

      expect(metrics).toHaveProperty("totalLatencyMs");
      expect(metrics).toHaveProperty("timeToFirstByteMs");
      expect(metrics).toHaveProperty("cacheLatencyMs");
      expect(metrics).toHaveProperty("workflowLatencyMs");
      expect(metrics).toHaveProperty("streamingDurationMs");
    });

    it("should calculate accurate metrics for full request lifecycle", async () => {
      tracker.markRequestReceived();

      // Cache check
      tracker.markCacheCheckStart();
      await new Promise((resolve) => setTimeout(resolve, 2));
      tracker.markCacheCheckEnd(false);

      // Workflow
      tracker.markWorkflowStart();
      await new Promise((resolve) => setTimeout(resolve, 5));

      // Streaming
      tracker.markFirstChunkSent();
      await new Promise((resolve) => setTimeout(resolve, 3));
      tracker.markLastChunkSent();

      tracker.markRequestComplete();

      const metrics = tracker.getMetrics();

      // Total should be >= sum of cache + workflow + streaming (approximately)
      expect(metrics.totalLatencyMs).toBeGreaterThanOrEqual(10);
      expect(metrics.cacheLatencyMs).toBeGreaterThanOrEqual(2);
      // workflowLatencyMs now uses firstChunkSent as proxy (excludes streaming)
      expect(metrics.workflowLatencyMs).toBeGreaterThanOrEqual(5);
      expect(metrics.timeToFirstByteMs).toBeGreaterThanOrEqual(7); // cache + workflow start
      expect(metrics.streamingDurationMs).toBeGreaterThanOrEqual(3);
    });

    it("should calculate workflowLatencyMs using workflowEnd when available", async () => {
      tracker.markRequestReceived();
      tracker.markWorkflowStart();
      await new Promise((resolve) => setTimeout(resolve, 5));
      tracker.markWorkflowEnd(); // Explicit workflow end
      await new Promise((resolve) => setTimeout(resolve, 3)); // Simulated streaming delay
      tracker.markFirstChunkSent();
      tracker.markLastChunkSent();
      tracker.markRequestComplete();

      const metrics = tracker.getMetrics();
      // workflowLatencyMs should use workflowEnd (preferred) and exclude streaming
      expect(metrics.workflowLatencyMs).toBeGreaterThanOrEqual(5);
      expect(metrics.workflowLatencyMs).toBeLessThan(8); // Should NOT include streaming delay
    });
  });

  describe("getBreakdown", () => {
    it("should return a copy of the breakdown (immutable)", () => {
      tracker.markRequestReceived();
      const breakdown1 = tracker.getBreakdown();
      breakdown1.requestReceived = 99999; // Try to mutate

      const breakdown2 = tracker.getBreakdown();
      expect(breakdown2.requestReceived).not.toBe(99999);
    });

    it("should return a deep copy of steps (immutable)", () => {
      tracker.markStepStart("questClassify");
      tracker.markStepEnd("questClassify");

      const breakdown1 = tracker.getBreakdown();
      const originalStepStart = breakdown1.steps.questClassify.stepStart;

      // Attempt to mutate the returned breakdown's steps
      breakdown1.steps.questClassify.stepStart = 99999;
      breakdown1.steps.questClassify.stepEnd = 99999;
      breakdown1.steps.questClassify.durationMs = 99999;

      // Get a fresh breakdown and verify it wasn't affected
      const breakdown2 = tracker.getBreakdown();
      expect(breakdown2.steps.questClassify.stepStart).toBe(originalStepStart);
      expect(breakdown2.steps.questClassify.stepStart).not.toBe(99999);
    });

    it("should not allow mutation of internal steps through getBreakdown", () => {
      tracker.markStepStart("toolSelectionAndCall");
      tracker.markStepEnd("toolSelectionAndCall");

      const breakdown = tracker.getBreakdown();
      const originalStart = breakdown.steps.toolSelectionAndCall.stepStart;
      breakdown.steps.toolSelectionAndCall.stepStart = 12345;

      // The tracker's internal state should be unchanged
      const freshBreakdown = tracker.getBreakdown();
      expect(freshBreakdown.steps.toolSelectionAndCall.stepStart).toBe(originalStart);
      expect(freshBreakdown.steps.toolSelectionAndCall.stepStart).not.toBe(12345);
    });

    it("should isolate all step mutations across multiple getBreakdown calls", () => {
      // Set up timing for multiple steps
      tracker.markStepStart("questClassify");
      tracker.markStepEnd("questClassify");
      tracker.markStepStart("questDecompose");
      tracker.markStepEnd("questDecompose");

      const breakdown1 = tracker.getBreakdown();

      // Mutate multiple steps
      breakdown1.steps.questClassify.stepStart = 11111;
      breakdown1.steps.questDecompose.stepStart = 22222;
      breakdown1.steps.toolSelectionAndCall.stepStart = 33333;

      // All mutations should be isolated
      const breakdown2 = tracker.getBreakdown();
      expect(breakdown2.steps.questClassify.stepStart).not.toBe(11111);
      expect(breakdown2.steps.questDecompose.stepStart).not.toBe(22222);
      expect(breakdown2.steps.toolSelectionAndCall.stepStart).not.toBe(33333);
    });
  });

  describe("getStepBreakdownLegacy", () => {
    it("should return legacy format with all steps", () => {
      tracker.markStepStart("questClassify");
      tracker.markStepEnd("questClassify");

      const legacy = tracker.getStepBreakdownLegacy();

      expect(legacy).toHaveProperty("questClassify");
      expect(legacy).toHaveProperty("questDecompose");
      expect(legacy).toHaveProperty("toolSelectionAndCall");
      expect(legacy).toHaveProperty("individualResponse");
      expect(legacy).toHaveProperty("finalAnswer");
    });

    it("should have stepStart and stepEnd for each step", () => {
      tracker.markStepStart("questClassify");
      tracker.markStepEnd("questClassify");

      const legacy = tracker.getStepBreakdownLegacy();

      expect(legacy.questClassify).toHaveProperty("stepStart");
      expect(legacy.questClassify).toHaveProperty("stepEnd");
      expect(legacy.questClassify.stepEnd).toBeGreaterThanOrEqual(
        legacy.questClassify.stepStart
      );
    });

    it("should NOT include durationMs (legacy format)", () => {
      tracker.markStepStart("questClassify");
      tracker.markStepEnd("questClassify");

      const legacy = tracker.getStepBreakdownLegacy();

      // Legacy format should only have stepStart and stepEnd
      expect(Object.keys(legacy.questClassify)).toEqual([
        "stepStart",
        "stepEnd",
      ]);
    });
  });

  describe("formatForDisplay", () => {
    it("should include total latency", () => {
      tracker.markRequestReceived();
      tracker.markRequestComplete();

      const display = tracker.formatForDisplay();

      expect(display).toContain("Total:");
      expect(display).toContain("Latency Breakdown");
    });

    it("should still track TTFB in metrics even though not in display", () => {
      // Note: The new hierarchical formatForDisplay() no longer includes TTFB
      // as it focuses on Cache → Setup → Workflow → Steps breakdown
      // But TTFB is still tracked in getMetrics()
      tracker.markRequestReceived();
      tracker.markFirstChunkSent();
      tracker.markRequestComplete();

      const metrics = tracker.getMetrics();
      expect(metrics.timeToFirstByteMs).not.toBeNull();
    });

    it("should include cache latency when cache was checked", () => {
      tracker.markRequestReceived();
      tracker.markCacheCheckStart();
      tracker.markCacheCheckEnd(false);
      tracker.markRequestComplete();

      const display = tracker.formatForDisplay();

      expect(display).toContain("Cache:");
    });

    it("should include workflow latency when workflow was run", () => {
      tracker.markRequestReceived();
      tracker.markWorkflowStart();
      tracker.markRequestComplete();

      const display = tracker.formatForDisplay();

      expect(display).toContain("Workflow:");
    });

    it("should indicate cache source when cache hit", () => {
      tracker.markRequestReceived();
      tracker.markCacheCheckStart();
      tracker.markCacheCheckEnd(true); // Cache HIT
      tracker.markRequestComplete();

      const display = tracker.formatForDisplay();

      expect(display).toContain("Source: CACHE");
    });

    it("should NOT indicate cache source when cache miss", () => {
      tracker.markRequestReceived();
      tracker.markCacheCheckStart();
      tracker.markCacheCheckEnd(false); // Cache MISS
      tracker.markRequestComplete();

      const display = tracker.formatForDisplay();

      expect(display).not.toContain("Source: CACHE");
    });

    it("should format seconds with 2 decimal places", () => {
      tracker.markRequestReceived();
      tracker.markRequestComplete();

      const display = tracker.formatForDisplay();

      // Should match pattern like "0.00s" or "1.23s"
      expect(display).toMatch(/\d+\.\d{2}s/);
    });
  });

  describe("edge cases", () => {
    it("should handle multiple markRequestComplete calls", () => {
      tracker.markRequestReceived();
      tracker.markRequestComplete();
      const firstComplete = tracker.getBreakdown().requestComplete;

      // Wait a bit and complete again
      tracker.markRequestComplete();
      const secondComplete = tracker.getBreakdown().requestComplete;

      // Should update (not idempotent)
      expect(secondComplete).toBeGreaterThanOrEqual(firstComplete);
    });

    it("should handle metrics calculation when requestReceived is 0", () => {
      // Don't call markRequestReceived
      tracker.markRequestComplete();

      const metrics = tracker.getMetrics();

      // Bug 7 fix: Should return 0 instead of huge value when requestReceived wasn't called
      expect(metrics.totalLatencyMs).toBe(0);
      expect(metrics.timeToFirstByteMs).toBeNull();
    });

    it("should handle step end without step start", () => {
      // Don't call markStepStart, just markStepEnd
      tracker.markStepEnd("questClassify");

      const breakdown = tracker.getBreakdown();

      // stepEnd should be set
      expect(breakdown.steps.questClassify.stepEnd).toBeGreaterThan(0);
      // Bug 6 fix: durationMs should be 0 when stepStart wasn't called (instead of huge value)
      expect(breakdown.steps.questClassify.durationMs).toBe(0);
    });

    it("markWorkflowEnd should be idempotent (Bug 3 fix)", async () => {
      tracker.markRequestReceived();
      tracker.markWorkflowStart();
      tracker.markWorkflowEnd();
      const firstEnd = tracker.getBreakdown().workflowEnd!;

      // Wait and try to mark again
      await new Promise((resolve) => setTimeout(resolve, 10));
      tracker.markWorkflowEnd();
      const secondEnd = tracker.getBreakdown().workflowEnd!;

      // Should not change - idempotent behavior
      expect(firstEnd).toBe(secondEnd);
    });

    it("should guard TTFB when requestReceived is 0", () => {
      // Don't call markRequestReceived
      tracker.markFirstChunkSent();
      tracker.markRequestComplete();

      const metrics = tracker.getMetrics();

      // TTFB should be null when requestReceived wasn't set
      expect(metrics.timeToFirstByteMs).toBeNull();
    });
  });

  describe("concurrent timing scenarios", () => {
    it("should accurately track non-overlapping phases", async () => {
      tracker.markRequestReceived();

      // Phase 1: Cache check
      tracker.markCacheCheckStart();
      await new Promise((resolve) => setTimeout(resolve, 5));
      tracker.markCacheCheckEnd(false);

      // Phase 2: Workflow (starts after cache)
      tracker.markWorkflowStart();

      // Phase 2a: questClassify
      tracker.markStepStart("questClassify");
      await new Promise((resolve) => setTimeout(resolve, 3));
      tracker.markStepEnd("questClassify");

      // Phase 2b: questDecompose
      tracker.markStepStart("questDecompose");
      await new Promise((resolve) => setTimeout(resolve, 3));
      tracker.markStepEnd("questDecompose");

      tracker.markRequestComplete();

      const metrics = tracker.getMetrics();
      const breakdown = tracker.getBreakdown();

      // Validate timing relationships
      expect(breakdown.workflowStart).toBeGreaterThanOrEqual(
        breakdown.cacheCheckEnd!
      );
      expect(breakdown.steps.questDecompose.stepStart).toBeGreaterThanOrEqual(
        breakdown.steps.questClassify.stepEnd
      );
      expect(metrics.totalLatencyMs).toBeGreaterThanOrEqual(
        metrics.cacheLatencyMs! +
          breakdown.steps.questClassify.durationMs +
          breakdown.steps.questDecompose.durationMs
      );
    });
  });
});
