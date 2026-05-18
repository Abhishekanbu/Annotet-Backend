/**
 * LatencyTracker Unit Tests
 *
 * Tests for the LatencyTracker class which tracks request timing and latency metrics.
 * Uses mock timestamps for deterministic testing.
 */

import { describe, it, expect, beforeEach, afterEach, mock, spyOn } from "bun:test";
import { LatencyTracker } from "../latency/LatencyTracker";
import type { StepName } from "../latency/types";

describe("LatencyTracker", () => {
  let tracker: LatencyTracker;
  let mockDateNow: ReturnType<typeof spyOn>;
  let currentTime: number;

  beforeEach(() => {
    tracker = new LatencyTracker();
    currentTime = 1000000; // Base timestamp
    mockDateNow = spyOn(Date, "now").mockImplementation(() => currentTime);
  });

  afterEach(() => {
    mockDateNow.mockRestore();
  });

  // Helper to advance mock time
  const advanceTime = (ms: number) => {
    currentTime += ms;
  };

  // ============================================================================
  // INITIALIZATION TESTS
  // ============================================================================

  describe("initialization", () => {
    it("should initialize with empty breakdown", () => {
      const breakdown = tracker.getBreakdown();
      expect(breakdown.requestReceived).toBe(0);
      expect(breakdown.requestComplete).toBe(0);
      expect(breakdown.cacheHit).toBe(false);
    });

    it("should initialize all steps with zero values", () => {
      const breakdown = tracker.getBreakdown();
      const stepNames: StepName[] = [
        "questClassify",
        "questDecompose",
        "toolSelectionAndCall",
        "individualResponse",
        "finalAnswer",
      ];

      stepNames.forEach((stepName) => {
        expect(breakdown.steps[stepName].stepStart).toBe(0);
        expect(breakdown.steps[stepName].stepEnd).toBe(0);
        expect(breakdown.steps[stepName].durationMs).toBe(0);
      });
    });

    it("should initialize optional fields as undefined", () => {
      const breakdown = tracker.getBreakdown();
      expect(breakdown.cacheCheckStart).toBeUndefined();
      expect(breakdown.cacheCheckEnd).toBeUndefined();
      expect(breakdown.workflowStart).toBeUndefined();
      expect(breakdown.workflowEnd).toBeUndefined();
      expect(breakdown.firstChunkSent).toBeUndefined();
      expect(breakdown.lastChunkSent).toBeUndefined();
    });
  });

  // ============================================================================
  // REQUEST LIFECYCLE TESTS
  // ============================================================================

  describe("markRequestReceived", () => {
    it("should set requestReceived timestamp", () => {
      tracker.markRequestReceived();
      expect(tracker.getBreakdown().requestReceived).toBe(currentTime);
    });

    it("should update on subsequent calls", () => {
      tracker.markRequestReceived();
      advanceTime(100);
      tracker.markRequestReceived();
      expect(tracker.getBreakdown().requestReceived).toBe(currentTime);
    });
  });

  describe("markRequestComplete", () => {
    it("should set requestComplete timestamp", () => {
      tracker.markRequestReceived();
      advanceTime(500);
      tracker.markRequestComplete();
      expect(tracker.getBreakdown().requestComplete).toBe(currentTime);
    });
  });

  // ============================================================================
  // CACHE LIFECYCLE TESTS
  // ============================================================================

  describe("markCacheCheckStart", () => {
    it("should set cacheCheckStart timestamp", () => {
      tracker.markCacheCheckStart();
      expect(tracker.getBreakdown().cacheCheckStart).toBe(currentTime);
    });
  });

  describe("markCacheCheckEnd", () => {
    it("should set cacheCheckEnd timestamp", () => {
      tracker.markCacheCheckStart();
      advanceTime(50);
      tracker.markCacheCheckEnd(false);
      expect(tracker.getBreakdown().cacheCheckEnd).toBe(currentTime);
    });

    it("should set cacheHit to true when hit", () => {
      tracker.markCacheCheckStart();
      advanceTime(30);
      tracker.markCacheCheckEnd(true);
      expect(tracker.getBreakdown().cacheHit).toBe(true);
    });

    it("should set cacheHit to false when miss", () => {
      tracker.markCacheCheckStart();
      advanceTime(30);
      tracker.markCacheCheckEnd(false);
      expect(tracker.getBreakdown().cacheHit).toBe(false);
    });
  });

  // ============================================================================
  // WORKFLOW LIFECYCLE TESTS
  // ============================================================================

  describe("markWorkflowStart", () => {
    it("should set workflowStart timestamp", () => {
      tracker.markWorkflowStart();
      expect(tracker.getBreakdown().workflowStart).toBe(currentTime);
    });
  });

  describe("markWorkflowEnd", () => {
    it("should set workflowEnd timestamp", () => {
      tracker.markWorkflowStart();
      advanceTime(1000);
      tracker.markWorkflowEnd();
      expect(tracker.getBreakdown().workflowEnd).toBe(currentTime);
    });

    it("should be idempotent - only set once", () => {
      tracker.markWorkflowStart();
      advanceTime(1000);
      tracker.markWorkflowEnd();
      const firstEnd = tracker.getBreakdown().workflowEnd!;

      advanceTime(500);
      tracker.markWorkflowEnd(); // Second call
      expect(tracker.getBreakdown().workflowEnd).toBe(firstEnd);
    });

    it("should preserve first workflow completion time", () => {
      tracker.markWorkflowStart();
      advanceTime(2000);
      tracker.markWorkflowEnd();
      const expectedTime = currentTime;

      advanceTime(1000);
      tracker.markWorkflowEnd(); // This should be ignored

      expect(tracker.getBreakdown().workflowEnd).toBe(expectedTime);
    });
  });

  // ============================================================================
  // STREAMING LIFECYCLE TESTS
  // ============================================================================

  describe("markFirstChunkSent", () => {
    it("should set firstChunkSent timestamp", () => {
      tracker.markFirstChunkSent();
      expect(tracker.getBreakdown().firstChunkSent).toBe(currentTime);
    });

    it("should be idempotent - only set once", () => {
      tracker.markFirstChunkSent();
      const firstChunk = tracker.getBreakdown().firstChunkSent!;

      advanceTime(100);
      tracker.markFirstChunkSent(); // Second call
      expect(tracker.getBreakdown().firstChunkSent).toBe(firstChunk);
    });
  });

  describe("markLastChunkSent", () => {
    it("should set lastChunkSent timestamp", () => {
      tracker.markLastChunkSent();
      expect(tracker.getBreakdown().lastChunkSent).toBe(currentTime);
    });

    it("should update on subsequent calls (not idempotent)", () => {
      tracker.markLastChunkSent();
      advanceTime(200);
      tracker.markLastChunkSent();
      expect(tracker.getBreakdown().lastChunkSent).toBe(currentTime);
    });
  });

  // ============================================================================
  // STEP TIMING TESTS
  // ============================================================================

  describe("markStepStart", () => {
    it("should set stepStart for questClassify", () => {
      tracker.markStepStart("questClassify");
      expect(tracker.getBreakdown().steps.questClassify.stepStart).toBe(currentTime);
    });

    it("should set stepStart for all step types", () => {
      const stepNames: StepName[] = [
        "questClassify",
        "questDecompose",
        "toolSelectionAndCall",
        "individualResponse",
        "finalAnswer",
      ];

      stepNames.forEach((stepName, index) => {
        advanceTime(100 * index);
        tracker.markStepStart(stepName);
        expect(tracker.getBreakdown().steps[stepName].stepStart).toBe(currentTime);
      });
    });
  });

  describe("markStepEnd", () => {
    it("should set stepEnd and calculate duration", () => {
      tracker.markStepStart("questClassify");
      advanceTime(150);
      tracker.markStepEnd("questClassify");

      const step = tracker.getBreakdown().steps.questClassify;
      expect(step.stepEnd).toBe(currentTime);
      expect(step.durationMs).toBe(150);
    });

    it("should calculate duration for all step types", () => {
      const stepNames: StepName[] = [
        "questClassify",
        "questDecompose",
        "toolSelectionAndCall",
        "individualResponse",
        "finalAnswer",
      ];

      stepNames.forEach((stepName, index) => {
        const duration = 100 + index * 50; // Different durations
        tracker.markStepStart(stepName);
        advanceTime(duration);
        tracker.markStepEnd(stepName);

        expect(tracker.getBreakdown().steps[stepName].durationMs).toBe(duration);
      });
    });

    it("should set duration to 0 if step was never started", () => {
      // Call markStepEnd without markStepStart
      tracker.markStepEnd("questClassify");

      const step = tracker.getBreakdown().steps.questClassify;
      expect(step.durationMs).toBe(0);
    });

    it("should guard against huge incorrect values when step not started", () => {
      // If stepStart is 0 (never called), and stepEnd is current time,
      // without guard: durationMs = currentTime - 0 = huge number
      // with guard: durationMs = 0
      advanceTime(1000000); // Large time advance
      tracker.markStepEnd("toolSelectionAndCall");

      const step = tracker.getBreakdown().steps.toolSelectionAndCall;
      expect(step.durationMs).toBe(0); // Should be 0, not a huge number
    });
  });

  // ============================================================================
  // getMetrics() TESTS
  // ============================================================================

  describe("getMetrics", () => {
    describe("totalLatencyMs", () => {
      it("should calculate total latency correctly", () => {
        tracker.markRequestReceived();
        advanceTime(2500);
        tracker.markRequestComplete();

        const metrics = tracker.getMetrics();
        expect(metrics.totalLatencyMs).toBe(2500);
      });

      it("should return 0 if requestReceived is not set", () => {
        tracker.markRequestComplete();
        expect(tracker.getMetrics().totalLatencyMs).toBe(0);
      });
    });

    describe("cacheLatencyMs", () => {
      it("should calculate cache latency when both timestamps exist", () => {
        tracker.markCacheCheckStart();
        advanceTime(75);
        tracker.markCacheCheckEnd(false);

        expect(tracker.getMetrics().cacheLatencyMs).toBe(75);
      });

      it("should return null if cacheCheckStart is missing", () => {
        tracker.markCacheCheckEnd(false);
        expect(tracker.getMetrics().cacheLatencyMs).toBeNull();
      });

      it("should return null if cacheCheckEnd is missing", () => {
        tracker.markCacheCheckStart();
        expect(tracker.getMetrics().cacheLatencyMs).toBeNull();
      });
    });

    describe("workflowLatencyMs", () => {
      it("should prefer workflowEnd for calculation", () => {
        tracker.markWorkflowStart();
        advanceTime(1500);
        tracker.markWorkflowEnd();
        advanceTime(500);
        tracker.markFirstChunkSent(); // Should not be used

        expect(tracker.getMetrics().workflowLatencyMs).toBe(1500);
      });

      it("should fallback to firstChunkSent if workflowEnd is missing", () => {
        tracker.markWorkflowStart();
        advanceTime(1200);
        tracker.markFirstChunkSent();

        expect(tracker.getMetrics().workflowLatencyMs).toBe(1200);
      });

      it("should fallback to requestComplete if both workflowEnd and firstChunkSent are missing", () => {
        tracker.markRequestReceived();
        tracker.markWorkflowStart();
        advanceTime(2000);
        tracker.markRequestComplete();

        expect(tracker.getMetrics().workflowLatencyMs).toBe(2000);
      });

      it("should return null if workflowStart is missing", () => {
        tracker.markWorkflowEnd();
        expect(tracker.getMetrics().workflowLatencyMs).toBeNull();
      });
    });

    describe("timeToFirstByteMs", () => {
      it("should calculate TTFB correctly", () => {
        tracker.markRequestReceived();
        advanceTime(800);
        tracker.markFirstChunkSent();

        expect(tracker.getMetrics().timeToFirstByteMs).toBe(800);
      });

      it("should return null if firstChunkSent is missing", () => {
        tracker.markRequestReceived();
        expect(tracker.getMetrics().timeToFirstByteMs).toBeNull();
      });

      it("should return null if requestReceived is 0", () => {
        tracker.markFirstChunkSent();
        expect(tracker.getMetrics().timeToFirstByteMs).toBeNull();
      });
    });

    describe("streamingDurationMs", () => {
      it("should calculate streaming duration correctly", () => {
        tracker.markFirstChunkSent();
        advanceTime(600);
        tracker.markLastChunkSent();

        expect(tracker.getMetrics().streamingDurationMs).toBe(600);
      });

      it("should return null if firstChunkSent is missing", () => {
        tracker.markLastChunkSent();
        expect(tracker.getMetrics().streamingDurationMs).toBeNull();
      });

      it("should return null if lastChunkSent is missing", () => {
        tracker.markFirstChunkSent();
        expect(tracker.getMetrics().streamingDurationMs).toBeNull();
      });
    });

    describe("setupOverheadMs", () => {
      it("should calculate setup overhead correctly", () => {
        tracker.markRequestReceived();
        advanceTime(50);
        tracker.markCacheCheckStart();
        advanceTime(100);
        tracker.markCacheCheckEnd(false);
        advanceTime(200); // Setup overhead (between cache and workflow)
        tracker.markWorkflowStart();
        advanceTime(1000);
        tracker.markWorkflowEnd();
        advanceTime(100);
        tracker.markRequestComplete();

        const metrics = tracker.getMetrics();
        // Total = 1450, cache = 100, workflow = 1000
        // Setup = 1450 - 100 - 1000 = 350 (includes 50 before cache + 200 between cache and workflow)
        expect(metrics.setupOverheadMs).toBe(350);
      });

      it("should return null if cache latency is null", () => {
        tracker.markRequestReceived();
        tracker.markWorkflowStart();
        advanceTime(1000);
        tracker.markWorkflowEnd();
        tracker.markRequestComplete();

        expect(tracker.getMetrics().setupOverheadMs).toBeNull();
      });

      it("should return null if workflow latency is null", () => {
        tracker.markRequestReceived();
        tracker.markCacheCheckStart();
        advanceTime(100);
        tracker.markCacheCheckEnd(false);
        tracker.markRequestComplete();

        expect(tracker.getMetrics().setupOverheadMs).toBeNull();
      });
    });
  });

  // ============================================================================
  // getBreakdown() TESTS
  // ============================================================================

  describe("getBreakdown", () => {
    it("should return a deep copy", () => {
      tracker.markRequestReceived();
      tracker.markStepStart("questClassify");
      advanceTime(100);
      tracker.markStepEnd("questClassify");

      const breakdown1 = tracker.getBreakdown();
      const breakdown2 = tracker.getBreakdown();

      // Should be different objects
      expect(breakdown1).not.toBe(breakdown2);
      expect(breakdown1.steps).not.toBe(breakdown2.steps);
      expect(breakdown1.steps.questClassify).not.toBe(breakdown2.steps.questClassify);
    });

    it("should prevent external mutation of internal state", () => {
      tracker.markRequestReceived();
      const originalTime = tracker.getBreakdown().requestReceived;

      // Try to mutate the returned breakdown
      const breakdown = tracker.getBreakdown();
      breakdown.requestReceived = 999999;

      // Internal state should be unchanged
      expect(tracker.getBreakdown().requestReceived).toBe(originalTime);
    });

    it("should deep copy step objects", () => {
      tracker.markStepStart("finalAnswer");
      advanceTime(200);
      tracker.markStepEnd("finalAnswer");

      const breakdown = tracker.getBreakdown();
      breakdown.steps.finalAnswer.durationMs = 999999;

      // Internal state should be unchanged
      expect(tracker.getBreakdown().steps.finalAnswer.durationMs).toBe(200);
    });
  });

  // ============================================================================
  // getStepBreakdownLegacy() TESTS
  // ============================================================================

  describe("getStepBreakdownLegacy", () => {
    it("should return legacy format with stepStart and stepEnd only", () => {
      tracker.markStepStart("questClassify");
      advanceTime(100);
      tracker.markStepEnd("questClassify");

      const legacy = tracker.getStepBreakdownLegacy();
      expect(legacy.questClassify).toHaveProperty("stepStart");
      expect(legacy.questClassify).toHaveProperty("stepEnd");
      expect(legacy.questClassify).not.toHaveProperty("durationMs");
    });

    it("should return all step types in legacy format", () => {
      const legacy = tracker.getStepBreakdownLegacy();
      expect(legacy).toHaveProperty("questClassify");
      expect(legacy).toHaveProperty("questDecompose");
      expect(legacy).toHaveProperty("toolSelectionAndCall");
      expect(legacy).toHaveProperty("individualResponse");
      expect(legacy).toHaveProperty("finalAnswer");
    });

    it("should return correct timestamps in legacy format", () => {
      const startTime = currentTime;
      tracker.markStepStart("toolSelectionAndCall");
      advanceTime(500);
      tracker.markStepEnd("toolSelectionAndCall");

      const legacy = tracker.getStepBreakdownLegacy();
      expect(legacy.toolSelectionAndCall.stepStart).toBe(startTime);
      expect(legacy.toolSelectionAndCall.stepEnd).toBe(currentTime);
    });
  });

  // ============================================================================
  // formatForDisplay() TESTS
  // ============================================================================

  describe("formatForDisplay", () => {
    it("should return formatted string with total latency", () => {
      tracker.markRequestReceived();
      advanceTime(2500);
      tracker.markRequestComplete();

      const display = tracker.formatForDisplay();
      expect(display).toContain("**Latency Breakdown:**");
      expect(display).toContain("[Total: 2.50s]");
    });

    it("should include cache latency when available", () => {
      tracker.markRequestReceived();
      tracker.markCacheCheckStart();
      advanceTime(150);
      tracker.markCacheCheckEnd(false);
      advanceTime(1000);
      tracker.markRequestComplete();

      const display = tracker.formatForDisplay();
      expect(display).toContain("Cache: 0.15s");
    });

    it("should include workflow latency when available", () => {
      tracker.markRequestReceived();
      tracker.markCacheCheckStart();
      advanceTime(100);
      tracker.markCacheCheckEnd(false);
      tracker.markWorkflowStart();
      advanceTime(2000);
      tracker.markWorkflowEnd();
      tracker.markRequestComplete();

      const display = tracker.formatForDisplay();
      expect(display).toContain("Workflow: 2.00s");
    });

    it("should include step breakdown under workflow", () => {
      tracker.markRequestReceived();
      tracker.markCacheCheckStart();
      advanceTime(50);
      tracker.markCacheCheckEnd(false);
      tracker.markWorkflowStart();

      tracker.markStepStart("questClassify");
      advanceTime(300);
      tracker.markStepEnd("questClassify");

      tracker.markStepStart("toolSelectionAndCall");
      advanceTime(500);
      tracker.markStepEnd("toolSelectionAndCall");

      tracker.markWorkflowEnd();
      tracker.markRequestComplete();

      const display = tracker.formatForDisplay();
      expect(display).toContain("questClassify: 0.30s");
      expect(display).toContain("toolSelectionAndCall: 0.50s");
    });

    it("should include setup overhead when significant (> 50ms)", () => {
      tracker.markRequestReceived();
      tracker.markCacheCheckStart();
      advanceTime(100);
      tracker.markCacheCheckEnd(false);
      advanceTime(200); // Significant setup overhead
      tracker.markWorkflowStart();
      advanceTime(1000);
      tracker.markWorkflowEnd();
      tracker.markRequestComplete();

      const display = tracker.formatForDisplay();
      expect(display).toContain("Setup:");
    });

    it("should not include setup overhead when insignificant (<= 50ms)", () => {
      tracker.markRequestReceived();
      tracker.markCacheCheckStart();
      advanceTime(100);
      tracker.markCacheCheckEnd(false);
      advanceTime(30); // Insignificant setup overhead
      tracker.markWorkflowStart();
      advanceTime(1000);
      tracker.markWorkflowEnd();
      tracker.markRequestComplete();

      const display = tracker.formatForDisplay();
      expect(display).not.toContain("Setup:");
    });

    it("should include cache source indicator when cache hit", () => {
      tracker.markRequestReceived();
      tracker.markCacheCheckStart();
      advanceTime(50);
      tracker.markCacheCheckEnd(true);
      tracker.markRequestComplete();

      const display = tracker.formatForDisplay();
      expect(display).toContain("[Source: CACHE]");
    });

    it("should not include cache source indicator when cache miss", () => {
      tracker.markRequestReceived();
      tracker.markCacheCheckStart();
      advanceTime(50);
      tracker.markCacheCheckEnd(false);
      tracker.markWorkflowStart();
      advanceTime(1000);
      tracker.markWorkflowEnd();
      tracker.markRequestComplete();

      const display = tracker.formatForDisplay();
      expect(display).not.toContain("[Source: CACHE]");
    });

    it("should start with newlines for proper formatting", () => {
      tracker.markRequestReceived();
      tracker.markRequestComplete();

      const display = tracker.formatForDisplay();
      expect(display.startsWith("\n\n")).toBe(true);
    });
  });

  // ============================================================================
  // INTEGRATION / FULL FLOW TESTS
  // ============================================================================

  describe("Full Request Flow", () => {
    it("should track complete cache miss flow correctly", () => {
      // Request arrives
      tracker.markRequestReceived();
      advanceTime(10);

      // Cache check
      tracker.markCacheCheckStart();
      advanceTime(80);
      tracker.markCacheCheckEnd(false); // Miss

      // Setup (getting tools, etc.)
      advanceTime(150);

      // Workflow execution
      tracker.markWorkflowStart();

      tracker.markStepStart("questClassify");
      advanceTime(200);
      tracker.markStepEnd("questClassify");

      tracker.markStepStart("questDecompose");
      advanceTime(100);
      tracker.markStepEnd("questDecompose");

      tracker.markStepStart("toolSelectionAndCall");
      advanceTime(800);
      tracker.markStepEnd("toolSelectionAndCall");

      tracker.markStepStart("individualResponse");
      advanceTime(300);
      tracker.markStepEnd("individualResponse");

      tracker.markStepStart("finalAnswer");
      advanceTime(250);
      tracker.markStepEnd("finalAnswer");

      tracker.markWorkflowEnd();

      // Streaming
      tracker.markFirstChunkSent();
      advanceTime(500);
      tracker.markLastChunkSent();

      // Complete
      advanceTime(10);
      tracker.markRequestComplete();

      const metrics = tracker.getMetrics();
      expect(metrics.totalLatencyMs).toBe(2400);
      expect(metrics.cacheLatencyMs).toBe(80);
      expect(metrics.workflowLatencyMs).toBe(1650); // 200+100+800+300+250
      expect(metrics.streamingDurationMs).toBe(500);
      expect(metrics.timeToFirstByteMs).toBe(1890); // Up to firstChunkSent
      expect(metrics.setupOverheadMs).toBe(670); // Total - cache - workflow
    });

    it("should track complete cache hit flow correctly", () => {
      // Request arrives
      tracker.markRequestReceived();
      advanceTime(10);

      // Cache check
      tracker.markCacheCheckStart();
      advanceTime(50);
      tracker.markCacheCheckEnd(true); // Hit!

      // Stream cached response
      tracker.markFirstChunkSent();
      advanceTime(100);
      tracker.markLastChunkSent();

      // Complete
      advanceTime(5);
      tracker.markRequestComplete();

      const metrics = tracker.getMetrics();
      expect(metrics.totalLatencyMs).toBe(165);
      expect(metrics.cacheLatencyMs).toBe(50);
      expect(metrics.streamingDurationMs).toBe(100);
      expect(metrics.workflowLatencyMs).toBeNull(); // No workflow for cache hit
      expect(tracker.getBreakdown().cacheHit).toBe(true);
    });

    it("should handle multiple trackers independently", () => {
      const tracker1 = new LatencyTracker();
      const tracker2 = new LatencyTracker();

      tracker1.markRequestReceived();
      advanceTime(100);
      tracker2.markRequestReceived();
      advanceTime(200);
      tracker1.markRequestComplete();
      advanceTime(100);
      tracker2.markRequestComplete();

      const metrics1 = tracker1.getMetrics();
      const metrics2 = tracker2.getMetrics();

      expect(metrics1.totalLatencyMs).toBe(300); // 100 + 200
      expect(metrics2.totalLatencyMs).toBe(300); // 200 + 100
    });
  });

  // ============================================================================
  // EDGE CASES TESTS
  // ============================================================================

  describe("Edge Cases", () => {
    it("should handle marking step end without start gracefully", () => {
      tracker.markStepEnd("questClassify");
      expect(tracker.getBreakdown().steps.questClassify.durationMs).toBe(0);
    });

    it("should handle calling getMetrics before any marks", () => {
      const metrics = tracker.getMetrics();
      expect(metrics.totalLatencyMs).toBe(0);
      expect(metrics.cacheLatencyMs).toBeNull();
      expect(metrics.workflowLatencyMs).toBeNull();
      expect(metrics.timeToFirstByteMs).toBeNull();
      expect(metrics.streamingDurationMs).toBeNull();
      expect(metrics.setupOverheadMs).toBeNull();
    });

    it("should handle out-of-order markings", () => {
      // Mark complete before received
      tracker.markRequestComplete();
      tracker.markRequestReceived();

      const metrics = tracker.getMetrics();
      // totalLatencyMs will be negative, but that's expected for out-of-order
      expect(typeof metrics.totalLatencyMs).toBe("number");
    });

    it("should handle zero duration steps", () => {
      // Step that completes instantly (same timestamp)
      tracker.markStepStart("questClassify");
      tracker.markStepEnd("questClassify"); // Same timestamp

      expect(tracker.getBreakdown().steps.questClassify.durationMs).toBe(0);
    });

    it("should handle repeated step start calls", () => {
      tracker.markStepStart("questClassify");
      const firstStart = tracker.getBreakdown().steps.questClassify.stepStart;

      advanceTime(100);
      tracker.markStepStart("questClassify"); // Second start

      // Should update to new timestamp
      expect(tracker.getBreakdown().steps.questClassify.stepStart).not.toBe(firstStart);
    });
  });
});
