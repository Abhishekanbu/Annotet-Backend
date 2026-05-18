import type {
  StepName,
  StepTiming,
  LatencyBreakdown,
  LatencyMetrics,
} from "./types";

export class LatencyTracker {
  private breakdown: LatencyBreakdown;

  constructor() {
    this.breakdown = this.initializeBreakdown();
  }

  private initializeBreakdown(): LatencyBreakdown {
    const emptyStep: StepTiming = { stepStart: 0, stepEnd: 0, durationMs: 0 };
    return {
      requestReceived: 0,
      cacheHit: false,
      requestComplete: 0,
      steps: {
        questClassify: { ...emptyStep },
        questDecompose: { ...emptyStep },
        toolSelectionAndCall: { ...emptyStep },
        individualResponse: { ...emptyStep },
        finalAnswer: { ...emptyStep },
      },
    };
  }

  markRequestReceived(): void {
    this.breakdown.requestReceived = Date.now();
  }

  markCacheCheckStart(): void {
    this.breakdown.cacheCheckStart = Date.now();
  }

  markCacheCheckEnd(hit: boolean): void {
    this.breakdown.cacheCheckEnd = Date.now();
    this.breakdown.cacheHit = hit;
  }

  markWorkflowStart(): void {
    this.breakdown.workflowStart = Date.now();
  }

  markWorkflowEnd(): void {
    // Idempotent: only set once to preserve first workflow completion time
    if (!this.breakdown.workflowEnd) {
      this.breakdown.workflowEnd = Date.now();
    }
  }

  markFirstChunkSent(): void {
    if (!this.breakdown.firstChunkSent) {
      this.breakdown.firstChunkSent = Date.now();
    }
  }

  markLastChunkSent(): void {
    this.breakdown.lastChunkSent = Date.now();
  }

  markRequestComplete(): void {
    this.breakdown.requestComplete = Date.now();
  }

  /**
   * Mark that an error occurred during request processing
   * FIXED (Issue #6): Tracks error timestamp and phase for observability
   */
  markErrorOccurred(message?: string, phase?: 'cache' | 'workflow' | 'streaming'): void {
    if (!this.breakdown.error) {
      this.breakdown.error = {
        occurred: true,
        message,
        timestamp: Date.now(),
        phase,
      };

      // Always mark completion timestamps when error occurs
      // (Ensures latency calculations are complete)
      if (!this.breakdown.lastChunkSent) {
        this.breakdown.lastChunkSent = Date.now();
      }
      if (!this.breakdown.requestComplete) {
        this.breakdown.requestComplete = Date.now();
      }
    }
  }

  markStepStart(stepName: StepName): void {
    this.breakdown.steps[stepName].stepStart = Date.now();
  }

  markStepEnd(stepName: StepName): void {
    const step = this.breakdown.steps[stepName];
    step.stepEnd = Date.now();
    // Guard: only calculate duration if step was properly started
    // Prevents huge incorrect values when markStepStart() was never called
    step.durationMs = step.stepStart > 0
      ? step.stepEnd - step.stepStart
      : 0;
  }

  getMetrics(): LatencyMetrics {
    const totalLatencyMs = this.breakdown.requestReceived > 0
      ? this.breakdown.requestComplete - this.breakdown.requestReceived
      : 0;

    const cacheLatencyMs =
      this.breakdown.cacheCheckStart && this.breakdown.cacheCheckEnd
        ? this.breakdown.cacheCheckEnd - this.breakdown.cacheCheckStart
        : null;

    // Calculate workflow latency (processing only, excludes streaming)
    // Use workflowEnd if available, otherwise fall back to firstChunkSent
    let workflowLatencyMs: number | null = null;
    if (this.breakdown.workflowStart) {
      if (this.breakdown.workflowEnd) {
        // Preferred: explicit workflow end marker
        workflowLatencyMs = this.breakdown.workflowEnd - this.breakdown.workflowStart;
      } else if (this.breakdown.firstChunkSent) {
        // Fallback: use first chunk as proxy for workflow completion
        workflowLatencyMs = this.breakdown.firstChunkSent - this.breakdown.workflowStart;
      } else {
        // Last resort: use request complete (includes streaming)
        workflowLatencyMs = this.breakdown.requestComplete - this.breakdown.workflowStart;
      }
    }

    // Compute setup overhead (time not accounted for by cache + workflow)
    // This captures getAllowedToolsList() and other setup between cache check and workflow
    let setupOverheadMs: number | null = null;
    if (cacheLatencyMs !== null && workflowLatencyMs !== null) {
      setupOverheadMs = totalLatencyMs - cacheLatencyMs - workflowLatencyMs;
    }

    // FIXED (Issue #6): Add error tracking to metrics
    const errorLatencyMs = this.breakdown.error?.timestamp && this.breakdown.requestReceived
      ? this.breakdown.error.timestamp - this.breakdown.requestReceived
      : null;

    return {
      totalLatencyMs,
      // Guard: ensure both timestamps are valid for TTFB calculation
      timeToFirstByteMs: this.breakdown.firstChunkSent && this.breakdown.requestReceived > 0
        ? this.breakdown.firstChunkSent - this.breakdown.requestReceived
        : null,
      cacheLatencyMs,
      workflowLatencyMs,
      streamingDurationMs:
        this.breakdown.firstChunkSent && this.breakdown.lastChunkSent
          ? this.breakdown.lastChunkSent - this.breakdown.firstChunkSent
          : null,
      setupOverheadMs,
      error: this.breakdown.error,
      errorLatencyMs,
    };
  }

  getBreakdown(): LatencyBreakdown {
    // Deep copy to prevent external mutation of internal state
    return {
      ...this.breakdown,
      steps: {
        questClassify: { ...this.breakdown.steps.questClassify },
        questDecompose: { ...this.breakdown.steps.questDecompose },
        toolSelectionAndCall: { ...this.breakdown.steps.toolSelectionAndCall },
        individualResponse: { ...this.breakdown.steps.individualResponse },
        finalAnswer: { ...this.breakdown.steps.finalAnswer },
      },
    };
  }

  getStepBreakdownLegacy(): {
    questClassify: { stepStart: number; stepEnd: number };
    questDecompose: { stepStart: number; stepEnd: number };
    toolSelectionAndCall: { stepStart: number; stepEnd: number };
    individualResponse: { stepStart: number; stepEnd: number };
    finalAnswer: { stepStart: number; stepEnd: number };
  } {
    return {
      questClassify: {
        stepStart: this.breakdown.steps.questClassify.stepStart,
        stepEnd: this.breakdown.steps.questClassify.stepEnd,
      },
      questDecompose: {
        stepStart: this.breakdown.steps.questDecompose.stepStart,
        stepEnd: this.breakdown.steps.questDecompose.stepEnd,
      },
      toolSelectionAndCall: {
        stepStart: this.breakdown.steps.toolSelectionAndCall.stepStart,
        stepEnd: this.breakdown.steps.toolSelectionAndCall.stepEnd,
      },
      individualResponse: {
        stepStart: this.breakdown.steps.individualResponse.stepStart,
        stepEnd: this.breakdown.steps.individualResponse.stepEnd,
      },
      finalAnswer: {
        stepStart: this.breakdown.steps.finalAnswer.stepStart,
        stepEnd: this.breakdown.steps.finalAnswer.stepEnd,
      },
    };
  }

  formatForDisplay(): string {
    const m = this.getMetrics();
    const steps = this.breakdown.steps;

    const lines: string[] = [];
    lines.push(`**Latency Breakdown:**`);

    // FIXED (Issue #6): Show error information if error occurred
    if (m.error?.occurred) {
      lines.push(`❌ ERROR: ${m.error.message || 'Unknown error'}`);
      lines.push(`├─ Error Phase: ${m.error.phase || 'unknown'}`);
      if (m.errorLatencyMs !== null) {
        lines.push(`├─ Error Latency: ${(m.errorLatencyMs / 1000).toFixed(2)}s`);
      }
      lines.push(`└─ Total: ${(m.totalLatencyMs / 1000).toFixed(2)}s`);
      lines.push('');
    } else {
      lines.push(`[Total: ${(m.totalLatencyMs / 1000).toFixed(2)}s]`);
    }

    if (m.cacheLatencyMs !== null) {
      lines.push(`├─ Cache: ${(m.cacheLatencyMs / 1000).toFixed(2)}s`);
    }
    if (m.setupOverheadMs !== null && m.setupOverheadMs > 50) {
      lines.push(`├─ Setup: ${(m.setupOverheadMs / 1000).toFixed(2)}s`);
    }
    if (m.workflowLatencyMs !== null) {
      lines.push(`└─ Workflow: ${(m.workflowLatencyMs / 1000).toFixed(2)}s`);
      // Add step breakdown under workflow
      const stepNames: StepName[] = [
        "questClassify",
        "questDecompose",
        "toolSelectionAndCall",
        "individualResponse",
        "finalAnswer",
      ];
      stepNames.forEach((name, i) => {
        const duration = steps[name].durationMs / 1000;
        const prefix = i === stepNames.length - 1 ? "   └─" : "   ├─";
        lines.push(`${prefix} ${name}: ${duration.toFixed(2)}s`);
      });
    }

    if (this.breakdown.cacheHit) {
      lines.push(`[Source: CACHE]`);
    }

    return "\n\n" + lines.join("\n");
  }
}
